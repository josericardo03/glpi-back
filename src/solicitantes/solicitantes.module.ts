import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { SolicitantesController } from './solicitantes.controller.js';
import { SolicitantesService } from './solicitantes.service.js';

@Module({
  imports: [AuditModule],
  controllers: [SolicitantesController],
  providers: [SolicitantesService],
})
export class SolicitantesModule {}
