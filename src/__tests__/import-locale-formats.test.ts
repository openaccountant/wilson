import { describe, expect, test } from 'bun:test';
import { parseAmount, resolveDecimalSeparator } from '../tools/import/parsers/amount.js';
import { describeBothReadings, parseNumericDate, resolveDateOrder } from '../tools/import/parsers/date.js';

/**
 * The shared amount and date primitives behind every bank-file parser.
 * Number format and date order are decided once per file, then applied per value.
 */

describe('parseAmount', () => {
  test('US amounts are unchanged', () => {
    expect(parseAmount('1,234.56')).toBe(1234.56);
    expect(parseAmount('$2,000.00')).toBe(2000);
    expect(parseAmount('(45.00)')).toBe(-45);
    expect(parseAmount('-1,234.56')).toBe(-1234.56);
    expect(parseAmount('1,234')).toBe(1234);
    expect(parseAmount('1,234,567.89')).toBe(1234567.89);
    expect(parseAmount('-4.50')).toBe(-4.5);
    expect(parseAmount('0')).toBe(0);
    expect(parseAmount('.5')).toBe(0.5);
    expect(parseAmount('')).toBeNaN();
    expect(parseAmount('abc')).toBeNaN();
  });

  test('decimal-comma amounts', () => {
    expect(parseAmount('1.234,56', ',')).toBe(1234.56);
    expect(parseAmount('12,50', ',')).toBe(12.5);
    expect(parseAmount('-1.234.567,89', ',')).toBe(-1234567.89);
    expect(parseAmount('1.234', ',')).toBe(1234);
    expect(parseAmount('0,5', ',')).toBe(0.5);
  });

  test('space and apostrophe group separators', () => {
    expect(parseAmount('1 234,56', ',')).toBe(1234.56);
    expect(parseAmount('1 234,56', ',')).toBe(1234.56);
    expect(parseAmount('1 234,56', ',')).toBe(1234.56);
    expect(parseAmount("1'234.56")).toBe(1234.56);
    expect(parseAmount('1’234.56')).toBe(1234.56);
  });

  test('currency symbols and codes, before or after', () => {
    expect(parseAmount('€12,50', ',')).toBe(12.5);
    expect(parseAmount('12,50 €', ',')).toBe(12.5);
    expect(parseAmount('EUR 12,50', ',')).toBe(12.5);
    expect(parseAmount('-12,50 EUR', ',')).toBe(-12.5);
    expect(parseAmount('1.234,56 kr', ',')).toBe(1234.56);
    expect(parseAmount('kr. 99,00', ',')).toBe(99);
    expect(parseAmount('£1,234.56')).toBe(1234.56);
    expect(parseAmount('-£12.50')).toBe(-12.5);
    expect(parseAmount('CHF 1’234.50')).toBe(1234.5);
  });

  test('sign in any position', () => {
    expect(parseAmount('12,50-', ',')).toBe(-12.5);
    expect(parseAmount('12.50-')).toBe(-12.5);
    expect(parseAmount('−12.50')).toBe(-12.5);
    expect(parseAmount('+12.50')).toBe(12.5);
    expect(parseAmount('(€1.234,56)', ',')).toBe(-1234.56);
  });

  test('a value in the wrong format is NaN, never a different number', () => {
    // Read with a decimal point these used to become 1250 and 1.23456.
    expect(parseAmount('12,50')).toBeNaN();
    expect(parseAmount('1.234,56')).toBeNaN();
    expect(parseAmount('1,234.56', ',')).toBeNaN();
    expect(parseAmount('12.50', ',')).toBeNaN();
    expect(parseAmount('1,23.45')).toBeNaN();
    expect(parseAmount('12.34.56')).toBeNaN();
    expect(parseAmount('12 apples and 3')).toBeNaN();
  });
});

describe('resolveDecimalSeparator', () => {
  test('a value with both separators decides the file', () => {
    expect(resolveDecimalSeparator(['50', '1.234,56'])).toMatchObject({ decimal: ',', source: 'detected', warnings: [] });
    expect(resolveDecimalSeparator(['50', '1,234.56'])).toMatchObject({ decimal: '.', source: 'detected', warnings: [] });
  });

  test('a separator followed by one or two digits decides the file', () => {
    expect(resolveDecimalSeparator(['12,50', '7']).decimal).toBe(',');
    expect(resolveDecimalSeparator(['12,5']).decimal).toBe(',');
    expect(resolveDecimalSeparator(['12.50', '7']).decimal).toBe('.');
  });

  test('a repeated separator is grouping', () => {
    expect(resolveDecimalSeparator(['1.234.567']).decimal).toBe(',');
    expect(resolveDecimalSeparator(['1,234,567'])).toMatchObject({ decimal: '.', source: 'detected' });
  });

  test('"1,234" alone is US thousands, silently', () => {
    expect(resolveDecimalSeparator(['1,234', '50'])).toEqual({ decimal: '.', source: 'default', warnings: [] });
  });

  test('"1,234" follows the rest of the file when it proves decimal-comma', () => {
    const r = resolveDecimalSeparator(['1,234', '12,50']);
    expect(r.decimal).toBe(',');
    expect(parseAmount('1,234', r.decimal)).toBe(1.234);
  });

  test('"1.234" with no other evidence keeps the decimal point but warns', () => {
    const r = resolveDecimalSeparator(['1.234', '50']);
    expect(r.decimal).toBe('.');
    expect(r.source).toBe('default');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('ambiguous');
    expect(r.warnings[0]).toContain('"1.234"');
  });

  test('"1.234" follows the rest of the file', () => {
    expect(resolveDecimalSeparator(['1.234', '12,50'])).toMatchObject({ decimal: ',', warnings: [] });
    expect(resolveDecimalSeparator(['1.234', '12.50'])).toMatchObject({ decimal: '.', warnings: [] });
  });

  test('proof of both formats throws', () => {
    expect(() => resolveDecimalSeparator(['1.234,56', '1,234.56'])).toThrow('mix number formats');
    expect(() => resolveDecimalSeparator(['12,50', '12.50'])).toThrow('mix number formats');
  });

  test('override skips detection', () => {
    expect(resolveDecimalSeparator(['1,234.56'], { override: ',' })).toEqual({ decimal: ',', source: 'option', warnings: [] });
  });

  test('symbols, signs and blanks do not disturb detection', () => {
    expect(resolveDecimalSeparator(['', 'n/a', '-€ 1.234,56', '12,50-']).decimal).toBe(',');
  });

  test('noGrouping (OFX): a lone separator is always the decimal one', () => {
    expect(resolveDecimalSeparator(['-1,234'], { noGrouping: true }).decimal).toBe(',');
    expect(resolveDecimalSeparator(['-1.234'], { noGrouping: true })).toMatchObject({ decimal: '.', warnings: [] });
  });
});

describe('resolveDateOrder', () => {
  test('any first number over 12 makes the whole file day-first', () => {
    expect(resolveDateOrder(['03/04/2026', '13/04/2026'])).toEqual({ order: 'dmy', source: 'detected', warnings: [] });
  });

  test('any second number over 12 makes the whole file month-first', () => {
    expect(resolveDateOrder(['03/04/2026', '04/13/2026'])).toEqual({ order: 'mdy', source: 'detected', warnings: [] });
  });

  test('both in one file throws', () => {
    expect(() => resolveDateOrder(['13/04/2026', '04/13/2026'])).toThrow('inconsistent');
  });

  test('all-ambiguous keeps month-first and warns', () => {
    const r = resolveDateOrder(['03/04/2026', '05/06/2026']);
    expect(r.order).toBe('mdy');
    expect(r.source).toBe('assumed');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('Date order is ambiguous');
    expect(r.warnings[0]).toContain('2026-03-04');
    expect(r.warnings[0]).toContain('"dmy"');
    expect(r.ambiguousDate).toBe('03/04/2026');
  });

  test('dates that are the same either way are not ambiguous', () => {
    expect(resolveDateOrder(['05/05/2026', '06/06/2026'])).toEqual({ order: 'mdy', source: 'none', warnings: [] });
    // ...and the example is never one of them.
    expect(resolveDateOrder(['05/05/2026', '03/04/2026']).ambiguousDate).toBe('03/04/2026');
  });

  test('describeBothReadings spells out both readings', () => {
    expect(describeBothReadings('03/04/2026')).toBe('March 4, 2026 or 3 April 2026');
    expect(describeBothReadings('3/1/26')).toBe('March 1, 2026 or 3 January 2026');
  });

  test('all-ambiguous dotted dates are read day-first, still with a warning', () => {
    const r = resolveDateOrder(['03.04.2026']);
    expect(r.order).toBe('dmy');
    expect(r.source).toBe('assumed');
    expect(r.warnings[0]).toContain('2026-04-03');
  });

  test('ISO dates carry no order and raise no warning', () => {
    expect(resolveDateOrder(['2026-03-04', '2026/03/05'])).toEqual({ order: 'mdy', source: 'none', warnings: [] });
  });

  test('override settles an ambiguous file without a warning', () => {
    expect(resolveDateOrder(['03/04/2026'], { override: 'dmy' })).toEqual({ order: 'dmy', source: 'option', warnings: [] });
  });

  test('override that a date contradicts throws', () => {
    expect(() => resolveDateOrder(['13/04/2026'], { override: 'mdy' })).toThrow('cannot be read that way');
    expect(() => resolveDateOrder(['04/13/2026'], { override: 'dmy' })).toThrow('cannot be read that way');
  });
});

describe('parseNumericDate', () => {
  test('applies the file order', () => {
    expect(parseNumericDate('03/04/2026', 'mdy')).toBe('2026-03-04');
    expect(parseNumericDate('03/04/2026', 'dmy')).toBe('2026-04-03');
    expect(parseNumericDate('3.4.2026', 'dmy')).toBe('2026-04-03');
    expect(parseNumericDate('31-12-2025', 'dmy')).toBe('2025-12-31');
  });

  test('two-digit years pivot at 50', () => {
    expect(parseNumericDate('01/15/26', 'mdy')).toBe('2026-01-15');
    expect(parseNumericDate('15/01/99', 'dmy')).toBe('1999-01-15');
  });

  test('year-first dates ignore the order', () => {
    expect(parseNumericDate('2026-03-04', 'dmy')).toBe('2026-03-04');
    expect(parseNumericDate('2026/03/04', 'dmy')).toBe('2026-03-04');
    expect(parseNumericDate('2026.03.04', 'mdy')).toBe('2026-03-04');
  });

  test('unreadable dates are null', () => {
    expect(parseNumericDate('4 Mar 2026', 'mdy')).toBeNull();
    expect(parseNumericDate('13/04/2026', 'mdy')).toBeNull();
    expect(parseNumericDate('', 'mdy')).toBeNull();
  });
});
