/** Regras puras de conversão de um usuário do AD em solicitante. Sem acesso a rede nem a banco. */

export type PessoaAd = {
  /** objectGUID em hexadecimal: não muda quando o login ou o nome mudam. */
  guid: string;
  login: string;
  nome: string;
  email: string | null;
  setor: string | null;
  ativa: boolean;
  dn: string;
};

export type RegrasIgnorar = {
  /** Logins que não são de pessoas, ex.: terminados em "admin". */
  login: RegExp | null;
  /** Trechos do caminho (DN) a ignorar, ex.: "OU=Conta de Servicos". */
  caminhos: string[];
};

export type DepartamentoRef = { id: number; nome: string; codigo_sigla: string };

/** Bit ACCOUNTDISABLE do userAccountControl. */
const CONTA_DESATIVADA = 2;

const texto = (valor: unknown): string | null => {
  const v = Array.isArray(valor) ? valor[0] : valor;
  if (v === undefined || v === null) return null;
  const s = (Buffer.isBuffer(v) ? v.toString('utf8') : String(v)).trim();
  return s || null;
};

const limitar = (valor: string | null, max: number) => (valor && valor.length > max ? valor.slice(0, max) : valor);

/** Converte uma entrada do AD. Devolve `null` quando faltam login, nome ou identificador. */
export function lerEntrada(original: Record<string, unknown>): PessoaAd | null {
  // Servidores LDAP podem devolver os nomes dos atributos com outra caixa: lê sem diferenciar.
  const campos = new Map<string, unknown>();
  for (const [k, v] of Object.entries(original)) {
    const chave = k.toLowerCase();
    const vazio = Array.isArray(v) && v.length === 0;
    if (!vazio || !campos.has(chave)) campos.set(chave, v);
  }
  const entrada = {
    dn: original.dn,
    objectGUID: campos.get('objectguid'),
    sAMAccountName: campos.get('samaccountname'),
    displayName: campos.get('displayname'),
    cn: campos.get('cn'),
    mail: campos.get('mail'),
    department: campos.get('department'),
    description: campos.get('description'),
    userAccountControl: campos.get('useraccountcontrol'),
  };
  const bruto = Array.isArray(entrada.objectGUID) ? entrada.objectGUID[0] : entrada.objectGUID;
  const guid = Buffer.isBuffer(bruto) && bruto.length ? bruto.toString('hex') : null;
  const login = texto(entrada.sAMAccountName);
  const nome = texto(entrada.displayName) ?? texto(entrada.cn);
  if (!guid || !login || !nome) return null;
  const email = texto(entrada.mail);
  const uac = Number(texto(entrada.userAccountControl) ?? 0);
  return {
    guid,
    login: limitar(login.toLowerCase(), 100)!,
    nome: limitar(nome, 150)!,
    // Há contas com texto que não é e-mail neste campo.
    email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? limitar(email.toLowerCase(), 150) : null,
    // Na SEMA muitas contas têm o departamento vazio e o setor na descrição, ex.: "GATI / CITI".
    setor: limitar(texto(entrada.department) ?? texto(entrada.description), 255),
    ativa: (uac & CONTA_DESATIVADA) === 0,
    dn: String(entrada.dn ?? ''),
  };
}

export function deveIgnorar(pessoa: PessoaAd, regras: RegrasIgnorar) {
  if (regras.login?.test(pessoa.login)) return true;
  const dn = pessoa.dn.toLowerCase();
  return regras.caminhos.some((c) => c && dn.includes(c.toLowerCase()));
}

/** Sem acento, maiúsculas e espaços repetidos: "Núcleo / CTI" e "NUCLEO/CTI" ficam iguais. */
export const normalizar = (valor: string) =>
  valor
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Procura o departamento do setor informado no AD: o texto inteiro ou cada parte dele ("Nucleo/CTI-Coordenadoria
 * de Tecnologia" tenta também "CTI" e "Coordenadoria de Tecnologia"), comparando com o nome e com a sigla.
 * As partes são tentadas da última para a primeira: o AD escreve do nível maior para o menor ("GATI / CITI").
 */
export function acharDepartamento(setor: string | null, departamentos: DepartamentoRef[]) {
  if (!setor) return null;
  const candidatos = [setor, ...setor.split(/[/\-–|]/).reverse()].map(normalizar).filter((c) => c.length >= 2);
  for (const candidato of candidatos) {
    const achado = departamentos.find((d) => normalizar(d.nome) === candidato || normalizar(d.codigo_sigla) === candidato);
    if (achado) return achado.id;
  }
  return null;
}
