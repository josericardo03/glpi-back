import type { AuthUser } from '../auth/auth.types.js';
import { possuiPerfil } from '../auth/roles.js';
import type { PrismaService } from '../prisma/prisma.service.js';

type ParaAssumir = {
  status: string;
  id_tecnico_atribuido: number | null;
  id_grupo_responsavel: number | null;
};

/** Grupos de suporte dos quais o usuário é integrante. Uma pessoa pode estar em vários. */
export async function gruposDoUsuario(prisma: PrismaService, user: AuthUser) {
  const rows = await prisma.membros_grupos.findMany({
    where: { id_cliente: user.id_cliente, id_usuario: user.id },
    select: { id_grupo: true },
  });
  return new Set(rows.map((r) => r.id_grupo));
}

/**
 * Com grupo definido, só os integrantes dele assumem o chamado, mesmo que já haja um técnico. Sem grupo, qualquer
 * técnico. Gestores e administradores já podem reatribuir qualquer chamado, então não ficam presos ao grupo.
 */
export function podeAssumir(user: AuthUser, chamado: ParaAssumir, grupos: Set<number>) {
  if (!possuiPerfil(user.perfil, 'TECNICO')) return false;
  if (chamado.status === 'RESOLVIDO' || chamado.status === 'CONCLUIDO') return false;
  if (chamado.id_tecnico_atribuido === user.id) return false;
  if (possuiPerfil(user.perfil, 'GESTOR')) return true;
  return chamado.id_grupo_responsavel === null || grupos.has(chamado.id_grupo_responsavel);
}
