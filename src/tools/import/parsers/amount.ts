/**
 * Bank-export amount parsing. Pure and browser-safe (bundled into the dashboard).
 *
 * The number format is a property of the FILE, not of a single value: "1,234"
 * is 1234 in a US export and 1.234 in a German one. Callers therefore resolve
 * the decimal separator once from every amount in the file
 * (`resolveDecimalSeparator`) and pass it to `parseAmount` for each value.
 */

export type DecimalSeparator = '.' | ',';

/** Sign and bare number ("1.234,56") left after symbols, codes and spacing are removed. */
interface BareAmount {
  negative: boolean;
  /** Digits plus `.` and `,` only; holds at least one digit. */
  digits: string;
}

/**
 * Strip everything that is not part of the number itself: currency symbols
 * ($ € £ ...), currency codes or abbreviations before or after the number
 * (EUR, CHF, kr, zł, "Fr."), spaces and apostrophes used as group separators
 * (1 234,56 / 1'234.56), and the sign in any position (-12, 12-, (12), −12).
 * Returns null when what is left is not a number.
 */
function bareAmount(raw: string): BareAmount | null {
  // \s covers NBSP, narrow NBSP and thin space, which European exports group with.
  let s = raw.replace(/[\s'’]/g, '').replace(/[−–]/g, '-');
  let negative = false;
  const paren = s.match(/^\((.*)\)$/);
  if (paren) {
    s = paren[1];
    negative = true;
  }
  s = s
    .replace(/\p{Sc}/gu, '')
    .replace(/^([+-]?)\p{L}{1,4}\.?(?=[+\-\d.,])/u, '$1')
    .replace(/(\d[+-]?)\p{L}{1,4}\.?([+-]?)$/u, '$1$2');
  if (/^[+-]/.test(s)) {
    if (s[0] === '-') negative = !negative;
    s = s.slice(1);
  } else if (/[+-]$/.test(s)) {
    if (s.endsWith('-')) negative = !negative;
    s = s.slice(0, -1);
  }
  if (!/^[\d.,]+$/.test(s) || !/\d/.test(s)) return null;
  return { negative, digits: s };
}

/**
 * Parse a bank-export amount string into a number.
 *
 * `decimal` is the file's decimal separator; the other of `.`/`,` is then the
 * group separator. With the default `.`: "-1,234.56" -> -1234.56,
 * "$2,000.00" -> 2000, "(45.00)" -> -45. With `,`: "1.234,56" -> 1234.56,
 * "12,50 €" -> 12.5, "12,50-" -> -12.5.
 *
 * Returns NaN when the string is not a number in that format — including a
 * misplaced group separator such as "12,50" read with a decimal point — so a
 * value in the wrong format is rejected rather than read as a different number.
 */
export function parseAmount(raw: string, decimal: DecimalSeparator = '.'): number {
  const bare = bareAmount(raw);
  if (!bare) return NaN;
  const group = decimal === '.' ? ',' : '.';
  const parts = bare.digits.split(decimal);
  if (parts.length > 2) return NaN;
  const [intPart, frac = ''] = parts;
  if (frac.includes(group)) return NaN;
  if (intPart.includes(group)) {
    // Groups of three; the Indian 1,23,456 style has two-digit groups before the last.
    const groups = intPart.split(group);
    const last = groups.length - 1;
    const wellFormed =
      /^\d{1,3}$/.test(groups[0]) &&
      groups.slice(1).every((g, i) => (i + 1 === last ? /^\d{3}$/.test(g) : /^\d{2,3}$/.test(g)));
    if (!wellFormed) return NaN;
  }
  const n = Number(`${intPart.split(group).join('') || '0'}.${frac || '0'}`);
  return bare.negative ? -n : n;
}

/** What one value says about the file's decimal separator. */
type Evidence = DecimalSeparator | 'weak.' | 'weak,' | null;

function evidenceOf(digits: string): Evidence {
  const lastDot = digits.lastIndexOf('.');
  const lastComma = digits.lastIndexOf(',');
  if (lastDot === -1 && lastComma === -1) return null;
  // Both present: the one written last is the decimal separator.
  if (lastDot !== -1 && lastComma !== -1) return lastDot > lastComma ? '.' : ',';
  const sep: DecimalSeparator = lastDot !== -1 ? '.' : ',';
  const other: DecimalSeparator = sep === '.' ? ',' : '.';
  const pieces = digits.split(sep);
  // Repeated (1.234.567): it can only be grouping — if the groups are real ones.
  // Anything else ("12.34.56") is not a number in either format and proves nothing.
  if (pieces.length > 2) return pieces.slice(1).every((g) => /^\d{2,3}$/.test(g)) && pieces[pieces.length - 1].length === 3 ? other : null;
  const [head, tail] = pieces;
  // "1,234" / "1.234": a thousands group or three decimals — this value alone cannot say.
  if (tail.length === 3 && /^[1-9]\d{0,2}$/.test(head)) return sep === '.' ? 'weak.' : 'weak,';
  return sep;
}

export interface DecimalResolution {
  decimal: DecimalSeparator;
  /** `option`: caller-supplied; `detected`: proven by the values; `default`: no evidence, `.` assumed. */
  source: 'option' | 'detected' | 'default';
  warnings: string[];
}

const quote = (raw: string): string => `"${raw.trim().slice(0, 40)}"`;

/**
 * Decide a file's decimal separator once, from all of its amounts.
 *
 * - A value with both separators ("1.234,56"), a repeated separator
 *   ("1.234.567") or a separator not followed by exactly three digits
 *   ("12,50") proves the format.
 * - A lone separator followed by exactly three digits ("1,234", "1.234")
 *   proves nothing and follows the rest of the file. With no proof anywhere
 *   the decimal point is assumed: "1,234" is read as 1234 (US thousands) and
 *   "1.234" as 1.234 — the latter with a warning, since a decimal-comma file
 *   would mean 1234.
 * - Proof of both formats in one file throws.
 *
 * `override` skips detection. `noGrouping` is for formats that have no group
 * separator at all (OFX): there a lone separator is always the decimal one.
 */
export function resolveDecimalSeparator(
  values: Iterable<string>,
  opts: { override?: DecimalSeparator; noGrouping?: boolean } = {},
): DecimalResolution {
  if (opts.override) return { decimal: opts.override, source: 'option', warnings: [] };

  const proof: Partial<Record<DecimalSeparator, string>> = {};
  let weakDot: string | undefined;
  for (const raw of values) {
    const bare = bareAmount(raw);
    if (!bare) continue;
    let ev = evidenceOf(bare.digits);
    if (opts.noGrouping && (ev === 'weak.' || ev === 'weak,')) ev = ev === 'weak.' ? '.' : ',';
    if (ev === '.' || ev === ',') proof[ev] ??= raw;
    else if (ev === 'weak.') weakDot ??= raw;
  }

  if (proof['.'] !== undefined && proof[','] !== undefined) {
    throw new Error(
      `Amounts in this file mix number formats: ${quote(proof[','])} uses a decimal comma but ` +
        `${quote(proof['.'])} uses a decimal point. Re-import with the decimal option set to "," or "." to say which is right.`,
    );
  }
  if (proof[','] !== undefined) return { decimal: ',', source: 'detected', warnings: [] };
  if (proof['.'] !== undefined) return { decimal: '.', source: 'detected', warnings: [] };

  const warnings: string[] = [];
  if (weakDot !== undefined) {
    warnings.push(
      `Number format is ambiguous: amounts like ${quote(weakDot)} could be a decimal point or a thousands ` +
        `separator, and nothing else in the file settles it. Read with a decimal point ` +
        `(${quote(weakDot)} = ${parseAmount(weakDot, '.')}). If this file uses a decimal comma, re-import with the decimal option set to ",".`,
    );
  }
  return { decimal: '.', source: 'default', warnings };
}
