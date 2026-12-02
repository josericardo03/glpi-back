import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post } from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Roles } from '../auth/roles.js';
import type { AuthUser } from '../auth/auth.types.js';
import { CreateGrupoDto, MembroGrupoDto, UpdateGrupoDto } from './dto/grupo.dto.js';
import { GruposService } from './grupos.service.js';

@Controller()
export class GruposController {
  constructor(private readonly grupos: GruposService) {}

  @Get('grupos-suporte/membros')
  @Roles('GESTOR')
  membros(@CurrentUser() user: AuthUser) {
    return this.grupos.listarMembros(user);
  }

  /** Grupos ativos com seus técnicos, e todos os técnicos: opções de encaminhamento na abertura. */
  @Get('grupos-suporte/destinos')
  @Roles('CRIADOR')
  destinos(@CurrentUser() user: AuthUser) {
    return this.grupos.destinos(user);
  }

  @Post('grupos-suporte')
  @Roles('GESTOR')
  @HttpCode(HttpStatus.CREATED)
  criar(@CurrentUser() user: AuthUser, @Body() dto: CreateGrupoDto) {
    return this.grupos.criar(user, dto);
  }

  @Patch('grupos-suporte/:id')
  @Roles('GESTOR')
  atualizar(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateGrupoDto,
  ) {
    return this.grupos.atualizar(user, id, dto);
  }

  @Post('grupos-suporte/:id/membros')
  @Roles('GESTOR')
  @HttpCode(HttpStatus.CREATED)
  membro(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: MembroGrupoDto,
  ) {
    return this.grupos.adicionarMembro(user, id, dto);
  }
}
