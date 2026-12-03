import { ConflictException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { PessoaAd } from '../../solicitantes/ad/ad-mapeamento.js';
import type { AuthUser } from '../auth.types.js';
import { AcessoAdService, normalizarLogin } from './acesso-ad.service.js';

const CONFIG: Record<string, string> = {
  LDAP_URL: 'ldap://ad.local',
  LDAP_BASE_DN: 'OU=1 - USUARIOS,DC=sema,DC=mt,DC=gov,DC=br',
};

const maria: PessoaAd = {
  guid: 'abc123',
  login: 'mariasouza',
  nome: 'Maria Souza',
  email: 'mariasouza@sema.mt.gov.br',
  setor: 'CTI',
  ativa: true,
  dn: 'CN=Maria Souza,OU=1 - USUARIOS,DC=sema',
};
const ctx = { ip: '10.0.0.1', agente: 'teste' };
const admin: AuthUser = { id: 1, id_cliente: 1, email: 'a@x', nome: 'Admin', perfil: 'ADMIN', cargo: 'x', status: 'ATIVO' };

describe('acesso pela conta da rede', () => {
  const tx = {
    usuarios: { create: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  };
  const prisma = {
    clientes: { findFirst: vi.fn() },
    usuarios: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    departamentos: { findMany: vi.fn(), findFirst: vi.fn() },
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const auth = { abrirSessao: vi.fn() };
  const audit = { record: vi.fn() };
  const eventos = { notificar: vi.fn() };
  const limitador = { checar: vi.fn(), falhar: vi.fn(), limpar: vi.fn(), exigir: vi.fn() };
  const jwt = new JwtService({ secret: 'segredo-de-teste-com-mais-de-32-caracteres' });
  let config: Record<string, string>;
  let service: AcessoAdService;
  let ad: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    config = { ...CONFIG };
    prisma.clientes.findFirst.mockResolvedValue({ id: 1 });
    prisma.usuarios.findFirst.mockResolvedValue(null);
    prisma.usuarios.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }]);
    prisma.departamentos.findMany.mockResolvedValue([{ id: 7, nome: 'CTI', codigo_sigla: 'CTI' }]);
    tx.usuarios.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 50, ...data }));
    auth.abrirSessao.mockResolvedValue({ access_token: 'tk', refresh_token: 'rt' });
    service = new AcessoAdService(
      prisma as never,
      { get: (k: string) => config[k] } as never,
      jwt,
      auth as never,
      audit as never,
      limitador as never,
      eventos as never,
    );
    ad = vi.fn(async () => maria);
    vi.spyOn(service as never as { autenticarNoAd: typeof ad }, 'autenticarNoAd').mockImplementation(ad);
  });

  it('normaliza o login digitado de vários jeitos', () => {
    expect(normalizarLogin(' SEMA\\MariaSouza ')).toBe('mariasouza');
    expect(normalizarLogin('mariasouza@sema.mt.gov.br')).toBe('mariasouza');
    expect(normalizarLogin('maria*)(uid=*')).toBeNull();
  });

  it('senha vazia nunca chega ao AD (evita o bind anônimo)', async () => {
    await expect(service.login({ login: 'mariasouza', senha: '' }, ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(ad).not.toHaveBeenCalled();
  });

  it('sem AD configurado, a rota não existe', async () => {
    delete config.LDAP_URL;
    await expect(service.login({ login: 'mariasouza', senha: 'x' }, ctx)).rejects.toThrow('não está habilitado');
  });

  it('primeiro acesso: pede o cadastro, com os dados do AD e os setores', async () => {
    const r = await service.login({ login: 'SEMA\\mariasouza', senha: 'certa' }, ctx);
    expect(ad).toHaveBeenCalledWith('mariasouza', 'certa');
    expect(r).toMatchObject({ situacao: 'CADASTRO', dados: { nome: 'Maria Souza', login: 'mariasouza' }, departamentos: [{ id: 7 }] });
    expect(auth.abrirSessao).not.toHaveBeenCalled();
  });

  it('conta admin ou de serviço não pede acesso', async () => {
    ad.mockResolvedValue({ ...maria, login: 'mariaadmin' });
    await expect(service.login({ login: 'mariaadmin', senha: 'x' }, ctx)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('conta desativada no AD não entra', async () => {
    ad.mockResolvedValue({ ...maria, ativa: false });
    await expect(service.login({ login: 'mariasouza', senha: 'x' }, ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('o pedido cria a conta pendente, sem senha local, e avisa os administradores', async () => {
    const { token_cadastro } = (await service.login({ login: 'mariasouza', senha: 'certa' }, ctx)) as { token_cadastro: string };
    const r = await service.pedirAcesso({ token_cadastro, email: 'Maria@SEMA.mt.gov.br', cargo: ' Analista Ambiental ', motivo: 'Abrir chamados' }, ctx);
    expect(r).toEqual({ situacao: 'AGUARDANDO', nome: 'Maria Souza' });
    expect(tx.usuarios.create.mock.calls[0]![0].data).toMatchObject({
      email: 'maria@sema.mt.gov.br',
      cargo: 'Analista Ambiental',
      status: 'PENDENTE_CONFIRMACAO',
      origem: 'AD',
      id_externo_ad: 'abc123',
      senha_hash: expect.not.stringMatching(/^\$2/),
    });
    expect(eventos.notificar.mock.calls[0]![1]).toEqual([1, 2]);
  });

  it('token de cadastro inválido é recusado', async () => {
    await expect(service.pedirAcesso({ token_cadastro: 'qualquer', email: 'a@x.com', cargo: 'x' }, ctx)).rejects.toThrow('acabou');
    const acesso = await jwt.signAsync({ guid: 'x', login: 'x', id_cliente: 1 }, { audience: 'itsm-portal' });
    await expect(service.pedirAcesso({ token_cadastro: acesso, email: 'a@x.com', cargo: 'x' }, ctx)).rejects.toThrow('acabou');
  });

  it('enquanto pendente ou recusado, só vê a situação; aprovado, entra', async () => {
    prisma.usuarios.findFirst.mockResolvedValue({ id: 50, id_cliente: 1, status: 'PENDENTE_CONFIRMACAO', nome: 'Maria Souza', login_ad: 'mariasouza', clientes: { status: 'ATIVO' } });
    expect(await service.login({ login: 'mariasouza', senha: 'certa' }, ctx)).toMatchObject({ situacao: 'AGUARDANDO' });
    prisma.usuarios.findFirst.mockResolvedValue({ id: 50, status: 'RECUSADO', decisao_motivo: 'Fora do piloto', nome: 'Maria Souza', clientes: { status: 'ATIVO' } });
    expect(await service.login({ login: 'mariasouza', senha: 'certa' }, ctx)).toMatchObject({ situacao: 'RECUSADO', motivo: 'Fora do piloto' });
    prisma.usuarios.findFirst.mockResolvedValue({ id: 50, id_cliente: 1, status: 'ATIVO', nome: 'Maria Souza', login_ad: 'mariasouza', clientes: { status: 'ATIVO' } });
    expect(await service.login({ login: 'mariasouza', senha: 'certa' }, ctx)).toMatchObject({ situacao: 'ATIVO', access_token: 'tk' });
    expect(auth.abrirSessao).toHaveBeenCalledTimes(1);
  });

  it('aprovar sem cargo mantém o que a pessoa informou', async () => {
    prisma.usuarios.findFirst.mockResolvedValue({ id: 50, status: 'PENDENTE_CONFIRMACAO', cargo: 'Analista Ambiental' });
    tx.usuarios.updateMany.mockResolvedValue({ count: 1 });
    tx.usuarios.findUniqueOrThrow.mockResolvedValue({ id: 50 });
    await service.decidir(admin, 50, { decisao: 'APROVAR', perfil: 'CRIADOR' });
    expect(tx.usuarios.updateMany.mock.calls[0]![0].data).toMatchObject({ cargo: 'Analista Ambiental' });
  });

  it('aprovar define o perfil e o cargo corrigido; decisão repetida dá conflito', async () => {
    prisma.usuarios.findFirst.mockResolvedValue({ id: 50, status: 'PENDENTE_CONFIRMACAO', cargo: 'Analista' });
    tx.usuarios.updateMany.mockResolvedValue({ count: 1 });
    tx.usuarios.findUniqueOrThrow.mockResolvedValue({ id: 50, status: 'ATIVO', perfil: 'TECNICO' });
    await service.decidir(admin, 50, { decisao: 'APROVAR', perfil: 'TECNICO', cargo: ' Analista de Sistemas ' });
    expect(tx.usuarios.updateMany.mock.calls[0]![0].data).toMatchObject({ status: 'ATIVO', perfil: 'TECNICO', cargo: 'Analista de Sistemas' });
    expect(eventos.notificar).toHaveBeenCalled();
    tx.usuarios.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.decidir(admin, 50, { decisao: 'RECUSAR', motivo: 'Não' })).rejects.toBeInstanceOf(ConflictException);
  });
});
