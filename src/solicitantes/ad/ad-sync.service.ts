import { ConflictException, Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { Client } from 'ldapts';
import { AuditService } from '../../audit/audit.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { ATRIBUTOS_AD, ATRIBUTOS_BINARIOS_AD, FILTRO_PESSOAS, idClienteAd, regrasIgnorarAd, sincronizacaoConfigurada } from './ad-config.js';
import { acharDepartamento, deveIgnorar, lerEntrada, type PessoaAd, type RegrasIgnorar } from './ad-mapeamento.js';

export type ResultadoSincronizacao = {
  origem: 'AUTOMATICA' | 'MANUAL';
  iniciado_em: string;
  concluido_em: string;
  encontrados: number;
  ignorados: number;
  criados: number;
  atualizados: number;
  inativados: number;
};

const FUSO = 'America/Cuiaba';
const LOTE = 200;

/**
 * Copia os usuários do AD para a tabela `solicitantes` como "Usuário interno". O AD é a fonte: nome, login,
 * e-mail e situação vêm de lá. O setor só é trocado quando o AD informa um setor que corresponde a um
 * departamento; sem isso, vale o que o gestor preencheu.
 *
 * Configuração (.env): LDAP_URL, LDAP_BASE_DN, LDAP_USUARIO, LDAP_SENHA e, opcionais, LDAP_ID_CLIENTE,
 * LDAP_IGNORAR_LOGIN (regex, padrão "admin$"), LDAP_IGNORAR_CAMINHOS (separados por ";") e LDAP_HORA (padrão 2).
 *
 * O botão "Sincronizar" grava na organização de quem clica (a principal ou a de demonstração). A rodada
 * automática atualiza a organização do LDAP_ID_CLIENTE e toda organização que já foi sincronizada.
 */
@Injectable()
export class AdSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AdSyncService.name);
  private timer?: NodeJS.Timeout;
  private emAndamento = false;
  private ultimoDiaAutomatico: string | null = null;
  private readonly ultimas = new Map<number, ResultadoSincronizacao>();
  private readonly erros = new Map<number, { em: string; mensagem: string }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    if (process.env.VITEST === 'true' || !this.configurado()) return;
    this.timer = setInterval(() => void this.talvezRodarAutomatica(), 10 * 60_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  configurado() {
    return sincronizacaoConfigurada(this.config);
  }

  situacao(idCliente: number) {
    return {
      configurado: this.configurado(),
      sincronizando: this.emAndamento,
      hora_automatica: this.hora(),
      ultima: this.ultimas.get(idCliente) ?? null,
      ultimo_erro: this.erros.get(idCliente) ?? null,
    };
  }

  private hora() {
    const h = Number(this.config.get<string>('LDAP_HORA') ?? 2);
    return Number.isInteger(h) && h >= 0 && h <= 23 ? h : 2;
  }

  /** Uma vez por dia, a partir da hora configurada (horário de Cuiabá). */
  private async talvezRodarAutomatica() {
    const agora = new Date();
    const dia = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO }).format(agora);
    const hora = Number(new Intl.DateTimeFormat('en-GB', { timeZone: FUSO, hour: '2-digit', hourCycle: 'h23' }).format(agora));
    if (hora < this.hora() || this.ultimoDiaAutomatico === dia) return;
    this.ultimoDiaAutomatico = dia;
    const principal = await idClienteAd(this.prisma, this.config).catch(() => null);
    const jaSincronizadas = await this.prisma.solicitantes.findMany({ where: { origem: 'AD' }, distinct: ['id_cliente'], select: { id_cliente: true } });
    const clientes = new Set([...(principal ? [principal] : []), ...jaSincronizadas.map((s) => s.id_cliente)]);
    for (const idCliente of clientes) {
      try {
        await this.sincronizar(idCliente, 'AUTOMATICA');
      } catch (erro) {
        this.logger.warn(`Sincronização automática com o AD (organização ${idCliente}) falhou: ${erro instanceof Error ? erro.message : String(erro)}`);
      }
    }
  }

  private regras(): RegrasIgnorar {
    return regrasIgnorarAd(this.config, (m) => this.logger.warn(m));
  }

  /** Lê todas as contas de pessoas da base configurada, em páginas. */
  protected async buscarNoAd(): Promise<PessoaAd[]> {
    const cliente = new Client({ url: this.config.get<string>('LDAP_URL')!, timeout: 60_000, connectTimeout: 10_000 });
    try {
      await cliente.bind(this.config.get<string>('LDAP_USUARIO')!, this.config.get<string>('LDAP_SENHA')!);
      const { searchEntries } = await cliente.search(this.config.get<string>('LDAP_BASE_DN')!, {
        scope: 'sub',
        filter: FILTRO_PESSOAS,
        attributes: ATRIBUTOS_AD,
        explicitBufferAttributes: ATRIBUTOS_BINARIOS_AD,
        paged: { pageSize: 500 },
      });
      return searchEntries.map((e) => lerEntrada(e)).filter((p): p is PessoaAd => p !== null);
    } finally {
      await cliente.unbind().catch(() => undefined);
    }
  }

  async sincronizar(idCliente: number, origem: 'AUTOMATICA' | 'MANUAL', idUsuario: number | null = null, forcar = false): Promise<ResultadoSincronizacao> {
    if (!this.configurado()) throw new ServiceUnavailableException('A integração com o AD não está configurada no servidor');
    if (this.emAndamento) throw new ConflictException('Já existe uma sincronização com o AD em andamento');
    this.emAndamento = true;
    const iniciado = new Date();
    try {
      const resultado = await this.executar(idCliente, origem, iniciado, idUsuario, forcar);
      this.ultimas.set(idCliente, resultado);
      this.erros.delete(idCliente);
      this.logger.log(
        `AD sincronizado: ${resultado.encontrados} encontrados, ${resultado.criados} novos, ${resultado.atualizados} atualizados, ${resultado.inativados} inativados, ${resultado.ignorados} ignorados.`,
      );
      return resultado;
    } catch (erro) {
      // A mensagem de erro do LDAP não traz a senha; vai para a tela do administrador.
      this.erros.set(idCliente, { em: new Date().toISOString(), mensagem: erro instanceof Error ? erro.message : String(erro) });
      throw erro;
    } finally {
      this.emAndamento = false;
    }
  }

  private async executar(idCliente: number, origem: ResultadoSincronizacao['origem'], iniciado: Date, idUsuario: number | null, forcar: boolean) {
    const lidas = await this.buscarNoAd();
    if (!lidas.length) throw new ServiceUnavailableException('O AD não devolveu nenhum usuário. Confira LDAP_BASE_DN e a conta de serviço.');
    const regras = this.regras();
    const pessoas = lidas.filter((p) => !deveIgnorar(p, regras));

    const [existentes, departamentos] = await Promise.all([
      this.prisma.solicitantes.findMany({
        where: { id_cliente: idCliente, origem: 'AD' },
        select: { id: true, id_externo: true, nome: true, login: true, email: true, setor_ad: true, status: true, id_departamento: true },
      }),
      this.prisma.departamentos.findMany({
        where: { id_cliente: idCliente, status: 'ATIVO' },
        select: { id: true, nome: true, codigo_sigla: true },
      }),
    ]);
    const porGuid = new Map(existentes.map((e) => [e.id_externo, e]));
    const vistos = new Set<string>();
    const novos: Prisma.solicitantesCreateManyInput[] = [];
    const alteracoes: { id: number; inativa: boolean; data: Prisma.solicitantesUpdateInput }[] = [];
    let ignorados = lidas.length - pessoas.length;

    for (const p of pessoas) {
      if (vistos.has(p.guid)) continue;
      vistos.add(p.guid);
      const setorAchado = acharDepartamento(p.setor, departamentos);
      const status = p.ativa ? 'ATIVO' : 'INATIVO';
      const atual = porGuid.get(p.guid);
      if (!atual) {
        // Conta já desativada no AD e que nunca entrou aqui: não há por que trazer.
        if (!p.ativa) {
          ignorados += 1;
          continue;
        }
        novos.push({
          id_cliente: idCliente,
          tipo: 'INTERNO',
          origem: 'AD',
          id_externo: p.guid,
          nome: p.nome,
          login: p.login,
          email: p.email,
          setor_ad: p.setor,
          id_departamento: setorAchado,
          status,
        });
        continue;
      }
      const data = {
        nome: p.nome,
        login: p.login,
        email: p.email,
        setor_ad: p.setor,
        status,
        id_departamento: setorAchado ?? atual.id_departamento,
      };
      const mudou = (Object.keys(data) as (keyof typeof data)[]).some((k) => (data[k] ?? null) !== (atual[k] ?? null));
      if (mudou) alteracoes.push({ id: atual.id, inativa: atual.status === 'ATIVO' && status === 'INATIVO', data });
    }
    // Só a organização do AD (LDAP_ID_CLIENTE) espelha o AD por inteiro. Nas outras (ex.: a de demonstração)
    // a sincronização só acrescenta e atualiza: quem já estava cadastrado e não está no AD continua ativo.
    const principal = await idClienteAd(this.prisma, this.config).catch(() => null);
    const sumidos =
      principal === idCliente ? existentes.filter((e) => e.status === 'ATIVO' && e.id_externo && !vistos.has(e.id_externo)) : [];

    // Proteção contra configuração errada (base ou filtro trocados): não inativa meio cadastro de uma vez.
    const inativacoes = sumidos.length + alteracoes.filter((a) => a.inativa).length;
    if (!forcar && existentes.length >= 50 && inativacoes > existentes.length * 0.3) {
      throw new ConflictException(
        `A sincronização inativaria ${inativacoes} de ${existentes.length} usuários internos. Confira a configuração do AD; se estiver certa, sincronize forçando.`,
      );
    }

    for (let i = 0; i < novos.length; i += LOTE) {
      await this.prisma.solicitantes.createMany({ data: novos.slice(i, i + LOTE), skipDuplicates: true });
    }
    for (let i = 0; i < alteracoes.length; i += LOTE) {
      await this.prisma.$transaction(
        alteracoes.slice(i, i + LOTE).map((a) =>
          this.prisma.solicitantes.update({ where: { id_cliente_id: { id_cliente: idCliente, id: a.id } }, data: a.data }),
        ),
      );
    }
    if (sumidos.length) {
      await this.prisma.solicitantes.updateMany({
        where: { id_cliente: idCliente, id: { in: sumidos.map((s) => s.id) } },
        data: { status: 'INATIVO' },
      });
    }

    const resultado: ResultadoSincronizacao = {
      origem,
      iniciado_em: iniciado.toISOString(),
      concluido_em: new Date().toISOString(),
      encontrados: lidas.length,
      ignorados,
      criados: novos.length,
      atualizados: alteracoes.length,
      inativados: inativacoes,
    };
    // Na auditoria vão só os totais, nenhum dado pessoal.
    await this.audit.record(this.prisma, {
      id_cliente: idCliente,
      id_usuario: idUsuario,
      acao: 'SYNC_AD',
      tabela_afetada: 'solicitantes',
      valor_anterior: null,
      valor_novo: { ...resultado },
    });
    return resultado;
  }
}
