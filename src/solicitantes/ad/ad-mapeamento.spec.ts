import { acharDepartamento, deveIgnorar, lerEntrada, normalizar } from './ad-mapeamento.js';

const GUID = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
const entrada = (extra: Record<string, unknown> = {}) => ({
  dn: 'CN=Maria Souza,OU=CTI,OU=1 - USUARIOS,OU=SEMA-MT,DC=sema,DC=mt,DC=gov,DC=br',
  objectGUID: GUID,
  sAMAccountName: 'MariaSouza',
  displayName: 'Maria Souza',
  mail: 'MariaSouza@sema.mt.gov.br',
  department: 'Nucleo/CTI-Coordenadoria de Tecnologia da Informação',
  userAccountControl: '512',
  ...extra,
});

describe('conversão de usuário do AD', () => {
  it('lê os campos e usa o objectGUID como identificador', () => {
    expect(lerEntrada(entrada())).toMatchObject({
      guid: '0123456789abcdef0123456789abcdef',
      login: 'mariasouza',
      nome: 'Maria Souza',
      email: 'mariasouza@sema.mt.gov.br',
      ativa: true,
    });
  });

  it('conta desativada (bit 2 do userAccountControl)', () => {
    expect(lerEntrada(entrada({ userAccountControl: '514' }))?.ativa).toBe(false);
  });

  it('descarta e-mail que não é e-mail e aceita campos vazios', () => {
    const p = lerEntrada(entrada({ mail: 'Jadiael Admin', department: undefined }));
    expect(p?.email).toBeNull();
    expect(p?.setor).toBeNull();
  });

  it('sem departamento, o setor vem da descrição', () => {
    expect(lerEntrada(entrada({ department: [], description: 'GATI / CITI' }))?.setor).toBe('GATI / CITI');
    expect(lerEntrada(entrada({ description: 'Outra coisa' }))?.setor).toBe('Nucleo/CTI-Coordenadoria de Tecnologia da Informação');
  });

  it('sem GUID, login ou nome a entrada é ignorada', () => {
    expect(lerEntrada(entrada({ objectGUID: undefined }))).toBeNull();
    expect(lerEntrada(entrada({ sAMAccountName: '' }))).toBeNull();
    expect(lerEntrada(entrada({ displayName: undefined, cn: undefined }))).toBeNull();
  });

  it('ignora contas administrativas e de serviço', () => {
    const regras = { login: /admin$/i, caminhos: ['OU=Conta de Servicos'] };
    expect(deveIgnorar(lerEntrada(entrada({ sAMAccountName: 'matheusnadmin' }))!, regras)).toBe(true);
    expect(deveIgnorar(lerEntrada(entrada({ dn: 'CN=USER_OTRS,OU=Conta de Servicos,DC=sema' }))!, regras)).toBe(true);
    expect(deveIgnorar(lerEntrada(entrada())!, regras)).toBe(false);
  });
});

describe('setor do AD para departamento', () => {
  const deptos = [
    { id: 1, nome: 'Coordenadoria de Tecnologia da Informação', codigo_sigla: 'CTI' },
    { id: 2, nome: 'Gabinete', codigo_sigla: 'GAB' },
  ];

  it('acha pelo nome inteiro, sem acento nem maiúsculas', () => {
    expect(acharDepartamento('COORDENADORIA DE TECNOLOGIA DA INFORMACAO', deptos)).toBe(1);
  });

  it('acha por uma parte do texto ou pela sigla', () => {
    expect(acharDepartamento('Nucleo/CTI-Coordenadoria de Tecnologia da Informação', deptos)).toBe(1);
    expect(acharDepartamento('gab', deptos)).toBe(2);
  });

  it('escolhe o nível mais específico, o último do texto', () => {
    const niveis = [
      { id: 3, nome: 'GATI', codigo_sigla: 'GATI' },
      { id: 4, nome: 'Coordenadoria de Infraestrutura', codigo_sigla: 'CITI' },
    ];
    expect(acharDepartamento('GATI / CITI', niveis)).toBe(4);
    expect(acharDepartamento('GATI / Outra', niveis)).toBe(3);
  });

  it('sem correspondência devolve null', () => {
    expect(acharDepartamento('Superintendência de Fiscalização', deptos)).toBeNull();
    expect(acharDepartamento(null, deptos)).toBeNull();
  });

  it('normaliza acentos e espaços', () => {
    expect(normalizar('  Núcleo   de  Gestão ')).toBe('NUCLEO DE GESTAO');
  });
});
