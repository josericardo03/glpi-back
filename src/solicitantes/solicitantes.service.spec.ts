import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.types.js';
import { cpfValido } from './cpf.js';
import { SolicitantesService } from './solicitantes.service.js';

const criador: AuthUser = {
  id: 7,
  id_cliente: 1,
  email: 'c@x.com',
  nome: 'Criador',
  perfil: 'CRIADOR',
  cargo: 'Atendente',
  status: 'ATIVO',
};
// CPF fictício, apenas com os dígitos verificadores corretos.
const CPF = '123.456.789-09';

const interno = {
  id: 1,
  tipo: 'INTERNO',
  nome: 'Caio',
  cpf: null,
  email: null,
  id_departamento: null,
  status: 'ATIVO',
};

describe('CPF', () => {
  it('confere os dígitos verificadores', () => {
    expect(cpfValido(CPF)).toBe(true);
    expect(cpfValido('123.456.789-00')).toBe(false);
    expect(cpfValido('111.111.111-11')).toBe(false);
    expect(cpfValido('123')).toBe(false);
  });
});

describe('SolicitantesService', () => {
  const tx = { solicitantes: { create: vi.fn(), update: vi.fn() } };
  const prisma = {
    solicitantes: { findFirst: vi.fn() },
    departamentos: { findFirst: vi.fn() },
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const audit = { record: vi.fn() };
  let service: SolicitantesService;

  beforeEach(() => {
    vi.clearAllMocks();
    tx.solicitantes.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 1, ...data }));
    tx.solicitantes.update.mockImplementation(async ({ data }: { data: object }) => ({ id: 1, ...data }));
    prisma.departamentos.findFirst.mockResolvedValue({ id: 3 });
    service = new SolicitantesService(prisma as never, audit as never);
  });

  it('cadastra um externo sem setor e não grava CPF nem e-mail na auditoria', async () => {
    await service.criar(criador, {
      tipo: 'EXTERNO',
      nome: ' Ana Externa ',
      cpf: CPF,
      email: 'Ana@X.com',
      id_departamento: 3,
    });
    expect(tx.solicitantes.create.mock.calls[0]![0].data).toMatchObject({
      nome: 'Ana Externa',
      cpf: '12345678909',
      email: 'ana@x.com',
      id_departamento: null,
    });
    const auditado = JSON.stringify(audit.record.mock.calls[0]![1]);
    expect(auditado).not.toContain('12345678909');
    expect(auditado).not.toContain('ana@x.com');
  });

  it('exige CPF e e-mail de externo', async () => {
    await expect(service.criar(criador, { tipo: 'EXTERNO', nome: 'Ana', email: 'a@x.com' })).rejects.toThrow(
      'Informe o CPF',
    );
    await expect(service.criar(criador, { tipo: 'EXTERNO', nome: 'Ana', cpf: CPF })).rejects.toThrow(
      'Informe o e-mail',
    );
  });

  it('recusa CPF inválido', async () => {
    await expect(
      service.criar(criador, { tipo: 'EXTERNO', nome: 'Ana', cpf: '123.456.789-00', email: 'a@x.com' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('interno sem cadastro exige um setor ativo do cliente', async () => {
    const base = { tipo: 'INTERNO_SEM_CADASTRO' as const, nome: 'Bia', cpf: CPF, email: 'b@x.com' };
    await expect(service.criar(criador, base)).rejects.toThrow('Informe o setor');
    prisma.departamentos.findFirst.mockResolvedValue(null);
    await expect(service.criar(criador, { ...base, id_departamento: 99 })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('interno do AD: situação segue o AD; o gestor só define o setor', async () => {
    prisma.solicitantes.findFirst.mockResolvedValue(interno);
    await expect(service.atualizar({ ...criador, perfil: 'GESTOR' }, 1, { status: 'INATIVO' })).rejects.toThrow('vêm do AD');
    await expect(service.atualizar(criador, 1, { id_departamento: 3 })).rejects.toBeInstanceOf(ForbiddenException);
    await service.atualizar({ ...criador, perfil: 'GESTOR' }, 1, { id_departamento: 3 });
    expect(tx.solicitantes.update.mock.calls.at(-1)![0].data).toEqual({ id_departamento: 3 });
  });

  it('interno (vindo do AD) não tem os dados editados aqui', async () => {
    prisma.solicitantes.findFirst.mockResolvedValue(interno);
    await expect(service.atualizar(criador, 1, { nome: 'Outro nome' })).rejects.toThrow('vêm do AD');
  });

  it('só o gestor inativa um solicitante', async () => {
    prisma.solicitantes.findFirst.mockResolvedValue({ ...interno, tipo: 'EXTERNO', cpf: '12345678909', email: 'c@x.com' });
    await expect(service.atualizar(criador, 1, { status: 'INATIVO' })).rejects.toBeInstanceOf(ForbiddenException);
    await service.atualizar({ ...criador, perfil: 'GESTOR' }, 1, { status: 'INATIVO' });
    expect(tx.solicitantes.update).toHaveBeenCalled();
  });

  it('a mudança de tipo revalida os campos obrigatórios', async () => {
    prisma.solicitantes.findFirst.mockResolvedValue({ ...interno, tipo: 'EXTERNO', cpf: '12345678909', email: 'c@x.com' });
    await expect(service.atualizar(criador, 1, { tipo: 'INTERNO_SEM_CADASTRO' })).rejects.toThrow('Informe o setor');
  });
});
