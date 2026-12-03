import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '../auth/auth.types.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { FUSO, diaObrigatorio, intervaloDias, whereChamados, type ConsultaLista } from './chamado-consulta.js';

/** Filtros do relatório de chamados. O universo são os chamados ABERTOS no período. */
export type ConsultaRelatorio = Pick<
  ConsultaLista,
  'de' | 'ate' | 'status' | 'prioridade' | 'tipo' | 'id_grupo' | 'id_tecnico' | 'id_solicitante'
> & {
  /** Inclui as subcategorias. */
  id_categoria?: string;
  /** Setor do solicitante; inclui os setores abaixo dele. */
  id_departamento?: string;
};

/** Acima disso a lista detalhada vem cortada (os totais continuam completos). */
export const LIMITE_LISTA = 3000;
/** Períodos maiores que isso são mostrados mês a mês. */
const DIAS_POR_DIA = 62;

type Metricas = {
  total: number;
  resolvidos: number;
  em_aberto: number;
  tma_min: number | null;
  sla_pct: number | null;
  sla_vencidos: number;
  reabertos: number;
};

/** Mesmas métricas para o total e para cada agrupamento. */
const METRICAS = Prisma.sql`
  COUNT(*)::int AS total,
  COUNT(*) FILTER (WHERE b.resolvido)::int AS resolvidos,
  COUNT(*) FILTER (WHERE NOT b.resolvido)::int AS em_aberto,
  ROUND(AVG(b.minutos) FILTER (WHERE b.resolvido))::int AS tma_min,
  CASE WHEN COUNT(*) FILTER (WHERE b.no_prazo IS NOT NULL) = 0 THEN NULL
    ELSE ROUND(100.0 * COUNT(*) FILTER (WHERE b.no_prazo) / COUNT(*) FILTER (WHERE b.no_prazo IS NOT NULL), 1)::float8
  END AS sla_pct,
  COUNT(*) FILTER (WHERE b.sla_vencido)::int AS sla_vencidos,
  COUNT(*) FILTER (WHERE b.reaberto)::int AS reabertos
`;

@Injectable()
export class RelatorioService {
  constructor(private readonly prisma: PrismaService) {}

  async chamados(user: AuthUser, consulta: ConsultaRelatorio) {
    if (!consulta.de || !consulta.ate) throw new BadRequestException('de e ate são obrigatórios');
    const de = diaObrigatorio(consulta.de, 'de');
    const ate = diaObrigatorio(consulta.ate, 'ate');
    if (de > ate) throw new BadRequestException('de não pode ser posterior a ate');
    const { inicio, fim } = intervaloDias(de, ate);
    const dias = Math.round((fim.getTime() - inicio.getTime()) / 86_400_000);
    if (dias > 731) throw new BadRequestException('O período do relatório vai até 2 anos');

    const filtro = this.filtro(user, consulta, de, ate);
    const base = Prisma.sql`
      WITH base AS (
        SELECT c.*,
          (c.status IN ('RESOLVIDO', 'CONCLUIDO') AND c.data_resolucao IS NOT NULL) AS resolvido,
          CASE WHEN c.data_resolucao IS NOT NULL
            THEN EXTRACT(EPOCH FROM (c.data_resolucao - c.data_abertura)) / 60 END AS minutos,
          CASE WHEN c.data_resolucao IS NOT NULL AND c.data_previsao_resolucao IS NOT NULL
            THEN c.data_resolucao <= c.data_previsao_resolucao END AS no_prazo,
          EXISTS (
            SELECT 1 FROM historico_status_chamados h
            WHERE h.id_cliente = c.id_cliente AND h.id_chamado = c.id
              AND h.status_anterior IN ('RESOLVIDO', 'CONCLUIDO')
              AND h.status_novo IN ('NOVO', 'EM_ATENDIMENTO', 'PENDENTE')
          ) AS reaberto
        FROM chamados c
        WHERE ${filtro}
      )`;
    const porMes = dias > DIAS_POR_DIA;
    const unidade = porMes ? Prisma.sql`'month'` : Prisma.sql`'day'`;
    const formato = porMes ? 'YYYY-MM' : 'YYYY-MM-DD';

    const [totais, porTecnico, porSolicitante, porSetor, porCategoria, porGrupo, porStatus, porPrioridade, volume, lista] =
      await Promise.all([
        this.prisma.$queryRaw<Metricas[]>(Prisma.sql`${base} SELECT ${METRICAS} FROM base b`),
        this.prisma.$queryRaw<(Metricas & { id: number | null; nome: string | null })[]>(Prisma.sql`${base}
          SELECT u.id, u.nome, ${METRICAS}
          FROM base b
          LEFT JOIN usuarios u ON u.id_cliente = b.id_cliente AND u.id = b.id_tecnico_atribuido
          GROUP BY u.id, u.nome
          ORDER BY total DESC, u.nome NULLS LAST`),
        this.prisma.$queryRaw<(Metricas & { id: number | null; nome: string | null; setor: string | null })[]>(Prisma.sql`${base}
          SELECT s.id, s.nome, d.nome AS setor, ${METRICAS}
          FROM base b
          LEFT JOIN solicitantes s ON s.id_cliente = b.id_cliente AND s.id = b.id_solicitante
          LEFT JOIN departamentos d ON d.id_cliente = s.id_cliente AND d.id = s.id_departamento
          GROUP BY s.id, s.nome, d.nome
          ORDER BY total DESC, s.nome NULLS LAST
          LIMIT 200`),
        this.prisma.$queryRaw<(Metricas & { id: number | null; nome: string | null; sigla: string | null })[]>(Prisma.sql`${base}
          SELECT d.id, d.nome, d.codigo_sigla AS sigla, ${METRICAS}
          FROM base b
          LEFT JOIN solicitantes s ON s.id_cliente = b.id_cliente AND s.id = b.id_solicitante
          LEFT JOIN departamentos d ON d.id_cliente = s.id_cliente AND d.id = s.id_departamento
          GROUP BY d.id, d.nome, d.codigo_sigla
          ORDER BY total DESC, d.nome NULLS LAST`),
        this.prisma.$queryRaw<(Metricas & { id: number; nome: string; nome_pai: string | null })[]>(Prisma.sql`${base}
          SELECT cat.id, cat.nome, pai.nome AS nome_pai, ${METRICAS}
          FROM base b
          JOIN categorias_chamados cat ON cat.id_cliente = b.id_cliente AND cat.id = b.id_categoria
          LEFT JOIN categorias_chamados pai ON pai.id_cliente = cat.id_cliente AND pai.id = cat.id_categoria_pai
          GROUP BY cat.id, cat.nome, pai.nome
          ORDER BY total DESC, pai.nome NULLS FIRST, cat.nome`),
        this.prisma.$queryRaw<(Metricas & { id: number | null; nome: string | null })[]>(Prisma.sql`${base}
          SELECT g.id, g.nome, ${METRICAS}
          FROM base b
          LEFT JOIN grupos_suporte g ON g.id_cliente = b.id_cliente AND g.id = b.id_grupo_responsavel
          GROUP BY g.id, g.nome
          ORDER BY total DESC, g.nome NULLS LAST`),
        this.prisma.$queryRaw<{ chave: string; total: number }[]>(Prisma.sql`${base}
          SELECT b.status AS chave, COUNT(*)::int AS total FROM base b GROUP BY b.status`),
        this.prisma.$queryRaw<{ chave: string; total: number }[]>(Prisma.sql`${base}
          SELECT b.prioridade AS chave, COUNT(*)::int AS total FROM base b GROUP BY b.prioridade`),
        this.prisma.$queryRaw<{ periodo: string; abertos: number; resolvidos: number }[]>(Prisma.sql`${base}
          SELECT to_char(p, ${formato}) AS periodo,
            (SELECT COUNT(*) FROM base b
              WHERE date_trunc(${unidade}, b.data_abertura AT TIME ZONE ${FUSO}) = p)::int AS abertos,
            (SELECT COUNT(*) FROM base b
              WHERE b.data_resolucao IS NOT NULL AND date_trunc(${unidade}, b.data_resolucao AT TIME ZONE ${FUSO}) = p)::int AS resolvidos
          FROM generate_series(date_trunc(${unidade}, ${de}::date::timestamp), ${ate}::date::timestamp, ('1 ' || ${unidade})::interval) AS p
          ORDER BY p`),
        this.prisma.$queryRaw<
          {
            id: number;
            titulo: string;
            tipo: string;
            prioridade: string;
            status: string;
            data_abertura: Date;
            data_resolucao: Date | null;
            minutos: number | null;
            sla_vencido: boolean;
            reaberto: boolean;
            tecnico: string | null;
            solicitante: string | null;
            setor: string | null;
            categoria: string;
            categoria_pai: string | null;
            grupo: string | null;
          }[]
        >(Prisma.sql`${base}
          SELECT b.id, b.titulo, b.tipo, b.prioridade, b.status, b.data_abertura, b.data_resolucao,
            ROUND(b.minutos)::int AS minutos, b.sla_vencido, b.reaberto,
            u.nome AS tecnico, s.nome AS solicitante, d.nome AS setor,
            cat.nome AS categoria, pai.nome AS categoria_pai, g.nome AS grupo
          FROM base b
          LEFT JOIN usuarios u ON u.id_cliente = b.id_cliente AND u.id = b.id_tecnico_atribuido
          LEFT JOIN solicitantes s ON s.id_cliente = b.id_cliente AND s.id = b.id_solicitante
          LEFT JOIN departamentos d ON d.id_cliente = s.id_cliente AND d.id = s.id_departamento
          JOIN categorias_chamados cat ON cat.id_cliente = b.id_cliente AND cat.id = b.id_categoria
          LEFT JOIN categorias_chamados pai ON pai.id_cliente = cat.id_cliente AND pai.id = cat.id_categoria_pai
          LEFT JOIN grupos_suporte g ON g.id_cliente = b.id_cliente AND g.id = b.id_grupo_responsavel
          ORDER BY b.data_abertura DESC, b.id DESC
          LIMIT ${LIMITE_LISTA + 1}`),
      ]);

    const total = totais[0] ?? vazio();
    return {
      periodo: { de, ate, agrupamento: porMes ? 'MES' : 'DIA' },
      totais: metricas(total),
      por_status: contagem(porStatus),
      por_prioridade: contagem(porPrioridade),
      por_tecnico: porTecnico.map((r) => ({ id: r.id, nome: r.nome, ...metricas(r) })),
      por_solicitante: porSolicitante.map((r) => ({ id: r.id, nome: r.nome, setor: r.setor, ...metricas(r) })),
      por_setor: porSetor.map((r) => ({ id: r.id, nome: r.nome, sigla: r.sigla, ...metricas(r) })),
      por_categoria: porCategoria.map((r) => ({ id: r.id, nome: r.nome, nome_pai: r.nome_pai, ...metricas(r) })),
      por_grupo: porGrupo.map((r) => ({ id: r.id, nome: r.nome, ...metricas(r) })),
      volume: volume.map((v) => ({ periodo: v.periodo, abertos: v.abertos, resolvidos: v.resolvidos })),
      chamados: lista.slice(0, LIMITE_LISTA),
      lista_cortada: lista.length > LIMITE_LISTA,
    };
  }

  private filtro(user: AuthUser, consulta: ConsultaRelatorio, de: string, ate: string) {
    const partes = [
      whereChamados(
        user,
        {
          de,
          ate,
          status: consulta.status,
          prioridade: consulta.prioridade,
          tipo: consulta.tipo,
          id_grupo: consulta.id_grupo,
          id_tecnico: consulta.id_tecnico,
          id_solicitante: consulta.id_solicitante,
        },
        'chamados',
      ),
    ];
    const categoria = inteiro(consulta.id_categoria, 'id_categoria');
    if (categoria !== undefined) {
      partes.push(Prisma.sql`c.id_categoria IN (
        WITH RECURSIVE arvore AS (
          SELECT id FROM categorias_chamados WHERE id_cliente = ${user.id_cliente} AND id = ${categoria}
          UNION
          SELECT f.id FROM categorias_chamados f JOIN arvore a ON f.id_categoria_pai = a.id WHERE f.id_cliente = ${user.id_cliente}
        ) SELECT id FROM arvore)`);
    }
    const setor = inteiro(consulta.id_departamento, 'id_departamento');
    if (setor !== undefined) {
      partes.push(Prisma.sql`EXISTS (
        SELECT 1 FROM solicitantes s
        WHERE s.id_cliente = c.id_cliente AND s.id = c.id_solicitante
          AND s.id_departamento IN (
            WITH RECURSIVE arvore AS (
              SELECT id FROM departamentos WHERE id_cliente = ${user.id_cliente} AND id = ${setor}
              UNION
              SELECT f.id FROM departamentos f JOIN arvore a ON f.id_departamento_pai = a.id WHERE f.id_cliente = ${user.id_cliente}
            ) SELECT id FROM arvore))`);
    }
    return Prisma.join(partes, ' AND ');
  }
}

function inteiro(valor: string | undefined, nome: string) {
  if (valor === undefined || valor === '') return undefined;
  if (!/^\d+$/.test(valor)) throw new BadRequestException(`${nome} inválido`);
  return Number(valor);
}

function vazio(): Metricas {
  return { total: 0, resolvidos: 0, em_aberto: 0, tma_min: null, sla_pct: null, sla_vencidos: 0, reabertos: 0 };
}

function metricas(r: Metricas): Metricas {
  return {
    total: r.total,
    resolvidos: r.resolvidos,
    em_aberto: r.em_aberto,
    tma_min: r.tma_min === null ? null : Number(r.tma_min),
    sla_pct: r.sla_pct === null ? null : Number(r.sla_pct),
    sla_vencidos: r.sla_vencidos,
    reabertos: r.reabertos,
  };
}

function contagem(rows: { chave: string; total: number }[]) {
  return Object.fromEntries(rows.map((r) => [r.chave, r.total])) as Record<string, number>;
}
