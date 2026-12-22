import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '../auth/auth.types.js';
import { AuditService } from '../audit/audit.service.js';
import { EventosService } from '../integracoes/eventos.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SlaService } from '../sla/sla.service.js';
import { StorageService, type ArquivoUpload } from '../storage/storage.service.js';
import {
  AtribuirChamadoDto,
  AtivoChamadoDto,
  ComentarioDto,
  CreateChamadoDto,
  PausaDto,
  RedmineDto,
  StatusChamadoDto,
  WorklogDto,
} from './dto/chamado.dto.js';
import { gruposDoUsuario, podeAssumir } from './assumir.js';
import { lerReferenciaRedmine } from './redmine.js';

/** Pela API o solicitante é obrigatório; na entrada por e-mail ele pode não estar cadastrado. */
export type AbrirChamado = Omit<CreateChamadoDto, 'id_solicitante'> & { id_solicitante?: number | null };

const TRANSICOES: Record<string, string[]> = {
  NOVO: ['EM_ATENDIMENTO', 'PENDENTE'],
  EM_ATENDIMENTO: ['PENDENTE', 'RESOLVIDO'],
  PENDENTE: ['EM_ATENDIMENTO'],
  // RESOLVIDO -> EM_ATENDIMENTO é a reabertura (a solução não resolveu, ou a equipe revê).
  RESOLVIDO: ['CONCLUIDO', 'EM_ATENDIMENTO'],
  CONCLUIDO: [],
};

const CONFLITO_STATUS = 'O chamado foi alterado por outra pessoa. Atualize a tela e tente novamente.';

@Injectable()
export class ChamadosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sla: SlaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly eventos: EventosService,
  ) {}

  async abrir(user: AuthUser, dto: AbrirChamado) {
    if (dto.id_solicitante) {
      const solicitante = await this.prisma.solicitantes.findFirst({
        where: { id: dto.id_solicitante, id_cliente: user.id_cliente, status: 'ATIVO' },
      });
      if (!solicitante) throw new NotFoundException('Solicitante não encontrado ou inativo');
    }
    await this.validarDestino(user.id_cliente, dto.id_grupo_responsavel, dto.id_tecnico_atribuido);
    const redmine = lerReferenciaRedmine(dto.redmine);
    const categoria = await this.prisma.categorias_chamados.findFirst({
      where: { id: dto.id_categoria, id_cliente: user.id_cliente, status: 'ATIVO' },
    });
    if (!categoria) throw new NotFoundException('Categoria não encontrada');
    if (categoria.tipo_aplicacao !== 'AMBOS' && categoria.tipo_aplicacao !== dto.tipo) {
      throw new BadRequestException('Categoria não se aplica a este tipo de chamado');
    }

    if (dto.id_ativo_afetado) {
      const ativo = await this.prisma.ativos_cmdb.findFirst({
        where: { id: dto.id_ativo_afetado, id_cliente: user.id_cliente },
      });
      if (!ativo) throw new NotFoundException('Ativo não encontrado');
    }

    const previsao = await this.sla.prever(user.id_cliente, dto.prioridade, dto.tipo);

    const criado = await this.prisma.$transaction(async (tx) => {
      const chamado = await tx.chamados.create({
        data: {
          id_cliente: user.id_cliente,
          id_criador: user.id,
          id_solicitante: dto.id_solicitante ?? null,
          id_grupo_responsavel: dto.id_grupo_responsavel ?? null,
          id_tecnico_atribuido: dto.id_tecnico_atribuido ?? null,
          ...redmine,
          id_categoria: dto.id_categoria,
          id_politica_sla: previsao.id_politica_sla,
          titulo: dto.titulo.trim(),
          descricao: dto.descricao.trim(),
          tipo: dto.tipo,
          origem: dto.origem ?? 'PORTAL',
          prioridade: dto.prioridade,
          status: 'NOVO',
          data_previsao_resposta: previsao.data_previsao_resposta,
          data_previsao_resolucao: previsao.data_previsao_resolucao,
        },
      });
      if (dto.id_ativo_afetado) {
        await tx.chamados_ativos.create({
          data: {
            id_cliente: user.id_cliente,
            id_chamado: chamado.id,
            id_ativo: dto.id_ativo_afetado,
          },
        });
      }
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: 'CREATE_CHAMADO',
        tabela_afetada: 'chamados',
        registro_id: chamado.id,
        valor_anterior: null,
        valor_novo: {
          titulo: chamado.titulo,
          status: chamado.status,
          id_categoria: chamado.id_categoria,
          id_solicitante: chamado.id_solicitante,
          id_grupo_responsavel: chamado.id_grupo_responsavel,
          id_tecnico_atribuido: chamado.id_tecnico_atribuido,
          redmine_numero: chamado.redmine_numero,
          prioridade: chamado.prioridade,
        },
      });
      return chamado;
    });

    void this.eventos.chamadoAberto(criado, user.id);
    if (criado.id_tecnico_atribuido) void this.eventos.chamadoAtribuido(criado, user.id);
    if (criado.id_grupo_responsavel) void this.eventos.chamadoEncaminhado(criado, criado.id_grupo_responsavel, user.id);

    return {
      id: criado.id,
      id_cliente: criado.id_cliente,
      titulo: criado.titulo,
      status: criado.status,
      data_abertura: criado.data_abertura,
      data_previsao_resposta: criado.data_previsao_resposta,
      data_previsao_resolucao: criado.data_previsao_resolucao,
      sla_vencido: criado.sla_vencido,
    };
  }

  /** Grupo ativo e técnico ativo; com os dois, o técnico precisa ser integrante do grupo. */
  private async validarDestino(idCliente: number, idGrupo?: number | null, idTecnico?: number | null) {
    if (idGrupo) {
      const grupo = await this.prisma.grupos_suporte.findFirst({ where: { id: idGrupo, id_cliente: idCliente, status: 'ATIVO' } });
      if (!grupo) throw new NotFoundException('Grupo não encontrado');
    }
    if (idTecnico) {
      const tecnico = await this.prisma.usuarios.findFirst({
        where: { id: idTecnico, id_cliente: idCliente, status: 'ATIVO', perfil: { in: ['TECNICO', 'GESTOR', 'ADMIN'] } },
      });
      if (!tecnico) throw new NotFoundException('Técnico não encontrado');
      if (idGrupo) {
        const membro = await this.prisma.membros_grupos.findFirst({
          where: { id_cliente: idCliente, id_grupo: idGrupo, id_usuario: idTecnico },
        });
        if (!membro) throw new BadRequestException('O técnico escolhido não faz parte desse grupo');
      }
    }
  }

  async atribuir(user: AuthUser, id: number, dto: AtribuirChamadoDto) {
    const chamado = await this.obter(user, id, false);
    if (dto.id_tecnico_atribuido === undefined && dto.id_grupo_responsavel === undefined) {
      throw new BadRequestException('Informe id_tecnico_atribuido ou id_grupo_responsavel');
    }
    if (typeof dto.id_grupo_responsavel === 'number') {
      const grupo = await this.prisma.grupos_suporte.findFirst({
        where: { id: dto.id_grupo_responsavel, id_cliente: user.id_cliente, status: 'ATIVO' },
      });
      if (!grupo) throw new NotFoundException('Grupo não encontrado');
    }
    if (typeof dto.id_tecnico_atribuido === 'number') {
      const tecnico = await this.prisma.usuarios.findFirst({
        where: {
          id: dto.id_tecnico_atribuido,
          id_cliente: user.id_cliente,
          status: 'ATIVO',
          perfil: { in: ['TECNICO', 'GESTOR', 'ADMIN'] },
        },
      });
      if (!tecnico) throw new NotFoundException('Técnico não encontrado');
    }
    const atribuido = await this.prisma.$transaction(async (tx) => {
      const row = await tx.chamados.update({
        where: { id_cliente_id: { id_cliente: user.id_cliente, id } },
        data: {
          ...(dto.id_tecnico_atribuido !== undefined ? { id_tecnico_atribuido: dto.id_tecnico_atribuido } : {}),
          ...(dto.id_grupo_responsavel !== undefined ? { id_grupo_responsavel: dto.id_grupo_responsavel } : {}),
        },
        select: {
          id: true,
          id_cliente: true,
          id_tecnico_atribuido: true,
          id_grupo_responsavel: true,
          status: true,
        },
      });
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: 'ASSIGN_CHAMADO',
        tabela_afetada: 'chamados',
        registro_id: id,
        valor_anterior: {
          id_tecnico_atribuido: chamado.id_tecnico_atribuido,
          id_grupo_responsavel: chamado.id_grupo_responsavel,
        },
        valor_novo: {
          id_tecnico_atribuido: row.id_tecnico_atribuido,
          id_grupo_responsavel: row.id_grupo_responsavel,
        },
      });
      return row;
    });
    const atualizado = { ...chamado, id_tecnico_atribuido: atribuido.id_tecnico_atribuido };
    if (atribuido.id_tecnico_atribuido !== chamado.id_tecnico_atribuido) {
      void this.eventos.chamadoAtribuido(atualizado, user.id, chamado.id_tecnico_atribuido);
    }
    if (atribuido.id_grupo_responsavel && atribuido.id_grupo_responsavel !== chamado.id_grupo_responsavel) {
      void this.eventos.chamadoEncaminhado(atualizado, atribuido.id_grupo_responsavel, user.id);
    }
    return atribuido;
  }

  async assumir(user: AuthUser, id: number) {
    const chamado = await this.obter(user, id, false);
    if (chamado.status === 'RESOLVIDO' || chamado.status === 'CONCLUIDO') {
      throw new BadRequestException('Este chamado já foi resolvido');
    }
    if (chamado.id_tecnico_atribuido === user.id) {
      throw new ConflictException('Este chamado já está com você');
    }
    if (!podeAssumir(user, chamado, await gruposDoUsuario(this.prisma, user))) {
      throw new ForbiddenException('Só integrantes do grupo responsável podem assumir este chamado');
    }
    return this.atribuir(user, id, { id_tecnico_atribuido: user.id });
  }

  async vincularRedmine(user: AuthUser, id: number, dto: RedmineDto) {
    const chamado = await this.obter(user, id, false);
    const vinculo = lerReferenciaRedmine(dto.referencia);
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.chamados.update({
        where: { id_cliente_id: { id_cliente: user.id_cliente, id } },
        data: vinculo,
        select: { id: true, redmine_numero: true, redmine_url: true },
      });
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: vinculo.redmine_numero ? 'LINK_REDMINE' : 'UNLINK_REDMINE',
        tabela_afetada: 'chamados',
        registro_id: id,
        valor_anterior: { redmine_numero: chamado.redmine_numero, redmine_url: chamado.redmine_url },
        valor_novo: vinculo,
      });
      return row;
    });
  }

  /**
   * `comentarioRegistrado`: a reabertura veio de um comentário que já foi gravado, então o motivo
   * não é repetido como novo comentário.
   */
  async mudarStatus(user: AuthUser, id: number, dto: StatusChamadoDto, opcoes: { comentarioRegistrado?: boolean } = {}) {
    const chamado = await this.obter(user, id);
    if (user.perfil === 'CRIADOR') {
      // Quem abriu o chamado só confirma a conclusão ou reabre um chamado já resolvido.
      const permitido =
        chamado.status === 'RESOLVIDO' && (dto.status_novo === 'CONCLUIDO' || dto.status_novo === 'EM_ATENDIMENTO');
      if (!permitido) {
        throw new ForbiddenException('O criador só pode concluir ou reabrir um chamado resolvido');
      }
    }
    if (dto.status_novo === 'PENDENTE') {
      if (!dto.motivo_pausa) {
        throw new BadRequestException('motivo_pausa é obrigatório para PENDENTE');
      }
      return this.pausar(user, id, { motivo_pausa: dto.motivo_pausa });
    }
    if (chamado.status === 'PENDENTE' && dto.status_novo === 'EM_ATENDIMENTO') {
      return this.retomar(user, id);
    }
    this.assertTransicao(chamado.status, dto.status_novo);
    const agora = new Date();
    const dataResolucao = dto.data_resolucao ? new Date(dto.data_resolucao) : agora;
    const dataFechamento = dto.data_fechamento ? new Date(dto.data_fechamento) : agora;

    if (dto.status_novo === 'RESOLVIDO') {
      if (!dto.resolucao) throw new BadRequestException('resolucao é obrigatória');
      if (dataResolucao < chamado.data_abertura) {
        throw new BadRequestException('data_resolucao não pode ser anterior à abertura');
      }
    }
    if (dto.status_novo === 'CONCLUIDO') {
      if (!chamado.data_resolucao) {
        throw new BadRequestException('Fechamento exige resolução técnica prévia');
      }
      if (dataFechamento < chamado.data_resolucao) {
        throw new BadRequestException('data_fechamento não pode ser anterior à resolução');
      }
    }

    let slaVencido = chamado.sla_vencido;
    if (
      chamado.status === 'NOVO' &&
      dto.status_novo === 'EM_ATENDIMENTO' &&
      chamado.data_previsao_resposta &&
      agora > chamado.data_previsao_resposta
    ) {
      slaVencido = true;
    }
    if (
      dto.status_novo === 'RESOLVIDO' &&
      chamado.data_previsao_resolucao &&
      dataResolucao > chamado.data_previsao_resolucao
    ) {
      slaVencido = true;
    }

    const reabrindo = chamado.status === 'RESOLVIDO' && dto.status_novo === 'EM_ATENDIMENTO';
    const motivoReabertura = dto.motivo_reabertura?.trim();
    if (reabrindo && !opcoes.comentarioRegistrado && (!motivoReabertura || motivoReabertura.length < 5)) {
      throw new BadRequestException('Descreva o problema que continua para reabrir o chamado');
    }
    const tempo = await this.tempoNoStatus(chamado);
    const atualizado = await this.prisma.$transaction(async (tx) => {
      // Condicionar ao status lido evita que duas requisições simultâneas apliquem transições conflitantes.
      const alterado = await tx.chamados.updateMany({
        where: { id, id_cliente: user.id_cliente, status: chamado.status },
        data: {
          status: dto.status_novo,
          ...(dto.status_novo === 'RESOLVIDO'
            ? { resolucao: dto.resolucao, data_resolucao: dataResolucao }
            : {}),
          ...(dto.status_novo === 'CONCLUIDO' ? { data_fechamento: dataFechamento } : {}),
          // Reabrir limpa a resolução anterior (ela segue no histórico da auditoria).
          ...(reabrindo ? { resolucao: null, data_resolucao: null } : {}),
          sla_vencido: slaVencido,
        },
      });
      if (alterado.count === 0) throw new ConflictException(CONFLITO_STATUS);
      const saved = await tx.chamados.findUniqueOrThrow({
        where: { id_cliente_id: { id_cliente: user.id_cliente, id } },
      });
      await tx.historico_status_chamados.create({
        data: {
          id_cliente: user.id_cliente,
          id_chamado: id,
          status_anterior: chamado.status,
          status_novo: dto.status_novo,
          id_usuario_alterou: user.id,
          tempo_no_status_seg: tempo,
        },
      });
      if (reabrindo && !opcoes.comentarioRegistrado) {
        await tx.comentarios_chamados.create({
          data: {
            id_cliente: user.id_cliente,
            id_chamado: id,
            id_autor: user.id,
            mensagem: `Chamado reaberto: ${motivoReabertura}`,
            tipo_visibilidade: 'PUBLICO',
          },
        });
      }
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: reabrindo ? 'REOPEN_CHAMADO' : 'UPDATE_STATUS',
        tabela_afetada: 'chamados',
        registro_id: id,
        valor_anterior: reabrindo
          ? { status: chamado.status, resolucao: chamado.resolucao }
          : { status: chamado.status },
        valor_novo: {
          status: dto.status_novo,
          resolucao: dto.resolucao ?? null,
          ...(reabrindo ? { motivo_reabertura: motivoReabertura } : {}),
        },
      });
      return saved;
    });

    void this.eventos.statusAlterado({ ...chamado, status: atualizado.status }, chamado.status, atualizado.status, user.id);

    return {
      id: atualizado.id,
      status_anterior: chamado.status,
      status_novo: atualizado.status,
      data_resolucao: atualizado.data_resolucao,
      tempo_no_status_seg: tempo,
      mensagem: 'Status atualizado e registrado no histórico com sucesso.',
    };
  }

  async comentar(user: AuthUser, id: number, dto: ComentarioDto) {
    const chamado = await this.obter(user, id);
    const visibilidade = dto.tipo_visibilidade ?? 'PUBLICO';
    if (visibilidade === 'INTERNO' && user.perfil === 'CRIADOR') {
      throw new ForbiddenException('Nota interna restrita à equipe técnica');
    }
    const comentario = await this.prisma.$transaction(async (tx) => {
      const row = await tx.comentarios_chamados.create({
        data: {
          id_cliente: user.id_cliente,
          id_chamado: chamado.id,
          id_autor: user.id,
          mensagem: dto.mensagem.trim(),
          tipo_visibilidade: visibilidade,
        },
      });
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: 'ADD_COMENTARIO',
        tabela_afetada: 'comentarios_chamados',
        registro_id: row.id,
        valor_anterior: null,
        valor_novo: { id_chamado: id, tipo_visibilidade: visibilidade },
      });
      return row;
    });
    void this.eventos.comentario(chamado, user.id, user.nome, visibilidade === 'INTERNO', dto.mensagem);
    // Comentário público num chamado resolvido quer dizer que o problema continua: o chamado reabre.
    // Nota interna da equipe não reabre.
    let reaberto = false;
    if (chamado.status === 'RESOLVIDO' && visibilidade === 'PUBLICO') {
      await this.mudarStatus(user, id, { status_novo: 'EM_ATENDIMENTO', motivo_reabertura: dto.mensagem.trim() }, { comentarioRegistrado: true });
      reaberto = true;
    }
    return { ...comentario, reaberto };
  }

  async pausar(user: AuthUser, id: number, dto: PausaDto) {
    const resultado = await this.executarPausa(user, id, dto);
    const chamado = await this.prisma.chamados.findFirst({ where: { id, id_cliente: user.id_cliente } });
    if (chamado) void this.eventos.statusAlterado(chamado, resultado.status_anterior, 'PENDENTE', user.id, dto.motivo_pausa);
    return resultado;
  }

  private async executarPausa(user: AuthUser, id: number, dto: PausaDto) {
    const chamado = await this.obter(user, id, false);
    if (!['NOVO', 'EM_ATENDIMENTO'].includes(chamado.status)) {
      throw new BadRequestException('Só é possível pausar chamado novo ou em atendimento');
    }
    const aberta = await this.pausaAberta(user.id_cliente, id);
    if (aberta) throw new ConflictException('Já existe uma pausa de SLA em aberto');

    const tempo = await this.tempoNoStatus(chamado);
    const agora = new Date();
    const slaVencido =
      chamado.sla_vencido ||
      (!!chamado.data_previsao_resolucao && agora > chamado.data_previsao_resolucao) ||
      (chamado.status === 'NOVO' &&
        !!chamado.data_previsao_resposta &&
        agora > chamado.data_previsao_resposta);
    return this.prisma.$transaction(async (tx) => {
      const alterado = await tx.chamados.updateMany({
        where: { id, id_cliente: user.id_cliente, status: chamado.status },
        data: { status: 'PENDENTE', sla_vencido: slaVencido },
      });
      if (alterado.count === 0) throw new ConflictException(CONFLITO_STATUS);
      const historico = await tx.historico_status_chamados.create({
        data: {
          id_cliente: user.id_cliente,
          id_chamado: id,
          status_anterior: chamado.status,
          status_novo: 'PENDENTE',
          id_usuario_alterou: user.id,
          tempo_no_status_seg: tempo,
        },
      });
      const pausa = await tx.pausas_sla.create({
        data: {
          id_cliente: user.id_cliente,
          id_chamado: id,
          id_historico_origem: historico.id,
          motivo_pausa: dto.motivo_pausa,
        },
      });
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: 'PAUSE_SLA',
        tabela_afetada: 'pausas_sla',
        registro_id: pausa.id,
        valor_anterior: { status: chamado.status },
        valor_novo: { status: 'PENDENTE', motivo_pausa: dto.motivo_pausa },
      });
      return {
        id: chamado.id,
        status_anterior: chamado.status,
        status_novo: 'PENDENTE',
        id_pausa: pausa.id,
        motivo_pausa: dto.motivo_pausa,
        tempo_no_status_seg: tempo,
        mensagem: 'SLA congelado.',
      };
    });
  }

  async retomar(user: AuthUser, id: number) {
    const resultado = await this.executarRetomada(user, id);
    const chamado = await this.prisma.chamados.findFirst({ where: { id, id_cliente: user.id_cliente } });
    if (chamado) void this.eventos.statusAlterado(chamado, 'PENDENTE', 'EM_ATENDIMENTO', user.id);
    return resultado;
  }

  private async executarRetomada(user: AuthUser, id: number) {
    const chamado = await this.obter(user, id, false);
    const pausa = await this.pausaAberta(user.id_cliente, id);
    if (!pausa || chamado.status !== 'PENDENTE') {
      throw new BadRequestException('Não há pausa de SLA em aberto');
    }
    const agora = new Date();
    const segundos = Math.max(0, Math.floor((agora.getTime() - pausa.data_pausa.getTime()) / 1000));
    const origem = await this.prisma.historico_status_chamados.findFirst({
      where: { id: pausa.id_historico_origem, id_cliente: user.id_cliente },
    });
    const novaPrevisao = await this.sla.adiarPrevisao(
      user.id_cliente,
      chamado.id_politica_sla,
      chamado.data_previsao_resolucao,
      pausa.data_pausa,
      agora,
    );
    let novaResposta = chamado.data_previsao_resposta;
    let slaVencido = chamado.sla_vencido;
    if (origem?.status_anterior === 'NOVO') {
      novaResposta = await this.sla.adiarPrevisao(
        user.id_cliente,
        chamado.id_politica_sla,
        chamado.data_previsao_resposta,
        pausa.data_pausa,
        agora,
      );
      if (novaResposta && agora > novaResposta) slaVencido = true;
    }
    if (novaPrevisao && agora > novaPrevisao) slaVencido = true;
    const tempo = await this.tempoNoStatus(chamado);

    return this.prisma.$transaction(async (tx) => {
      // Só a primeira requisição encerra a pausa: a segunda não encontra mais pausa aberta nem status PENDENTE.
      const encerrada = await tx.pausas_sla.updateMany({
        where: { id: pausa.id, id_cliente: user.id_cliente, data_retomada: null },
        data: { data_retomada: agora, tempo_pausado_seg: segundos },
      });
      if (encerrada.count === 0) throw new ConflictException(CONFLITO_STATUS);
      const alterado = await tx.chamados.updateMany({
        where: { id, id_cliente: user.id_cliente, status: 'PENDENTE' },
        data: {
          status: 'EM_ATENDIMENTO',
          tempo_acumulado_pausa_s: { increment: segundos },
          data_previsao_resolucao: novaPrevisao,
          data_previsao_resposta: novaResposta,
          sla_vencido: slaVencido,
        },
      });
      if (alterado.count === 0) throw new ConflictException(CONFLITO_STATUS);
      await tx.historico_status_chamados.create({
        data: {
          id_cliente: user.id_cliente,
          id_chamado: id,
          status_anterior: 'PENDENTE',
          status_novo: 'EM_ATENDIMENTO',
          id_usuario_alterou: user.id,
          tempo_no_status_seg: tempo,
        },
      });
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: 'RESUME_SLA',
        tabela_afetada: 'chamados',
        registro_id: id,
        valor_anterior: {
          status: 'PENDENTE',
          data_previsao_resolucao: chamado.data_previsao_resolucao?.toISOString() ?? null,
        },
        valor_novo: {
          status: 'EM_ATENDIMENTO',
          tempo_pausado_seg: segundos,
          data_previsao_resolucao: novaPrevisao?.toISOString() ?? null,
        },
      });
      return {
        id,
        status_anterior: 'PENDENTE',
        status_novo: 'EM_ATENDIMENTO',
        tempo_pausado_seg: segundos,
        data_previsao_resolucao: novaPrevisao,
        tempo_no_status_seg: tempo,
        mensagem: 'SLA retomado e previsão recalculada.',
      };
    });
  }

  async worklog(user: AuthUser, id: number, dto: WorklogDto) {
    await this.obter(user, id, false);
    const row = await this.prisma.$transaction(async (tx) => {
      const created = await tx.worklogs.create({
        data: {
          id_cliente: user.id_cliente,
          id_chamado: id,
          id_tecnico: user.id,
          descricao_atividade: dto.descricao_atividade.trim(),
          tempo_trabalhado_min: dto.tempo_trabalhado_min,
          data_execucao: new Date(dto.data_execucao),
        },
      });
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: 'ADD_WORKLOG',
        tabela_afetada: 'worklogs',
        registro_id: created.id,
        valor_anterior: null,
        valor_novo: {
          tempo_trabalhado_min: dto.tempo_trabalhado_min,
          id_tecnico: user.id,
        },
      });
      return created;
    });
    return row;
  }

  async anexar(
    user: AuthUser,
    id: number,
    file: ArquivoUpload,
    idComentario?: number,
  ) {
    const chamado = await this.obter(user, id);
    if (idComentario) {
      const comentario = await this.prisma.comentarios_chamados.findFirst({
        where: { id: idComentario, id_cliente: user.id_cliente, id_chamado: id },
      });
      if (!comentario) throw new NotFoundException('Comentário não encontrado neste chamado');
      if (user.perfil === 'CRIADOR' && comentario.tipo_visibilidade === 'INTERNO') {
        throw new ForbiddenException('Nota interna restrita à equipe técnica');
      }
    }
    const salvo = this.storage.validar(user.id_cliente, id, file);
    if (salvo.video) {
      // Vídeo só entra na abertura: quem abriu o chamado, na primeira hora e fora dos comentários.
      const naAbertura = Date.now() - chamado.data_abertura.getTime() <= 60 * 60 * 1000;
      if (chamado.id_criador !== user.id || !naAbertura || idComentario) {
        throw new ForbiddenException('Vídeos só podem ser enviados na abertura do chamado, por quem o abriu');
      }
    }
    const conteudoNoBanco = await this.storage.persistir(salvo.caminho_storage, salvo.conteudo, salvo.tipo_mime);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const anexo = await tx.anexos_chamados.create({
          data: {
            id_cliente: user.id_cliente,
            id_chamado: id,
            id_comentario: idComentario,
            nome_arquivo: salvo.nome_arquivo,
            caminho_storage: salvo.caminho_storage,
            tipo_mime: salvo.tipo_mime,
            tamanho_bytes: salvo.tamanho_bytes,
            conteudo: conteudoNoBanco,
          },
          select: {
            id: true,
            id_cliente: true,
            id_chamado: true,
            id_comentario: true,
            nome_arquivo: true,
            caminho_storage: true,
            tipo_mime: true,
            tamanho_bytes: true,
            data_upload: true,
          },
        });
        await this.audit.record(tx, {
          id_cliente: user.id_cliente,
          acao: 'ADD_ANEXO',
          tabela_afetada: 'anexos_chamados',
          registro_id: anexo.id,
          valor_anterior: null,
          valor_novo: {
            nome_arquivo: salvo.nome_arquivo,
            tamanho_bytes: salvo.tamanho_bytes,
          },
        });
        return { ...anexo, tamanho_bytes: Number(anexo.tamanho_bytes) };
      });
    } catch (error) {
      await this.storage.descartar(salvo.caminho_storage);
      throw this.traduzir(error);
    }
  }

  async baixar(user: AuthUser, id: number, anexoId: number) {
    await this.obter(user, id);
    const anexo = await this.prisma.anexos_chamados.findFirst({
      where: { id: anexoId, id_cliente: user.id_cliente, id_chamado: id },
    });
    if (!anexo) throw new NotFoundException('Anexo não encontrado');
    if (user.perfil === 'CRIADOR' && anexo.id_comentario != null) {
      // Anexo de nota interna não pode ser baixado pelo criador (a listagem já o oculta).
      const comentario = await this.prisma.comentarios_chamados.findFirst({
        where: { id: anexo.id_comentario, id_cliente: user.id_cliente, id_chamado: id },
        select: { tipo_visibilidade: true },
      });
      if (comentario?.tipo_visibilidade === 'INTERNO') throw new NotFoundException('Anexo não encontrado');
    }
    return { ...anexo, conteudo: await this.storage.carregar(anexo) };
  }

  async vincularAtivo(user: AuthUser, id: number, dto: AtivoChamadoDto) {
    await this.obter(user, id, false);
    const ativo = await this.prisma.ativos_cmdb.findFirst({
      where: { id: dto.id_ativo, id_cliente: user.id_cliente },
    });
    if (!ativo) throw new NotFoundException('Ativo não encontrado');
    try {
      return await this.prisma.$transaction(async (tx) => {
        const link = await tx.chamados_ativos.create({
          data: {
            id_cliente: user.id_cliente,
            id_chamado: id,
            id_ativo: dto.id_ativo,
          },
        });
        await this.audit.record(tx, {
          id_cliente: user.id_cliente,
          acao: 'LINK_ATIVO',
          tabela_afetada: 'chamados_ativos',
          registro_id: id,
          valor_anterior: null,
          valor_novo: { id_chamado: id, id_ativo: dto.id_ativo },
        });
        return link;
      });
    } catch (error) {
      throw this.traduzir(error);
    }
  }

  private async obter(user: AuthUser, id: number, restringeCriador = true) {
    const chamado = await this.prisma.chamados.findFirst({
      where: { id, id_cliente: user.id_cliente },
    });
    if (!chamado) throw new NotFoundException('Chamado não encontrado');
    if (
      restringeCriador &&
      user.perfil === 'CRIADOR' &&
      chamado.id_criador !== user.id
    ) {
      throw new ForbiddenException('Chamado aberto por outra pessoa');
    }
    return chamado;
  }

  private assertTransicao(atual: string, proximo: string) {
    if (atual === proximo) throw new BadRequestException('O chamado já está neste status');
    if (!TRANSICOES[atual]?.includes(proximo)) {
      throw new BadRequestException(`Transição ${atual} -> ${proximo} não é permitida`);
    }
  }

  private async pausaAberta(idCliente: number, idChamado: number) {
    return this.prisma.pausas_sla.findFirst({
      where: { id_cliente: idCliente, id_chamado: idChamado, data_retomada: null },
    });
  }

  private async tempoNoStatus(chamado: { id: number; id_cliente: number; data_abertura: Date }) {
    const ultimo = await this.prisma.historico_status_chamados.findFirst({
      where: { id_cliente: chamado.id_cliente, id_chamado: chamado.id },
      orderBy: { data_alteracao: 'desc' },
    });
    const base = ultimo?.data_alteracao ?? chamado.data_abertura;
    return Math.max(0, Math.floor((Date.now() - base.getTime()) / 1000));
  }

  private traduzir(error: unknown) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return new ConflictException('Registro duplicado');
    }
    return error;
  }
}
