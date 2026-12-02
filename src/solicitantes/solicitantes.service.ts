import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '../auth/auth.types.js';
import { possuiPerfil } from '../auth/roles.js';
import { AuditService } from '../audit/audit.service.js';
import { conflito } from '../common/conflito.js';
import { fatia } from '../common/paginacao.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { cpfValido, digitosCpf } from './cpf.js';
import {
  CreateSolicitanteDto,
  TIPOS_SOLICITANTE,
  type TipoSolicitante,
  UpdateSolicitanteDto,
} from './dto/solicitante.dto.js';

export type ConsultaSolicitantes = {
  busca?: string;
  tipo?: string;
  status?: string;
  limite?: string;
  pagina?: string;
};

type Dados = {
  tipo: TipoSolicitante;
  cpf: string | null;
  email: string | null;
  id_departamento: number | null;
};

const DUPLICADO = 'Já existe um solicitante com este CPF';
const comSetor = { departamento: { select: { id: true, nome: true } } } as const;

@Injectable()
export class SolicitantesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async listar(user: AuthUser, consulta: ConsultaSolicitantes) {
    if (consulta.tipo && !TIPOS_SOLICITANTE.includes(consulta.tipo as TipoSolicitante)) {
      throw new BadRequestException('tipo inválido');
    }
    if (consulta.status && consulta.status !== 'ATIVO' && consulta.status !== 'INATIVO') {
      throw new BadRequestException('status inválido');
    }
    const busca = consulta.busca?.trim().slice(0, 100);
    const digitos = busca && /^[\d.\- ]+$/.test(busca) ? digitosCpf(busca) : '';
    const where: Prisma.solicitantesWhereInput = {
      id_cliente: user.id_cliente,
      ...(consulta.tipo ? { tipo: consulta.tipo } : {}),
      ...(consulta.status ? { status: consulta.status } : {}),
      ...(busca
        ? {
            OR: [
              { nome: { contains: busca, mode: 'insensitive' } },
              { email: { contains: busca, mode: 'insensitive' } },
              { login: { contains: busca, mode: 'insensitive' } },
              ...(digitos ? [{ cpf: { contains: digitos } }] : []),
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.solicitantes.findMany({
        where,
        include: comSetor,
        orderBy: [{ nome: 'asc' }, { id: 'asc' }],
        ...fatia(consulta.limite, consulta.pagina, 50, 200),
      }),
      this.prisma.solicitantes.count({ where }),
    ]);
    return { rows, total };
  }

  async criar(user: AuthUser, dto: CreateSolicitanteDto) {
    const dados = await this.validar(user.id_cliente, {
      tipo: dto.tipo,
      cpf: dto.cpf ?? null,
      email: dto.email ?? null,
      id_departamento: dto.id_departamento ?? null,
    });
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.solicitantes.create({
          data: { id_cliente: user.id_cliente, nome: dto.nome.trim(), ...dados },
          include: comSetor,
        });
        // A auditoria não pode ser apagada, por isso não recebe CPF nem e-mail.
        await this.audit.record(tx, {
          id_cliente: user.id_cliente,
          acao: 'CREATE_SOLICITANTE',
          tabela_afetada: 'solicitantes',
          registro_id: row.id,
          valor_anterior: null,
          valor_novo: { nome: row.nome, tipo: row.tipo },
        });
        return row;
      });
    } catch (error) {
      throw conflito(error, DUPLICADO);
    }
  }

  async atualizar(user: AuthUser, id: number, dto: UpdateSolicitanteDto) {
    const atual = await this.prisma.solicitantes.findFirst({ where: { id, id_cliente: user.id_cliente } });
    if (!atual) throw new NotFoundException('Solicitante não encontrado');
    if (dto.status && dto.status !== atual.status && !possuiPerfil(user.perfil, 'GESTOR')) {
      throw new ForbiddenException('Somente gestores ativam ou inativam solicitantes');
    }
    // Os dados do interno vêm do AD, inclusive a situação. Aqui o gestor só preenche o setor que o AD não informa.
    if (atual.tipo === 'INTERNO') {
      const { id_departamento, ...outros } = dto;
      if (Object.values(outros).some((v) => v !== undefined)) {
        throw new BadRequestException('Os dados de usuários internos vêm do AD e não são editados aqui');
      }
      if (id_departamento === undefined) {
        return this.prisma.solicitantes.findFirstOrThrow({ where: { id, id_cliente: user.id_cliente }, include: comSetor });
      }
      if (!possuiPerfil(user.perfil, 'GESTOR')) throw new ForbiddenException('Somente gestores definem o setor de usuários internos');
      return this.definirSetorInterno(user, atual, id_departamento);
    }
    const idDepartamento = dto.id_departamento === undefined ? atual.id_departamento : dto.id_departamento;
    const dados = await this.validar(
      user.id_cliente,
      {
        tipo: dto.tipo ?? (atual.tipo as TipoSolicitante),
        cpf: dto.cpf === undefined ? atual.cpf : dto.cpf,
        email: dto.email === undefined ? atual.email : dto.email,
        id_departamento: idDepartamento,
      },
      // Um setor desativado depois do cadastro não impede corrigir os outros dados.
      idDepartamento !== atual.id_departamento,
    );
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.solicitantes.update({
          where: { id_cliente_id: { id_cliente: user.id_cliente, id } },
          data: { nome: dto.nome?.trim(), status: dto.status, ...dados },
          include: comSetor,
        });
        await this.audit.record(tx, {
          id_cliente: user.id_cliente,
          acao: 'UPDATE_SOLICITANTE',
          tabela_afetada: 'solicitantes',
          registro_id: id,
          valor_anterior: { nome: atual.nome, tipo: atual.tipo, status: atual.status },
          valor_novo: { nome: row.nome, tipo: row.tipo, status: row.status },
        });
        return row;
      });
    } catch (error) {
      throw conflito(error, DUPLICADO);
    }
  }

  private async definirSetorInterno(user: AuthUser, atual: { id: number; id_departamento: number | null }, idDepartamento: number | null) {
    if (idDepartamento) {
      const setor = await this.prisma.departamentos.findFirst({ where: { id: idDepartamento, id_cliente: user.id_cliente, status: 'ATIVO' } });
      if (!setor) throw new NotFoundException('Setor não encontrado');
    }
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.solicitantes.update({
        where: { id_cliente_id: { id_cliente: user.id_cliente, id: atual.id } },
        data: { id_departamento: idDepartamento },
        include: comSetor,
      });
      await this.audit.record(tx, {
        id_cliente: user.id_cliente,
        acao: 'UPDATE_SOLICITANTE',
        tabela_afetada: 'solicitantes',
        registro_id: atual.id,
        valor_anterior: { id_departamento: atual.id_departamento },
        valor_novo: { id_departamento: idDepartamento },
      });
      return row;
    });
  }

  /** Regras do mini cadastro por tipo. Devolve os dados já normalizados. */
  private async validar(idCliente: number, dados: Dados, conferirSetor = true): Promise<Dados> {
    const cpf = dados.cpf ? digitosCpf(dados.cpf) : null;
    if (dados.cpf && !cpfValido(dados.cpf)) throw new BadRequestException('CPF inválido');
    const email = dados.email?.trim().toLowerCase() || null;
    if (dados.tipo !== 'INTERNO') {
      if (!cpf) throw new BadRequestException('Informe o CPF');
      if (!email) throw new BadRequestException('Informe o e-mail');
    }
    if (dados.tipo === 'INTERNO_SEM_CADASTRO' && !dados.id_departamento) {
      throw new BadRequestException('Informe o setor');
    }
    // Pessoa de fora da organização não pertence a um setor.
    const id_departamento = dados.tipo === 'EXTERNO' ? null : dados.id_departamento;
    if (id_departamento && conferirSetor) {
      const setor = await this.prisma.departamentos.findFirst({
        where: { id: id_departamento, id_cliente: idCliente, status: 'ATIVO' },
      });
      if (!setor) throw new NotFoundException('Setor não encontrado');
    }
    return { tipo: dados.tipo, cpf, email, id_departamento };
  }
}
