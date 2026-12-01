import { BadRequestException } from '@nestjs/common';

export type VinculoRedmine = { redmine_numero: number | null; redmine_url: string | null };

const MAIOR_NUMERO = 2_147_483_647;
const INVALIDO = 'Informe o número do chamado no Redmine ou o link dele (…/issues/1234)';

/**
 * Aceita "1234", "#1234" ou o link do chamado. Só links http(s) são guardados: o endereço vira um link
 * clicável na tela, e esquemas como `javascript:` não podem passar.
 */
export function lerReferenciaRedmine(referencia: string | null | undefined): VinculoRedmine {
  const texto = referencia?.trim();
  if (!texto) return { redmine_numero: null, redmine_url: null };

  const somenteNumero = /^#?(\d+)$/.exec(texto);
  if (somenteNumero) return { redmine_numero: numero(somenteNumero[1]), redmine_url: null };

  let url: URL;
  try {
    url = new URL(texto);
  } catch {
    throw new BadRequestException(INVALIDO);
  }
  const issue = /\/issues\/(\d+)\/?$/.exec(url.pathname);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !issue) {
    throw new BadRequestException(INVALIDO);
  }
  // Sem os parâmetros e a âncora: eles costumam levar a um comentário ou carregar chaves de acesso.
  return { redmine_numero: numero(issue[1]), redmine_url: `${url.origin}${url.pathname.replace(/\/$/, '')}` };
}

function numero(texto: string) {
  const n = Number(texto);
  if (n < 1 || n > MAIOR_NUMERO) throw new BadRequestException(INVALIDO);
  return n;
}

/** Link para abrir no Redmine: o informado no vínculo ou, só com o número, o montado a partir de REDMINE_URL. */
export function linkRedmine(chamado: VinculoRedmine, base: string | undefined) {
  if (chamado.redmine_url) return chamado.redmine_url;
  const raiz = base?.trim().replace(/\/+$/, '');
  if (!chamado.redmine_numero || !raiz || !/^https?:\/\//i.test(raiz)) return null;
  return `${raiz}/issues/${chamado.redmine_numero}`;
}
