import { Transform, Type } from 'class-transformer';
import { IsEmail, IsIn, IsInt, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

export class LoginAdDto {
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  login: string;

  @IsString()
  @MinLength(1, { message: 'Informe a senha' })
  @MaxLength(256)
  senha: string;
}

const vazioParaUndefined = ({ value }: { value: unknown }) => (typeof value === 'string' && !value.trim() ? undefined : value);

export class PedidoAcessoDto {
  /** Recebido no login pela rede; prova que a pessoa acabou de entrar com a senha do AD. */
  @IsString()
  @MaxLength(4000)
  token_cadastro: string;

  @IsEmail({}, { message: 'Informe um e-mail válido' })
  @MaxLength(150)
  email: string;

  @IsString()
  @MinLength(2, { message: 'Informe o cargo' })
  @MaxLength(100)
  cargo: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  id_departamento?: number;

  @Transform(vazioParaUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  motivo?: string;
}

const PERFIS = ['CRIADOR', 'TECNICO', 'GESTOR', 'ADMIN'] as const;

export class DecisaoAcessoDto {
  @IsIn(['APROVAR', 'RECUSAR'])
  decisao: 'APROVAR' | 'RECUSAR';

  @ValidateIf((o: DecisaoAcessoDto) => o.decisao === 'APROVAR')
  @IsIn(PERFIS, { message: 'Escolha o perfil de acesso' })
  perfil?: (typeof PERFIS)[number];

  /** Opcional: a pessoa informa o cargo no pedido; quem autoriza pode corrigir. */
  @Transform(vazioParaUndefined)
  @IsOptional()
  @IsString()
  @MinLength(2, { message: 'Informe o cargo' })
  @MaxLength(100)
  cargo?: string;

  @ValidateIf((o: DecisaoAcessoDto) => o.decisao === 'RECUSAR')
  @IsString()
  @MinLength(3, { message: 'Informe o motivo da recusa' })
  @MaxLength(500)
  motivo?: string;
}
