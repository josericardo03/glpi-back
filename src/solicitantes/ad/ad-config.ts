import { ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { RegrasIgnorar } from './ad-mapeamento.js';

/** Configuração do AD compartilhada pela sincronização e pelo login com a conta da rede. */

export const ATRIBUTOS_AD = ['objectGUID', 'sAMAccountName', 'displayName', 'cn', 'mail', 'department', 'description', 'userAccountControl'];
/** O nome do atributo binário pode vir com outra caixa conforme o servidor. */
export const ATRIBUTOS_BINARIOS_AD = ['objectGUID', 'objectguid', 'objectGuid'];
export const FILTRO_PESSOAS = '(&(objectClass=user)(objectCategory=person))';

const texto = (config: ConfigService, chave: string) => config.get<string>(chave)?.trim() ?? '';

/** Endereço e base: o mínimo para o login pela rede (que usa a senha da própria pessoa). */
export const adAlcancavel = (config: ConfigService) => !!texto(config, 'LDAP_URL') && !!texto(config, 'LDAP_BASE_DN');

/** O login pela rede pode ser desligado com LDAP_LOGIN=false, mesmo com o AD configurado. */
export const loginAdHabilitado = (config: ConfigService) => adAlcancavel(config) && texto(config, 'LDAP_LOGIN').toLowerCase() !== 'false';

/** A sincronização precisa também da conta de serviço. */
export const sincronizacaoConfigurada = (config: ConfigService) =>
  adAlcancavel(config) && !!texto(config, 'LDAP_USUARIO') && !!texto(config, 'LDAP_SENHA');

/** Domínio do login (`pessoa@dominio`): LDAP_DOMINIO ou as partes DC= da base (DC=sema,DC=mt,... → sema.mt...). */
export function dominioAd(config: ConfigService) {
  const informado = texto(config, 'LDAP_DOMINIO');
  if (informado) return informado.toLowerCase();
  return texto(config, 'LDAP_BASE_DN')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => /^dc=/i.test(p))
    .map((p) => p.slice(3))
    .join('.')
    .toLowerCase();
}

/**
 * Nome usado para conferir a senha da pessoa no AD. Padrão `{login}@{dominio}` (ex.: maria@sema.mt.gov.br);
 * LDAP_FORMATO_LOGIN permite outro, como `SEMA\{login}`.
 */
export function nomeDeBind(config: ConfigService, login: string) {
  const formato = texto(config, 'LDAP_FORMATO_LOGIN') || '{login}@{dominio}';
  return formato.replaceAll('{login}', login).replaceAll('{dominio}', dominioAd(config));
}

export function regrasIgnorarAd(config: ConfigService, avisar?: (msg: string) => void): RegrasIgnorar {
  const login = config.get<string>('LDAP_IGNORAR_LOGIN') ?? 'admin$';
  let regex: RegExp | null = null;
  try {
    regex = login ? new RegExp(login, 'i') : null;
  } catch {
    avisar?.('LDAP_IGNORAR_LOGIN não é uma expressão regular válida; nenhum login será ignorado.');
  }
  const caminhos = (config.get<string>('LDAP_IGNORAR_CAMINHOS') ?? 'OU=Conta de Servicos')
    .split(';')
    .map((c) => c.trim())
    .filter(Boolean);
  return { login: regex, caminhos };
}

/** Organização que recebe as pessoas do AD: LDAP_ID_CLIENTE ou a primeira cadastrada. */
export async function idClienteAd(prisma: PrismaService, config: ConfigService) {
  const configurado = Number(config.get<string>('LDAP_ID_CLIENTE'));
  const cliente = await prisma.clientes.findFirst({
    where: Number.isInteger(configurado) && configurado > 0 ? { id: configurado } : { status: 'ATIVO' },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  if (!cliente) throw new ServiceUnavailableException('Organização para os usuários do AD não encontrada (LDAP_ID_CLIENTE)');
  return cliente.id;
}
