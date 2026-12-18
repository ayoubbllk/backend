import { describe, expect, it } from 'vitest';
import { toCsv } from './csv';

describe('export CSV', () => {
  it('BOM, séparateur « ; », virgule décimale, CRLF', () => {
    expect(toCsv(['Article', 'CA HT (DA)'], [['Ciment', '140886.48'], ['Sable', '-12.5']])).toBe('﻿Article;CA HT (DA)\r\nCiment;140886,48\r\nSable;-12,5\r\n');
  });

  it('protège séparateurs, guillemets et retours ; cellule vide pour null', () => {
    expect(toCsv(['a', 'b', 'c'], [['Peinture; blanche', 'Mitigeur "M-200"', null]])).toBe('﻿a;b;c\r\n"Peinture; blanche";"Mitigeur ""M-200""";\r\n');
  });

  it('neutralise les formules (injection CSV)', () => {
    expect(toCsv(['x'], [['=HYPERLINK("http://x")'], ['+1'], ['@SUM(A1)']])).toBe('﻿x\r\n"\'=HYPERLINK(""http://x"")"\r\n\'+1\r\n\'@SUM(A1)\r\n');
  });

  it('garde les textes non numériques tels quels (SKU, dates)', () => {
    expect(toCsv(['x'], [['CIM-CPJ-425'], ['2026-12-18'], ['1.2.3']])).toBe('﻿x\r\nCIM-CPJ-425\r\n2026-12-18\r\n1.2.3\r\n');
  });
});
