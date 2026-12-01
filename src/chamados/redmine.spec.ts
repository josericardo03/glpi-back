import { BadRequestException } from '@nestjs/common';
import { lerReferenciaRedmine, linkRedmine } from './redmine.js';

describe('vínculo com o Redmine', () => {
  it('aceita o número, com ou sem #', () => {
    expect(lerReferenciaRedmine('1234')).toEqual({ redmine_numero: 1234, redmine_url: null });
    expect(lerReferenciaRedmine(' #77 ')).toEqual({ redmine_numero: 77, redmine_url: null });
  });

  it('aceita o link do chamado e descarta parâmetros e âncora', () => {
    expect(lerReferenciaRedmine('https://redmine.exemplo.gov.br/issues/55?key=abc#note-2')).toEqual({
      redmine_numero: 55,
      redmine_url: 'https://redmine.exemplo.gov.br/issues/55',
    });
  });

  it('vazio desfaz o vínculo', () => {
    expect(lerReferenciaRedmine(null)).toEqual({ redmine_numero: null, redmine_url: null });
    expect(lerReferenciaRedmine('  ')).toEqual({ redmine_numero: null, redmine_url: null });
  });

  it.each([
    'abc',
    '0',
    '99999999999',
    'javascript:alert(1)//issues/1',
    'https://redmine.local/projects/x',
    'https://a:b@redmine.local/issues/1',
  ])('recusa %s', (valor) => {
    expect(() => lerReferenciaRedmine(valor)).toThrow(BadRequestException);
  });

  it('monta o link a partir de REDMINE_URL quando só há o número', () => {
    const vinculo = { redmine_numero: 8, redmine_url: null };
    expect(linkRedmine(vinculo, 'http://redmine.local/')).toBe('http://redmine.local/issues/8');
    expect(linkRedmine(vinculo, undefined)).toBeNull();
    expect(linkRedmine(vinculo, 'javascript:alert(1)')).toBeNull();
  });
});
