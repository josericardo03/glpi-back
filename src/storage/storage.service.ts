import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { dirname, resolve, sep } from 'node:path';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';

export type ArquivoUpload = {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
};

const LIMITE = 20 * 1024 * 1024;
/** Vídeos são aceitos até este tamanho, e só com o armazenamento S3 ligado. */
export const LIMITE_VIDEO = 200 * 1024 * 1024;

/**
 * Onde o conteúdo dos anexos fica: `postgres` (coluna BYTEA, o padrão), `disco` (arquivos em `ANEXOS_DIR`,
 * pensado para um volume) ou `s3` (bucket de objetos, ver S3_*). Cada anexo guarda no `caminho_storage` o prefixo
 * do seu driver, então os modos convivem: trocar a variável só afeta os anexos novos.
 */
const prefixoDoModo = () => {
  const modo = process.env.ANEXOS_STORAGE;
  return modo === 'disco' || modo === 's3' ? modo : 'postgres';
};

export const s3Ligado = () => prefixoDoModo() === 's3';

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private s3?: S3Client;

  /** Cliente do bucket, criado na primeira vez. Os testes trocam por um falso. */
  protected clienteS3() {
    if (this.s3) return this.s3;
    const { S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION } = process.env;
    if (!S3_ENDPOINT || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY || !process.env.S3_BUCKET) {
      throw new ServiceUnavailableException('Armazenamento S3 não configurado (S3_ENDPOINT, S3_BUCKET e as chaves)');
    }
    this.s3 = new S3Client({
      endpoint: S3_ENDPOINT,
      region: S3_REGION || 'us-east-1',
      // Servidores S3 próprios (Nutanix Objects, MinIO) costumam usar o bucket no caminho: https://host/bucket/arquivo.
      forcePathStyle: process.env.S3_PATH_STYLE !== 'false',
      credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY },
    });
    return this.s3;
  }

  private chaveS3(caminho: string) {
    const chave = caminho.slice('s3://'.length);
    if (!chave || chave.includes('..')) throw new BadRequestException('Caminho de anexo inválido');
    return chave;
  }

  private absoluto(caminho: string) {
    const base = resolve(process.env.ANEXOS_DIR ?? './storage');
    const alvo = resolve(base, caminho.slice('disco://'.length));
    // Os nomes já vêm saneados, mas a barreira final fica aqui: nunca sair de ANEXOS_DIR.
    if (!alvo.startsWith(base + sep)) throw new BadRequestException('Caminho de anexo inválido');
    return alvo;
  }

  /** Grava o conteúdo no driver do caminho. Devolve o que vai para a coluna `conteudo` (nada, no modo disco). */
  async persistir(caminho: string, conteudo: Buffer, tipoMime?: string): Promise<Uint8Array<ArrayBuffer> | null> {
    if (caminho.startsWith('s3://')) {
      await this.clienteS3().send(
        new PutObjectCommand({ Bucket: process.env.S3_BUCKET, Key: this.chaveS3(caminho), Body: conteudo, ContentType: tipoMime }),
      );
      return null;
    }
    if (!caminho.startsWith('disco://')) return new Uint8Array(conteudo);
    const arquivo = this.absoluto(caminho);
    await mkdir(dirname(arquivo), { recursive: true });
    await writeFile(arquivo, conteudo, { flag: 'wx' });
    return null;
  }

  /** Lê o conteúdo de um anexo, de onde ele estiver. */
  async carregar(anexo: { caminho_storage: string; conteudo: Uint8Array | null }): Promise<Buffer> {
    if (anexo.caminho_storage.startsWith('s3://')) {
      try {
        const r = await this.clienteS3().send(
          new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: this.chaveS3(anexo.caminho_storage) }),
        );
        return Buffer.from(await r.Body!.transformToByteArray());
      } catch (erro) {
        this.logger.warn(`Arquivo ${anexo.caminho_storage} não lido do S3: ${erro instanceof Error ? erro.message : String(erro)}`);
        throw new NotFoundException('Arquivo não encontrado no armazenamento');
      }
    }
    if (anexo.caminho_storage.startsWith('disco://')) {
      try {
        return await readFile(this.absoluto(anexo.caminho_storage));
      } catch {
        throw new NotFoundException('Arquivo não encontrado no armazenamento');
      }
    }
    if (!anexo.conteudo) throw new NotFoundException('Anexo não encontrado');
    return Buffer.from(anexo.conteudo);
  }

  /** Apaga o arquivo do disco (se o anexo for de disco). Falha não interrompe: sobra um arquivo órfão. */
  async descartar(caminho: string) {
    if (caminho.startsWith('s3://')) {
      try {
        await this.clienteS3().send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: this.chaveS3(caminho) }));
      } catch (erro) {
        this.logger.warn(`Arquivo ${caminho} não removido do S3: ${erro instanceof Error ? erro.message : String(erro)}`);
      }
      return;
    }
    if (!caminho.startsWith('disco://')) return;
    try {
      await unlink(this.absoluto(caminho));
    } catch (erro) {
      this.logger.warn(`Arquivo ${caminho} não removido: ${erro instanceof Error ? erro.message : String(erro)}`);
    }
  }

  validar(idCliente: number, idChamado: number, file: ArquivoUpload) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Arquivo vazio');
    }
    const nome = (file.originalname || 'arquivo')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 120);
    // O tipo vem da extensão e o conteúdo é conferido: o mimetype enviado pelo cliente não é confiável.
    const video = TIPOS_VIDEO[extensao(nome)];
    const tipo = video ?? TIPOS_ANEXO_CHAMADO[extensao(nome)];
    if (video && !s3Ligado()) {
      throw new BadRequestException('O envio de vídeos não está habilitado neste servidor');
    }
    if (file.size > (video ? LIMITE_VIDEO : LIMITE)) {
      throw new PayloadTooLargeException(`Arquivo excede ${video ? 200 : 20} MB`);
    }
    if (!tipo || !tipo.confere(file.buffer)) {
      throw new BadRequestException('Tipo de arquivo não permitido ou conteúdo incompatível com a extensão');
    }
    return {
      video: !!video,
      nome_arquivo: nome,
      caminho_storage: `${prefixoDoModo()}://${idCliente}/${idChamado}/${Date.now()}-${nome}`,
      tipo_mime: tipo.mime,
      tamanho_bytes: file.size,
      conteudo: file.buffer,
    };
  }

  validarImagem(idCliente: number, idArtigo: number, file: ArquivoUpload) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Arquivo vazio');
    }
    if (file.size > LIMITE) {
      throw new PayloadTooLargeException('Arquivo excede 20 MB');
    }
    const tipo = file.mimetype === 'image/jpg' ? 'image/jpeg' : file.mimetype;
    if (!TIPOS_ANEXO.has(tipo) || !assinaturaAnexo(tipo, file.buffer)) {
      throw new BadRequestException('Envie uma imagem PNG, JPEG, GIF ou WebP, ou um PDF');
    }
    const nome = (file.originalname || 'imagem')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 120);
    return {
      nome_arquivo: nome,
      caminho_storage: `${prefixoDoModo()}://${idCliente}/artigos-kb/${idArtigo}/${Date.now()}-${nome}`,
      tipo_mime: tipo,
      tamanho_bytes: file.size,
      conteudo: file.buffer,
    };
  }
}

const TIPOS_ANEXO = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf']);

function assinaturaAnexo(tipo: string, buffer: Buffer) {
  if (tipo === 'image/png') return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (tipo === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (tipo === 'image/gif') return buffer.subarray(0, 3).toString('ascii') === 'GIF';
  if (tipo === 'application/pdf') return buffer.subarray(0, 4).toString('ascii') === '%PDF';
  return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
}

const extensao = (nome: string) => {
  const i = nome.lastIndexOf('.');
  return i < 0 ? '' : nome.slice(i).toLowerCase();
};

const ehPng = (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const ehJpeg = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const ehPdf = (b: Buffer) => b.subarray(0, 4).toString('ascii') === '%PDF';
const ehZip = (b: Buffer) => b[0] === 0x50 && b[1] === 0x4b;
/** Texto puro não contém bytes nulos (binário renomeado para .txt/.log é recusado). */
const ehTexto = (b: Buffer) => !b.subarray(0, 8192).includes(0);

const ehMp4 = (b: Buffer) => b.subarray(4, 8).toString('ascii') === 'ftyp';
const ehWebm = (b: Buffer) => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;

/** Vídeos: aceitos só na abertura do chamado (ver ChamadosService.anexar) e só com o S3 ligado. */
export const TIPOS_VIDEO: Record<string, { mime: string; confere: (buffer: Buffer) => boolean }> = {
  '.mp4': { mime: 'video/mp4', confere: ehMp4 },
  '.mov': { mime: 'video/quicktime', confere: ehMp4 },
  '.webm': { mime: 'video/webm', confere: ehWebm },
};

/** Extensões aceitas nos anexos de chamado (as mesmas do formulário do front). */
export const TIPOS_ANEXO_CHAMADO: Record<string, { mime: string; confere: (buffer: Buffer) => boolean }> = {
  '.pdf': { mime: 'application/pdf', confere: ehPdf },
  '.png': { mime: 'image/png', confere: ehPng },
  '.jpg': { mime: 'image/jpeg', confere: ehJpeg },
  '.jpeg': { mime: 'image/jpeg', confere: ehJpeg },
  '.zip': { mime: 'application/zip', confere: ehZip },
  '.txt': { mime: 'text/plain', confere: ehTexto },
  '.log': { mime: 'text/plain', confere: ehTexto },
};
