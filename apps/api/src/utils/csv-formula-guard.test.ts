/**
 * Unit tests for csv-formula-guard.ts
 */
import { neutralizeCsvFormula } from './csv-formula-guard';

describe('neutralizeCsvFormula', () => {
  it('prefixes a value starting with = to prevent formula execution', () => {
    expect(neutralizeCsvFormula('=1+1')).toBe("'=1+1");
  });

  it('prefixes a value starting with + (e.g. a DDE/command injection attempt)', () => {
    expect(neutralizeCsvFormula('+cmd|/c calc')).toBe("'+cmd|/c calc");
  });

  it('prefixes a value starting with -', () => {
    expect(neutralizeCsvFormula('-2+3')).toBe("'-2+3");
  });

  it('prefixes a value starting with @', () => {
    expect(neutralizeCsvFormula('@SUM(1,1)')).toBe("'@SUM(1,1)");
  });

  it('prefixes a value starting with a tab or carriage return', () => {
    expect(neutralizeCsvFormula('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeCsvFormula('\r=1+1')).toBe("'\r=1+1");
  });

  it('leaves ordinary text untouched', () => {
    expect(neutralizeCsvFormula('Jane Doe')).toBe('Jane Doe');
    expect(neutralizeCsvFormula('123 Main St')).toBe('123 Main St');
  });

  it('leaves an empty string untouched', () => {
    expect(neutralizeCsvFormula('')).toBe('');
  });

  it('does not alter a formula character that is not the first character', () => {
    expect(neutralizeCsvFormula('O=Brien')).toBe('O=Brien');
  });
});
