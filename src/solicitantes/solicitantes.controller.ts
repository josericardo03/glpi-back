import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Roles } from '../auth/roles.js';
import type { AuthUser } from '../auth/auth.types.js';
import { CreateSolicitanteDto, SincronizarAdDto, UpdateSolicitanteDto } from './dto/solicitante.dto.js';
import { AdSyncService } from './ad/ad-sync.service.js';
import { type ConsultaSolicitantes, SolicitantesService } from './solicitantes.service.js';

@Controller('solicitantes')
export class SolicitantesController {
  constructor(
    private readonly solicitantes: SolicitantesService,
    private readonly ad: AdSyncService,
  ) {}

  /** Situação da integração com o AD e o resultado da última sincronização. */
  @Get('ad')
  @Roles('ADMIN')
  situacaoAd(@CurrentUser() user: AuthUser) {
    return this.ad.situacao(user.id_cliente);
  }

  /** `forcar` passa pela proteção que impede inativar mais de 30% dos internos de uma vez. */
  @Post('ad/sincronizar')
  @Roles('ADMIN')
  @HttpCode(HttpStatus.OK)
  sincronizarAd(@CurrentUser() user: AuthUser, @Body() dto: SincronizarAdDto) {
    return this.ad.sincronizar(user.id_cliente, 'MANUAL', user.id, dto.forcar === true);
  }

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
