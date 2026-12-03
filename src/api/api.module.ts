import { Module } from '@nestjs/common';
import { ApiController } from './api.controller.js';
import { ListagemService } from './listagem.service.js';
import { PainelService } from './painel.service.js';
import { RelatorioService } from './relatorio.service.js';

@Module({
  controllers: [ApiController],
  providers: [ListagemService, PainelService, RelatorioService],
})
export class ApiModule {}
