import { Transform, Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

export const TIPOS_CHAMADO = ['INCIDENTE', 'REQUISICAO'] as const;
export const ORIGENS = ['PORTAL', 'TELEFONE', 'EMAIL', 'CHAT', 'API'] as const;
export const PRIORIDADES = ['CRITICA', 'ALTA', 'MEDIA', 'BAIXA'] as const;
export const STATUS_CHAMADO = [
  'NOVO',
  'EM_ATENDIMENTO',
  'PENDENTE',
  'RESOLVIDO',
  'CONCLUIDO',
] as const;
export const MOTIVOS_PAUSA = [
  'AGUARDANDO_SOLICITANTE',
  'AGUARDANDO_TERCEIRO',
  'FORNECEDOR_EXTERNO',
  'MANUTENCAO_PROGRAMADA',
] as const;
export const VISIBILIDADES = ['PUBLICO', 'INTERNO'] as const;
export const TIPOS_MUDANCA = ['PADRAO', 'NORMAL', 'EMERGENCIAL'] as const;

export class CreateChamadoDto {
  /** Pessoa atendida (tabela `solicitantes`). */
  @Type(() => Number)
  @IsInt({ message: 'Informe o solicitante do chamado' })
  id_solicitante: number;

  @IsString()
  @MinLength(3)
  @MaxLength(255)
  titulo: string;

  @IsString()
  @MinLength(3)
  @MaxLength(10000)
  descricao: string;

  @Type(() => Number)
  @IsInt()
  id_categoria: number;

  @IsIn(TIPOS_CHAMADO)
  tipo: (typeof TIPOS_CHAMADO)[number];

  @IsOptional()
  @IsIn(ORIGENS)
  origem?: (typeof ORIGENS)[number];

  @IsIn(PRIORIDADES)
  prioridade: (typeof PRIORIDADES)[number];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  id_ativo_afetado?: number;

  /** Encaminhamento já na abertura (opcional). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  id_grupo_responsavel?: number;

  /** Técnico escolhido na abertura (opcional). Com grupo, precisa ser integrante dele. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  id_tecnico_atribuido?: number;

  /** Número ou link do chamado no Redmine (opcional). */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  redmine?: string;
}

export class AtribuirChamadoDto {
  @Transform(({ value }) => {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    return Number(value);
  })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsInt()
  id_tecnico_atribuido?: number | null;

  @Transform(({ value }) => {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    return Number(value);
  })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsInt()
  id_grupo_responsavel?: number | null;
}

export class StatusChamadoDto {
  @IsIn(STATUS_CHAMADO)
  status_novo: (typeof STATUS_CHAMADO)[number];

  @IsOptional()
  @IsString()
  @MinLength(3)
  resolucao?: string;

  @IsOptional()
  @IsDateString()
  data_resolucao?: string;

  @IsOptional()
  @IsDateString()
  data_fechamento?: string;

  @IsOptional()
  @IsIn(MOTIVOS_PAUSA)
  motivo_pausa?: (typeof MOTIVOS_PAUSA)[number];

  /** Obrigatório ao reabrir um chamado resolvido: o que continua com problema. Vira comentário público. */
  @IsOptional()
  @IsString()
  @MinLength(5, { message: 'Descreva o problema que continua (mínimo de 5 caracteres)' })
  @MaxLength(2000)
  motivo_reabertura?: string;
}

export class ComentarioDto {
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  mensagem: string;

  @IsOptional()
  @IsIn(VISIBILIDADES)
  tipo_visibilidade?: (typeof VISIBILIDADES)[number];
}

export class PausaDto {
  @IsIn(MOTIVOS_PAUSA)
  motivo_pausa: (typeof MOTIVOS_PAUSA)[number];
}

export class WorklogDto {
  @IsString()
  @MinLength(3)
  descricao_atividade: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  tempo_trabalhado_min: number;

  @IsDateString()
  data_execucao: string;
}

export class RedmineDto {
  /** Número ou link do chamado no Redmine. `null` ou vazio desfaz o vínculo. */
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(500)
  referencia: string | null;
}

export class AtivoChamadoDto {
  @Type(() => Number)
  @IsInt()
  id_ativo: number;
}

export class AnexoMetaDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  id_comentario?: number;
}
