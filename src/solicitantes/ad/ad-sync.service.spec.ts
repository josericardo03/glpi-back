import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { PessoaAd } from './ad-mapeamento.js';
import { AdSyncService } from './ad-sync.service.js';

const pessoa = (n: number, extra: Partial<PessoaAd> = {}): PessoaAd => ({
  guid: `g${n}`,
  login: `pessoa${n}`,
  nome: `Pessoa ${n}`,
  email: `pessoa${n}@sema.mt.gov.br`,
  setor: null,
  ativa: true,
  dn: `CN=Pessoa ${n},OU=1 - USUARIOS,DC=sema`,
  ...extra,
});

const existente = (n: number, extra: Record<string, unknown> = {}) => ({
  id: n,
  id_externo: `g${n}`,
  nome: `Pessoa ${n}`,
  login: `pessoa${n}`,
  email: `pessoa${n}@sema.mt.gov.br`,
  setor_ad: null,
  status: 'ATIVO',
  id_departamento: null,
  ...extra,
});

const CONFIG: Record<string, string> = {
  LDAP_URL: 'ldap://ad.local',
  LDAP_BASE_DN: 'DC=sema',
  LDAP_USUARIO: 'CN=svc',
  LDAP_SENHA: 'x',
};

describe('AdSyncService', () => {
  const prisma = {
    clientes: { findFirst: vi.fn() },
    solicitantes: { findMany: vi.fn(), createMany: vi.fn(), update: vi.fn((a) => a), updateMany: vi.fn() },
    departamentos: { findMany: vi.fn() },
    $transaction: vi.fn(async (ops: unknown[]) => ops),
  };
  const audit = { record: vi.fn() };
  let config: Record<string, string>;
  let service: AdSyncService;
  let doAd: PessoaAd[];

  beforeEach(() => {
    vi.clearAllMocks();
    config = { ...CONFIG };
    doAd = [];
    prisma.clientes.findFirst.mockResolvedValue({ id: 1 });
    prisma.solicitantes.findMany.mockResolvedValue([]);
    prisma.departamentos.findMany.mockResolvedValue([{ id: 7, nome: 'Coordenadoria de TI', codigo_sigla: 'CTI' }]);
    service = new AdSyncService(prisma as never, audit as never, { get: (k: string) => config[k] } as never);
    vi.spyOn(service as never as { buscarNoAd: () => Promise<PessoaAd[]> }, 'buscarNoAd').mockImplementation(async () => doAd);
  });

  it('grava na organização de quem pediu (ex.: a de demonstração) e guarda o resultado separado', async () => {
    doAd = [pessoa(1)];
    await service.sincronizar(5, 'MANUAL', 9);
    expect(prisma.solicitantes.createMany.mock.calls[0]![0].data[0]).toMatchObject({ id_cliente: 5 });
    expect(prisma.solicitantes.findMany.mock.calls[0]![0].where).toMatchObject({ id_cliente: 5 });
    expect(service.situacao(5).ultima).toMatchObject({ criados: 1 });
    expect(service.situacao(1).ultima).toBeNull();
  });

  it('fora da organização do AD não inativa quem já estava cadastrado', async () => {
    prisma.solicitantes.findMany.mockResolvedValue([existente(50, { id_externo: 'demo-1' })]);
    doAd = [pessoa(1)];
    const r = await service.sincronizar(5, 'MANUAL');
    expect(r).toMatchObject({ criados: 1, inativados: 0 });
    expect(prisma.solicitantes.updateMany).not.toHaveBeenCalled();
  });

  it('sem configuração não sincroniza', async () => {
    delete config.LDAP_SENHA;
    await expect(service.sincronizar(1, 'MANUAL')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('cria os internos, ignora contas admin e de serviço e não traz quem já está desativado', async () => {
    doAd = [
      pessoa(1, { setor: 'Nucleo/CTI' }),
      pessoa(2),
      pessoa(3, { login: 'fulanoadmin' }),
      pessoa(4, { dn: 'CN=USER_OTRS,OU=Conta de Servicos,DC=sema' }),
      pessoa(5, { ativa: false }),
    ];
    const r = await service.sincronizar(1, 'MANUAL', 9);
    expect(r).toMatchObject({ encontrados: 5, criados: 2, ignorados: 3, atualizados: 0, inativados: 0 });
    const criados = prisma.solicitantes.createMany.mock.calls[0]![0].data;
    expect(criados[0]).toMatchObject({ tipo: 'INTERNO', origem: 'AD', id_externo: 'g1', login: 'pessoa1', id_departamento: 7, setor_ad: 'Nucleo/CTI' });
    // Auditoria só com totais.
    expect(JSON.stringify(audit.record.mock.calls[0]![1])).not.toContain('pessoa1');
  });

  it('atualiza quem mudou, mantém o setor do gestor e inativa quem saiu do AD', async () => {
    prisma.solicitantes.findMany.mockResolvedValue([
      existente(1, { id_departamento: 3 }),
      existente(2),
      existente(3),
    ]);
    doAd = [pessoa(1, { nome: 'Pessoa Um' }), pessoa(2, { ativa: false })];
    const r = await service.sincronizar(1, 'MANUAL');
    expect(r).toMatchObject({ atualizados: 2, inativados: 2, criados: 0 });
    const updates = prisma.$transaction.mock.calls[0]![0] as { where: unknown; data: Record<string, unknown> }[];
    expect(updates[0]!.data).toMatchObject({ nome: 'Pessoa Um', id_departamento: 3 });
    expect(updates[1]!.data).toMatchObject({ status: 'INATIVO' });
    expect(prisma.solicitantes.updateMany.mock.calls[0]![0]).toMatchObject({ where: { id: { in: [3] } }, data: { status: 'INATIVO' } });
  });

  it('nada mudou: nenhuma escrita', async () => {
    prisma.solicitantes.findMany.mockResolvedValue([existente(1)]);
    doAd = [pessoa(1)];
    const r = await service.sincronizar(1, 'MANUAL');
    expect(r).toMatchObject({ atualizados: 0, criados: 0, inativados: 0 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('AD vazio é erro, não inativa todo mundo', async () => {
    prisma.solicitantes.findMany.mockResolvedValue([existente(1)]);
    await expect(service.sincronizar(1, 'MANUAL')).rejects.toThrow('nenhum usuário');
    expect(prisma.solicitantes.updateMany).not.toHaveBeenCalled();
    expect(service.situacao(1).ultimo_erro?.mensagem).toContain('nenhum usuário');
  });

  it('recusa inativar mais de 30% de uma vez, a não ser forçando', async () => {
    prisma.solicitantes.findMany.mockResolvedValue(Array.from({ length: 100 }, (_, i) => existente(i)));
    doAd = Array.from({ length: 60 }, (_, i) => pessoa(i));
    await expect(service.sincronizar(1, 'MANUAL')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.solicitantes.updateMany).not.toHaveBeenCalled();
    const r = await service.sincronizar(1, 'MANUAL', null, true);
    expect(r.inativados).toBe(40);
  });

  it('não roda duas ao mesmo tempo', async () => {
    doAd = [pessoa(1)];
    const primeira = service.sincronizar(1, 'MANUAL');
    await expect(service.sincronizar(1, 'MANUAL')).rejects.toThrow('em andamento');
    await primeira;
  });
});
