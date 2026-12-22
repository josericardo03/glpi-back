import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  StreamableFile,
  UploadedFile,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { MulterError } from 'multer';
import { Catch, ExceptionFilter, ArgumentsHost } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Roles } from '../auth/roles.js';
import type { AuthUser } from '../auth/auth.types.js';
import { ChamadosService } from './chamados.service.js';
import { LIMITE_VIDEO, type ArquivoUpload } from '../storage/storage.service.js';
import {
  AnexoMetaDto,
  AtivoChamadoDto,
  ComentarioDto,
  AtribuirChamadoDto,
  CreateChamadoDto,
  PausaDto,
  RedmineDto,
  StatusChamadoDto,
  WorklogDto,
} from './dto/chamado.dto.js';

@Catch(MulterError)
class AnexoFilter implements ExceptionFilter {
  catch(exception: MulterError, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const grande = exception.code === 'LIMIT_FILE_SIZE';
    res.status(grande ? 413 : 400).json({
      message: grande ? 'Arquivo excede o limite (20 MB; vídeos, 200 MB)' : exception.message,
    });
  }
}

@Controller('chamados')
@UseFilters(AnexoFilter)
export class ChamadosController {
  constructor(private readonly chamados: ChamadosService) {}

  @Post()
  @Roles('CRIADOR')
  @HttpCode(HttpStatus.CREATED)
  abrir(@CurrentUser() user: AuthUser, @Body() dto: CreateChamadoDto) {
    return this.chamados.abrir(user, dto);
  }

  @Patch(':id')
  @Roles('TECNICO')
  atribuir(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AtribuirChamadoDto,
  ) {
    return this.chamados.atribuir(user, id, dto);
  }

  /** Qualquer técnico pode puxar o chamado para si, mesmo que já esteja com outra pessoa. */
  @Post(':id/assumir')
  @Roles('TECNICO')
  @HttpCode(HttpStatus.OK)
  assumir(@CurrentUser() user: AuthUser, @Param('id', ParseIntPipe) id: number) {
    return this.chamados.assumir(user, id);
  }

  @Patch(':id/redmine')
  @Roles('TECNICO')
  redmine(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RedmineDto,
  ) {
    return this.chamados.vincularRedmine(user, id, dto);
  }

  // CRIADOR: o serviço restringe a quem abriu o chamado e às ações concluir/reabrir (RESOLVIDO).
  @Patch(':id/status')
  @Roles('CRIADOR')
  status(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: StatusChamadoDto,
  ) {
    return this.chamados.mudarStatus(user, id, dto);
  }

  @Post(':id/comentarios')
  @Roles('CRIADOR')
  @HttpCode(HttpStatus.CREATED)
  comentarios(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ComentarioDto,
  ) {
    return this.chamados.comentar(user, id, dto);
  }

  @Post(':id/pausas')
  @Roles('TECNICO')
  @HttpCode(HttpStatus.CREATED)
  pausar(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PausaDto,
  ) {
    return this.chamados.pausar(user, id, dto);
  }

  @Patch(':id/pausas/retomar')
  @Roles('TECNICO')
  retomar(@CurrentUser() user: AuthUser, @Param('id', ParseIntPipe) id: number) {
    return this.chamados.retomar(user, id);
  }

  @Post(':id/worklogs')
  @Roles('TECNICO')
  @HttpCode(HttpStatus.CREATED)
  worklog(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: WorklogDto,
  ) {
    return this.chamados.worklog(user, id, dto);
  }

  @Post(':id/anexos')
  @Roles('CRIADOR')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    // O corte do multer é o do vídeo; o StorageService aplica os 20 MB aos demais tipos.
    FileInterceptor('arquivo', { limits: { fileSize: LIMITE_VIDEO } }),
  )
  anexar(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: ArquivoUpload,
    @Body() meta: AnexoMetaDto,
  ) {
    if (!file) throw new BadRequestException('Envie o campo arquivo');
    return this.chamados.anexar(user, id, file, meta.id_comentario);
  }

  @Get(':id/anexos/:anexoId')
  @Roles('CRIADOR')
  async baixar(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Param('anexoId', ParseIntPipe) anexoId: number,
  ) {
    const anexo = await this.chamados.baixar(user, id, anexoId);
    return new StreamableFile(Buffer.from(anexo.conteudo!), {
      type: anexo.tipo_mime,
      disposition: `attachment; filename="${anexo.nome_arquivo}"`,
    });
  }

  @Post(':id/ativos')
  @Roles('TECNICO')
  @HttpCode(HttpStatus.CREATED)
  ativos(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AtivoChamadoDto,
  ) {
    return this.chamados.vincularAtivo(user, id, dto);
  }
}
