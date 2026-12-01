import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Roles } from '../auth/roles.js';
import type { AuthUser } from '../auth/auth.types.js';
import { CreateSolicitanteDto, UpdateSolicitanteDto } from './dto/solicitante.dto.js';
import { type ConsultaSolicitantes, SolicitantesService } from './solicitantes.service.js';

@Controller('solicitantes')
export class SolicitantesController {
  constructor(private readonly solicitantes: SolicitantesService) {}

  @Get()
  @Roles('CRIADOR')
  async listar(
    @CurrentUser() user: AuthUser,
    @Query() consulta: ConsultaSolicitantes,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { rows, total } = await this.solicitantes.listar(user, consulta);
    res.setHeader('X-Total-Count', String(total));
    return rows;
  }

  @Post()
  @Roles('CRIADOR')
  @HttpCode(HttpStatus.CREATED)
  criar(@CurrentUser() user: AuthUser, @Body() dto: CreateSolicitanteDto) {
    return this.solicitantes.criar(user, dto);
  }

  @Patch(':id')
  @Roles('CRIADOR')
  atualizar(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateSolicitanteDto,
  ) {
    return this.solicitantes.atualizar(user, id, dto);
  }
}
