import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { Client, EqualityFilter, InvalidCredentialsError } from 'ldapts';
import { AuditService } from '../../audit/audit.service.js';
import { LimitadorService } from '../../common/limitador.service.js';
import { EventosService } from '../../integracoes/eventos.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  ATRIBUTOS_AD,
  ATRIBUTOS_BINARIOS_AD,
  idClienteAd,
  loginAdHabilitado,
  nomeDeBind,
  regrasIgnorarAd,
} from '../../solicitantes/ad/ad-config.js';
import { deveIgnorar, lerEntrada, type PessoaAd } from '../../solicitantes/ad/ad-mapeamento.js';
import { AuthService, JWT_ISSUER } from '../auth.service.js';
import type { AuthUser } from '../auth.types.js';
import type { Contexto } from '../sessoes.service.js';
import { DecisaoAcessoDto, LoginAdDto, PedidoAcessoDto } from './acesso-ad.dto.js';

/** Audiência própria: o token de cadastro não serve como token de acesso (a estratégia JWT exige outra). */
const AUDIENCIA_CADASTRO = 'itsm-cadastro-ad';
/** Conta do AD não tem senha no GLPI. Não é um hash bcrypt, então o login por e-mail e senha nunca confere. */
const SEM_SENHA_LOCAL = '!conta-do-ad';
const CREDENCIAIS = 'Login ou senha da rede incorretos';

type DadosCadastro = { guid: string; login: string; nome: string; email: string | null; setor: string | null; id_cliente: number };

/** Só o login: aceita também "DOMINIO\login" e "login@dominio", como as pessoas costumam digitar. */
export function normalizarLogin(bruto: string) {
  const login = bruto.trim().replace(/^.*\\/, '').replace(/@.*$/, '').toLowerCase();
  return /^[a-z0-9._-]{1,64}$/.test(login) ? login : null;
}

@Injectable()
export class AcessoAdService {
  private readonly logger = new Logger(AcessoAdService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly limitador: LimitadorService,
    private readonly eventos: EventosService,
  ) {}

  situacao() {
    return { habilitado: loginAdHabilitado(this.config) };
  }

  /**
   * Confere login e senha no próprio AD (bind com a conta da pessoa) e lê os dados dela.
   * Protegido para teste: os testes trocam esta função por um AD simulado.
   */
  protected async autenticarNoAd(login: string, senha: string): Promise<PessoaAd | null> {
    const cliente = new Client({ url: this.config.get<string>('LDAP_URL')!, timeout: 15_000, connectTimeout: 8_000 });
    try {
      await cliente.bind(nomeDeBind(this.config, login), senha);
      const { searchEntries } = await cliente.search(this.config.get<string>('LDAP_BASE_DN')!, {
        scope: 'sub',
        filter: new EqualityFilter({ attribute: 'sAMAccountName', value: login }),
        attributes: ATRIBUTOS_AD,
        explicitBufferAttributes: ATRIBUTOS_BINARIOS_AD,
        sizeLimit: 2,
      });
      return searchEntries.length === 1 ? lerEntrada(searchEntries[0]!) : null;
    } catch (erro) {
      if (erro instanceof InvalidCredentialsError) throw new UnauthorizedException(CREDENCIAIS);
      this.logger.warn(`Login pela rede: falha ao falar com o AD: ${erro instanceof Error ? erro.message : String(erro)}`);
      throw new ServiceUnavailableException('Não foi possível falar com o servidor da rede (AD). Tente de novo ou entre com e-mail e senha.');
    } finally {
      await cliente.unbind().catch(() => undefined);
    }
  }

  async login(dto: LoginAdDto, ctx: Contexto) {
    if (!loginAdHabilitado(this.config)) throw new NotFoundException('O login com a conta da rede não está habilitado');
    const login = normalizarLogin(dto.login);
    const chaveIp = `login-ad:ip:${ctx.ip ?? 'desconhecido'}`;
    const chaveLogin = `login-ad:login:${login ?? dto.login.slice(0, 64)}`;
    const limite = 'Muitas tentativas de login. Aguarde um minuto.';
    this.limitador.checar(chaveIp, 30, limite);
    // Abaixo do bloqueio do AD: a conta da pessoa não deve ser travada na rede por tentativas feitas aqui.
    this.limitador.checar(chaveLogin, 5, limite);
    const falhou = () => {
      this.limitador.falhar(chaveIp, 60_000);
      this.limitador.falhar(chaveLogin, 5 * 60_000);
    };
    // Senha vazia faria um "bind anônimo", que o AD aceita sem conferir nada.
    if (!login || !dto.senha) {
      falhou();
      throw new UnauthorizedException(CREDENCIAIS);
    }

    let pessoa: PessoaAd | null;
    try {
      pessoa = await this.autenticarNoAd(login, dto.senha);
    } catch (erro) {
      if (erro instanceof UnauthorizedException) falhou();
      throw erro;
    }
    if (!pessoa || !pessoa.ativa) {
      falhou();
      throw new UnauthorizedException(CREDENCIAIS);
    }
    if (deveIgnorar(pessoa, regrasIgnorarAd(this.config))) {
      throw new ForbiddenException('Esta conta da rede não pode acessar o GLPI. Use a sua conta pessoal.');
    }
    this.limitador.limpar(chaveLogin);

    const idCliente = await idClienteAd(this.prisma, this.config);
    const usuario = await this.prisma.usuarios.findFirst({
      where: { id_cliente: idCliente, id_externo_ad: pessoa.guid },
      include: { clientes: true },
    });

    if (!usuario) {
      const dados: DadosCadastro = { guid: pessoa.guid, login: pessoa.login, nome: pessoa.nome, email: pessoa.email, setor: pessoa.setor, id_cliente: idCliente };
      const token_cadastro = await this.jwt.signAsync({ ...dados }, { audience: AUDIENCIA_CADASTRO, issuer: JWT_ISSUER, expiresIn: '30m', subject: pessoa.guid });
      const departamentos = await this.prisma.departamentos.findMany({
        where: { id_cliente: idCliente, status: 'ATIVO' },
        select: { id: true, nome: true, codigo_sigla: true },
        orderBy: { nome: 'asc' },
      });
      return { situacao: 'CADASTRO' as const, token_cadastro, dados: { nome: pessoa.nome, login: pessoa.login, email: pessoa.email, setor_ad: pessoa.setor }, departamentos };
    }
    if (usuario.status === 'PENDENTE_CONFIRMACAO') return { situacao: 'AGUARDANDO' as const, nome: usuario.nome };
    if (usuario.status === 'RECUSADO') return { situacao: 'RECUSADO' as const, nome: usuario.nome, motivo: usuario.decisao_motivo };
    if (usuario.status !== 'ATIVO' || usuario.clientes.status !== 'ATIVO') {
      throw new UnauthorizedException('Seu acesso ao GLPI está desativado. Fale com o administrador.');
    }
    // O AD é a fonte do nome e do login; o e-mail fica como a pessoa confirmou.
    if (usuario.nome !== pessoa.nome || usuario.login_ad !== pessoa.login) {
      await this.prisma.usuarios.update({
        where: { id_cliente_id: { id_cliente: usuario.id_cliente, id: usuario.id } },
        data: { nome: pessoa.nome, login_ad: pessoa.login },
      });
      usuario.nome = pessoa.nome;
    }
    const sessao = await this.auth.abrirSessao(usuario, ctx, { origem: 'AD' });
    return { situacao: 'ATIVO' as const, ...sessao };
  }

  private async lerTokenCadastro(token: string): Promise<DadosCadastro> {
    try {
      const dados = await this.jwt.verifyAsync<DadosCadastro>(token, { audience: AUDIENCIA_CADASTRO, issuer: JWT_ISSUER });
      if (!dados.guid || !dados.login || !dados.id_cliente) throw new Error('incompleto');
      return dados;
    } catch {
      throw new BadRequestException('O tempo para concluir o pedido acabou. Entre de novo com a conta da rede.');
    }
  }

  async pedirAcesso(dto: PedidoAcessoDto, ctx: Contexto) {
    this.limitador.exigir(`pedido-acesso:ip:${ctx.ip ?? 'desconhecido'}`, 10, 15 * 60_000);
    const dados = await this.lerTokenCadastro(dto.token_cadastro);
    const existente = await this.prisma.usuarios.findFirst({
      where: { id_cliente: dados.id_cliente, id_externo_ad: dados.guid },
      select: { status: true },
    });
    if (existente) return { situacao: 'AGUARDANDO' as const, nome: dados.nome };
    if (dto.id_departamento) {
      const setor = await this.prisma.departamentos.findFirst({ where: { id: dto.id_departamento, id_cliente: dados.id_cliente, status: 'ATIVO' } });
      if (!setor) throw new NotFoundException('Setor não encontrado');
    }
    const email = dto.email.trim().toLowerCase();
    let criado;
    try {
      criado = await this.prisma.$transaction(async (tx) => {
        const row = await tx.usuarios.create({
          data: {
            id_cliente: dados.id_cliente,
            nome: dados.nome,
            email,
            senha_hash: SEM_SENHA_LOCAL,
            // Informado pela pessoa; o administrador pode corrigir ao autorizar.
            cargo: dto.cargo.trim(),
            // Sem acesso a nada enquanto estiver pendente; o administrador escolhe o perfil ao aprovar.
            perfil: 'CRIADOR',
            status: 'PENDENTE_CONFIRMACAO',
            origem: 'AD',
            login_ad: dados.login,
            id_externo_ad: dados.guid,
            id_departamento: dto.id_departamento ?? null,
            pedido_motivo: dto.motivo?.trim() || null,
          },
        });
        await this.audit.record(tx, {
          id_cliente: dados.id_cliente,
          id_usuario: row.id,
          acao: 'ACCESS_REQUEST',
          tabela_afetada: 'usuarios',
          registro_id: row.id,
          valor_anterior: null,
          valor_novo: { login_ad: dados.login, ip: ctx.ip ?? null },
        });
        return row;
      });
    } catch (erro) {
      if (erro instanceof Prisma.PrismaClientKnownRequestError && erro.code === 'P2002') {
        throw new ConflictException('Já existe uma conta com este e-mail. Entre com e-mail e senha ou fale com o administrador.');
      }
      throw erro;
    }
    const admins = await this.prisma.usuarios.findMany({
      where: { id_cliente: dados.id_cliente, status: 'ATIVO', perfil: 'ADMIN' },
      select: { id: true },
    });
    void this.eventos.notificar(
      dados.id_cliente,
      admins.map((a) => a.id),
      `Pedido de acesso: ${criado.nome}`,
      `${criado.nome} (${dados.login}) pediu acesso ao GLPI. Autorize ou recuse em Usuários.`,
      '/usuarios?pedidos=1',
    );
    return { situacao: 'AGUARDANDO' as const, nome: criado.nome };
  }

  listarPedidos(user: AuthUser) {
    return this.prisma.usuarios.findMany({
      where: { id_cliente: user.id_cliente, origem: 'AD', status: 'PENDENTE_CONFIRMACAO' },
      select: {
        id: true,
        nome: true,
        email: true,
        login_ad: true,
        cargo: true,
        pedido_motivo: true,
        data_cadastro: true,
        departamento: { select: { id: true, nome: true } },
      },
      orderBy: { data_cadastro: 'asc' },
    });
  }

  async decidir(user: AuthUser, id: number, dto: DecisaoAcessoDto) {
    const pedido = await this.prisma.usuarios.findFirst({ where: { id, id_cliente: user.id_cliente, origem: 'AD' } });
    if (!pedido) throw new NotFoundException('Pedido de acesso não encontrado');
    if (pedido.status !== 'PENDENTE_CONFIRMACAO' && pedido.status !== 'RECUSADO') {
      throw new ConflictException('Este pedido já foi decidido');
    }
    const aprovar = dto.decisao === 'APROVAR';
    const cargo = dto.cargo?.trim() || pedido.cargo;
    const atualizado = await this.prisma.$transaction(async (tx) => {
      // Condicionado ao status lido: dois administradores decidindo ao mesmo tempo não passam juntos.
      const r = await tx.usuarios.updateMany({
        where: { id, id_cliente: user.id_cliente, status: pedido.status },
        data: aprovar
          ? { status: 'ATIVO', perfil: dto.perfil!, cargo, decisao_motivo: null, data_decisao: new Date() }
          : { status: 'RECUSADO', decisao_motivo: dto.motivo!.trim(), data_decisao: new Date() },
      });
      if (r.count === 0) throw new ConflictException('Este pedido já foi decidido');
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: aprovar ? 'ACCESS_APPROVE' : 'ACCESS_DENY',
        tabela_afetada: 'usuarios',
        registro_id: id,
        valor_anterior: { status: pedido.status },
        valor_novo: aprovar ? { status: 'ATIVO', perfil: dto.perfil!, cargo } : { status: 'RECUSADO' },
      });
      return tx.usuarios.findUniqueOrThrow({
        where: { id_cliente_id: { id_cliente: user.id_cliente, id } },
        select: { id: true, nome: true, status: true, perfil: true },
      });
    });
    if (aprovar) {
      void this.eventos.notificar(user.id_cliente, [id], 'Seu acesso ao GLPI foi autorizado', 'Entre com a sua conta da rede.', '/dashboard');
    }
    return atualizado;
  }
}
