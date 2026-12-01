import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.types.js';
import { ChamadosService } from './chamados.service.js';

const tecnico: AuthUser = {
  id: 9,
  id_cliente: 1,
  email: 't@x.com',
  nome: 'Técnico',
  perfil: 'TECNICO',
  cargo: 'Analista',
  status: 'ATIVO',
};

describe('ChamadosService: assumir', () => {
  const chamado = { id: 10, id_cliente: 1, id_criador: 7, status: 'EM_ATENDIMENTO', id_tecnico_atribuido: 20, id_grupo_responsavel: 4 };
  const prisma = { chamados: { findFirst: vi.fn() }, membros_grupos: { findMany: vi.fn() } };
  let service: ChamadosService;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.chamados.findFirst.mockResolvedValue(chamado);
    prisma.membros_grupos.findMany.mockResolvedValue([{ id_grupo: 2 }, { id_grupo: 4 }]);
    service = new ChamadosService(prisma as never, {} as never, {} as never, {} as never, {} as never);
  });

  it('integrante do grupo (mesmo estando em vários) assume chamado que já está com outra pessoa', async () => {
    const atribuir = vi.spyOn(service, 'atribuir').mockResolvedValue({} as never);
    await service.assumir(tecnico, 10);
    expect(atribuir).toHaveBeenCalledWith(tecnico, 10, { id_tecnico_atribuido: 9 });
  });

  it('técnico de outro grupo não assume', async () => {
    prisma.membros_grupos.findMany.mockResolvedValue([{ id_grupo: 2 }]);
    await expect(service.assumir(tecnico, 10)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('sem grupo definido, qualquer técnico assume', async () => {
    prisma.chamados.findFirst.mockResolvedValue({ ...chamado, id_grupo_responsavel: null });
    prisma.membros_grupos.findMany.mockResolvedValue([]);
    vi.spyOn(service, 'atribuir').mockResolvedValue({} as never);
    await expect(service.assumir(tecnico, 10)).resolves.toBeDefined();
  });

  it('gestor assume de qualquer grupo', async () => {
    prisma.membros_grupos.findMany.mockResolvedValue([]);
    vi.spyOn(service, 'atribuir').mockResolvedValue({} as never);
    await expect(service.assumir({ ...tecnico, perfil: 'GESTOR' }, 10)).resolves.toBeDefined();
  });

  it('não assume o que já é seu', async () => {
    prisma.chamados.findFirst.mockResolvedValue({ ...chamado, id_tecnico_atribuido: 9 });
    await expect(service.assumir(tecnico, 10)).rejects.toBeInstanceOf(ConflictException);
  });

  it('não assume chamado resolvido', async () => {
    prisma.chamados.findFirst.mockResolvedValue({ ...chamado, status: 'RESOLVIDO' });
    await expect(service.assumir(tecnico, 10)).rejects.toThrow('já foi resolvido');
  });
});
