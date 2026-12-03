import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CurrentUser } from '../current-user.decorator.js';
import { Public } from '../public.decorator.js';
import { Roles } from '../roles.js';
import type { AuthUser } from '../auth.types.js';
import { COOKIE_REFRESH } from '../auth.controller.js';
import { DecisaoAcessoDto, LoginAdDto, PedidoAcessoDto } from './acesso-ad.dto.js';
import { AcessoAdService } from './acesso-ad.service.js';

const contexto = (req: Request) => ({ ip: req.ip ?? null, agente: req.headers['user-agent'] ?? null });

@Controller()
export class AcessoAdController {
  constructor(private readonly acesso: AcessoAdService) {}

  /** A tela de login mostra a opção "conta da rede" só quando o AD está configurado. */
  @Public()
  @Get('auth/ad')
  situacao() {
    return this.acesso.situacao();
  }

  @Public()
  @Post('auth/ad/login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginAdDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const resultado = await this.acesso.login(dto, contexto(req));
    if (resultado.situacao !== 'ATIVO') return resultado;
    // Mesmo cookie do login por e-mail e senha (ver AuthController).
    const { refresh_token, ...resposta } = resultado;
    res.cookie(COOKIE_REFRESH, refresh_token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      path: '/api/auth',
      maxAge: 14 * 24 * 3600_000,
    });
    return resposta;
  }

  @Public()
  @Post('auth/ad/pedido')
  @HttpCode(HttpStatus.CREATED)
  pedir(@Body() dto: PedidoAcessoDto, @Req() req: Request) {
    return this.acesso.pedirAcesso(dto, contexto(req));
  }

  @Get('admin/acessos')
  @Roles('ADMIN')
  pedidos(@CurrentUser() user: AuthUser) {
    return this.acesso.listarPedidos(user);
  }

  @Post('admin/acessos/:id')
  @Roles('ADMIN')
  @HttpCode(HttpStatus.OK)
  decidir(@CurrentUser() user: AuthUser, @Param('id', ParseIntPipe) id: number, @Body() dto: DecisaoAcessoDto) {
    return this.acesso.decidir(user, id, dto);
  }
}
