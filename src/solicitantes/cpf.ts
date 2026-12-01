/** Apenas os dígitos: o CPF é guardado sem pontos nem traço. */
export const digitosCpf = (valor: string) => valor.replace(/\D/g, '');

/** Confere os dois dígitos verificadores. Sequências repetidas (111.111.111-11) passam na conta, mas não valem. */
export function cpfValido(valor: string) {
  const cpf = digitosCpf(valor);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const digito = (tamanho: number) => {
    let soma = 0;
    for (let i = 0; i < tamanho; i += 1) soma += Number(cpf[i]) * (tamanho + 1 - i);
    const resto = (soma * 10) % 11;
    return resto === 10 ? 0 : resto;
  };
  return digito(9) === Number(cpf[9]) && digito(10) === Number(cpf[10]);
}
