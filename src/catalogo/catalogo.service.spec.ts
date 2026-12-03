/** Qualquer método de evento vira um espião que não faz nada. */
const EVENTOS_FALSOS = new Proxy({}, { get: () => vi.fn() });

import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.types.js';
import { CatalogoService } from './catalogo.service.js';

const base: AuthUser = {
  id: 7,
  id_cliente: 1,
  email: 's@x.com',
  nome: 'Usuário',
  perfil: 'CRIADOR',
  cargo: 'Analista',
  status: 'ATIVO',
};
const gestor: AuthUser = { ...base, id: 20, perfil: 'GESTOR' };

describe('CatalogoService', () => {
  const tx = {
    requisicoes_aprovacao: { create: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
    mudancas: { findFirst: vi.fn(), update: vi.fn() },
  };
  const prisma = {
    chamados: { findFirst: vi.fn() },
    mudancas: { findFirst: vi.fn() },
    usuarios: { findFirst: vi.fn() },
    requisicoes_aprovacao: { findFirst: vi.fn() },
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const audit = { record: vi.fn() };
  const chamados = { mudarStatus: vi.fn() };
  let service: CatalogoService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new CatalogoService(prisma as never, audit as never, EVENTOS_FALSOS as never, chamados as never);
  });

  describe('problema', () => {
    beforeEach(() => {
      Object.assign(tx, { problemas: { create: vi.fn(async ({ data }: { data: object }) => ({ id: 5, ...data })) }, chamados_problemas: { create: vi.fn() } });
    });

    it('registrar um problema num chamado resolvido reabre o chamado', async () => {
      prisma.chamados.findFirst.mockResolvedValue({ id: 1, status: 'RESOLVIDO' });
      const r = await service.problema(gestor, { titulo: 'Falha no ERP', descricao: 'Cai toda segunda', prioridade: 'ALTA', id_chamado: 1 });
      expect(r.chamado_reaberto).toBe(true);
      expect(chamados.mudarStatus).toHaveBeenCalledWith(gestor, 1, { status_novo: 'EM_ATENDIMENTO', motivo_reabertura: 'Problema #5 registrado: Falha no ERP' });
    });

    it('chamado em atendimento ou concluído não muda', async () => {
      for (const status of ['EM_ATENDIMENTO', 'CONCLUIDO']) {
        prisma.chamados.findFirst.mockResolvedValue({ id: 1, status });
        const r = await service.problema(gestor, { titulo: 'Falha no ERP', descricao: 'Cai toda segunda', prioridade: 'ALTA', id_chamado: 1 });
        expect(r.chamado_reaberto).toBe(false);
      }
      expect(chamados.mudarStatus).not.toHaveBeenCalled();
    });
  });

  describe('criarAprovacao', () => {
    it('o solicitante não pede aprovação para o chamado de outra pessoa', async () => {
      prisma.chamados.findFirst.mockResolvedValue({ id: 1, id_criador: 99 });
      await expect(
        service.criarAprovacao(base, { descricao: 'preciso', id_aprovador: 20, id_chamado: 1 }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('ninguém aprova a própria solicitação', async () => {
      prisma.chamados.findFirst.mockResolvedValue({ id: 1, id_criador: 20 });
      prisma.usuarios.findFirst.mockResolvedValue({ id: 20, perfil: 'GESTOR' });
      await expect(
        service.criarAprovacao(gestor, { descricao: 'preciso', id_aprovador: 20, id_chamado: 1 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('só procura aprovadores ativos', async () => {
      prisma.chamados.findFirst.mockResolvedValue({ id: 1, id_criador: 7 });
      prisma.usuarios.findFirst.mockResolvedValue(null);
      await expect(
        service.criarAprovacao(base, { descricao: 'preciso', id_aprovador: 20, id_chamado: 1 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.usuarios.findFirst.mock.calls[0]![0].where.status).toBe('ATIVO');
    });
  });

  describe('decidir', () => {
    const pendente = { id: 4, id_cliente: 1, id_aprovador: 20, id_chamado: 1, id_mudanca: null, status: 'PENDENTE' };

    it('a segunda decisão simultânea recebe conflito (atualização condicionada a PENDENTE)', async () => {
      prisma.requisicoes_aprovacao.findFirst.mockResolvedValue(pendente);
      tx.requisicoes_aprovacao.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.decidir(gestor, 4, { status: 'APROVADO' })).rejects.toBeInstanceOf(ConflictException);
      expect(tx.requisicoes_aprovacao.updateMany.mock.calls[0]![0].where.status).toBe('PENDENTE');
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('registra a decisão quando ainda estava pendente', async () => {
      prisma.requisicoes_aprovacao.findFirst.mockResolvedValue(pendente);
      tx.requisicoes_aprovacao.updateMany.mockResolvedValue({ count: 1 });
      tx.requisicoes_aprovacao.findUniqueOrThrow.mockResolvedValue({ ...pendente, status: 'APROVADO' });
      await expect(service.decidir(gestor, 4, { status: 'APROVADO' })).resolves.toMatchObject({ status: 'APROVADO' });
      expect(audit.record).toHaveBeenCalledOnce();
    });
  });
});
