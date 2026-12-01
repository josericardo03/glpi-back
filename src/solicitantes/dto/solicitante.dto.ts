import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsInt, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

export const TIPOS_SOLICITANTE = ['EXTERNO', 'INTERNO', 'INTERNO_SEM_CADASTRO'] as const;
export type TipoSolicitante = (typeof TIPOS_SOLICITANTE)[number];
const STATUS = ['ATIVO', 'INATIVO'] as const;

/** Campo vazio no formulário significa "sem valor". */
const vazioParaNulo = ({ value }: { value: unknown }) => (typeof value === 'string' && !value.trim() ? null : value);
const numeroOuNulo = ({ value }: { value: unknown }) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  return Number(value);
};
const informado = (_: unknown, value: unknown) => value !== undefined && value !== null;

/** Quais campos são obrigatórios depende do tipo; a regra fica no serviço. */
export class CreateSolicitanteDto {
  @IsIn(TIPOS_SOLICITANTE)
  tipo: TipoSolicitante;

  @IsString()
  @MinLength(3, { message: 'Informe o nome completo' })
  @MaxLength(150)
  nome: string;

  @Transform(vazioParaNulo)
  @ValidateIf(informado)
  @IsString()
  @MaxLength(20)
  cpf?: string | null;

  @Transform(vazioParaNulo)
  @ValidateIf(informado)
  @IsEmail({}, { message: 'Informe um e-mail válido' })
  @MaxLength(150)
  email?: string | null;

  @Transform(numeroOuNulo)
  @ValidateIf(informado)
  @IsInt()
  id_departamento?: number | null;
}

export class UpdateSolicitanteDto {
  @IsOptional()
  @IsIn(TIPOS_SOLICITANTE)
  tipo?: TipoSolicitante;

  @IsOptional()
  @IsString()
  @MinLength(3, { message: 'Informe o nome completo' })
  @MaxLength(150)
  nome?: string;

  @Transform(vazioParaNulo)
  @ValidateIf(informado)
  @IsString()
  @MaxLength(20)
  cpf?: string | null;

  @Transform(vazioParaNulo)
  @ValidateIf(informado)
  @IsEmail({}, { message: 'Informe um e-mail válido' })
  @MaxLength(150)
  email?: string | null;

  @Transform(numeroOuNulo)
  @ValidateIf(informado)
  @IsInt()
  id_departamento?: number | null;

  @IsOptional()
  @IsIn(STATUS)
  status?: (typeof STATUS)[number];
}
