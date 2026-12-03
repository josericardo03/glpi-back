import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { ChamadosModule } from '../chamados/chamados.module.js';
import { CatalogoController } from './catalogo.controller.js';
import { CatalogoService } from './catalogo.service.js';

@Module({
  imports: [AuditModule, ChamadosModule],
  controllers: [CatalogoController],
  providers: [CatalogoService],
})
export class CatalogoModule {}
