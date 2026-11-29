/**
 * Numeric date parsing for bank exports. Pure and browser-safe.
 *
 * Whether "03/04/2026" is March 4 or 3 April is a property of the FILE.
 * Callers resolve the order once from every date in the file
 * (`resolveDateOrder`) and pass it to `parseNumericDate` for each value.
 */

export type DateOrder = 'mdy' | 'dmy';

interface NumericDate {
  first: number;
  second: number;
  year: string;
  separator: string;
}

/** `A/B/YYYY`, `A-B-YY`, `A.B.YYYY` — the forms whose meaning depends on the date order. */
function splitNumericDate(raw: string): NumericDate | null {
  const m = raw.trim().match(/^(\d{1,2})([./-])(\d{1,2})[./-](\d{4}|\d{2})$/);
  if (!m) return null;
  const first = Number(m[1]);
  const second = Number(m[3]);
  if (first < 1 || second < 1 || first > 31 || second > 31) return null;
  return { first, second, year: m[4], separator: m[2] };
}

/** Two-digit years pivot at 50: 00–49 are 20YY, 50–99 are 19YY. */
function fullYear(year: string): string {
  if (year.length === 4) return year;
  return `${Number(year) < 50 ? '20' : '19'}${year}`;
}

const pad = (n: number | string): string => String(n).padStart(2, '0');

export interface DateOrderResolution {
  order: DateOrder;
  /**
   * `option`: caller-supplied; `detected`: proven by the values; `assumed`:
   * every date reads both ways, so a default was used (and a warning raised);
   * `none`: the file has no order-dependent dates.
   */
  source: 'option' | 'detected' | 'assumed' | 'none';
  warnings: string[];
  /** When `assumed`: one date from the file that reads differently in each order. */
  ambiguousDate?: string;
}

const quote = (raw: string): string => `"${raw.trim().slice(0, 40)}"`;

/**
 * Decide a file's day/month order once, from all of its dates.
 *
 * Any date whose first number is over 12 makes the whole file day-first; any
 * whose second number is over 12 makes it month-first; both in one file throws.
 * When every date reads both ways the order is NOT known: month-first is kept
 * for `/` and `-` dates (day-first for `DD.MM.YYYY`-style dotted dates, which
 * no month-first locale writes) and a warning says so. Dates that are the same
 * either way (05/05/2026) are not ambiguous. Callers that commit without a
 * preview must not accept an assumed month-first order — see importSingleFile.
 *
 * `override` skips detection, but a date that cannot be read in that order throws.
 */
export function resolveDateOrder(
  values: Iterable<string>,
  opts: { override?: DateOrder } = {},
): DateOrderResolution {
  let dayFirst: string | undefined;
  let monthFirst: string | undefined;
  let ambiguous: string | undefined;
  let allDotted = true;
  for (const raw of values) {
    const d = splitNumericDate(raw);
    if (!d) continue;
    if (d.first > 12 && d.second > 12) {
      throw new Error(`Date ${quote(raw)} has no valid month.`);
    }
    if (d.first > 12) dayFirst ??= raw;
    else if (d.second > 12) monthFirst ??= raw;
    else if (d.first !== d.second) {
      // 05/05/2026 is the same date either way: it neither proves nor needs an order.
      ambiguous ??= raw;
      if (d.separator !== '.') allDotted = false;
    }
  }

  if (opts.override) {
    const clash = opts.override === 'mdy' ? dayFirst : monthFirst;
    if (clash !== undefined) {
      throw new Error(
        `The date order was set to ${opts.override === 'mdy' ? 'month-first' : 'day-first'}, but ${quote(clash)} cannot be read that way.`,
      );
    }
    return { order: opts.override, source: 'option', warnings: [] };
  }
  if (dayFirst !== undefined && monthFirst !== undefined) {
    throw new Error(
      `Dates in this file are inconsistent: ${quote(dayFirst)} is day-first but ${quote(monthFirst)} is month-first. ` +
        `Nothing was imported. Check the file, or re-import with the dateOrder option set to "dmy" or "mdy".`,
    );
  }
  if (dayFirst !== undefined) return { order: 'dmy', source: 'detected', warnings: [] };
  if (monthFirst !== undefined) return { order: 'mdy', source: 'detected', warnings: [] };
  if (ambiguous === undefined) return { order: 'mdy', source: 'none', warnings: [] };

  const order: DateOrder = allDotted ? 'dmy' : 'mdy';
  const read = parseNumericDate(ambiguous, order);
  const [assumed, other, otherOption] =
    order === 'mdy' ? ['month/day/year', 'day-first (DD/MM)', 'dmy'] : ['day.month.year', 'month-first (MM.DD)', 'mdy'];
  return {
    order,
    source: 'assumed',
    ambiguousDate: ambiguous.trim(),
    warnings: [
      `Date order is ambiguous: every date in this file reads as valid both month-first and day-first. ` +
        `Read as ${assumed} (${quote(ambiguous)} = ${read}). If this file is ${other}, these dates are wrong: ` +
        `re-import with the dateOrder option set to "${otherOption}".`,
    ],
  };
}

/**
 * Normalize a date to YYYY-MM-DD using the file's date order.
 *
 * Year-first dates (YYYY-MM-DD, YYYY/MM/DD, YYYY.MM.DD) need no order. Returns
 * null for anything else that is not a numeric date, or whose month is out of
 * range in the given order.
 */
export function parseNumericDate(raw: string, order: DateOrder): string | null {
  const trimmed = raw.trim();
  const ymd = trimmed.match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/);
  if (ymd) return `${ymd[1]}-${pad(ymd[2])}-${pad(ymd[3])}`;

  const d = splitNumericDate(trimmed);
  if (!d) return null;
  const month = order === 'mdy' ? d.first : d.second;
  const day = order === 'mdy' ? d.second : d.first;
  if (month > 12) return null;
  return `${fullYear(d.year)}-${pad(month)}-${pad(day)}`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Spell out both readings of an ambiguous date: "03/04/2026" -> "March 4, 2026 or 3 April 2026". */
export function describeBothReadings(raw: string): string {
  const mdy = parseNumericDate(raw, 'mdy');
  const dmy = parseNumericDate(raw, 'dmy');
  if (!mdy || !dmy) return raw;
  const [y1, m1, d1] = mdy.split('-').map(Number);
  const [y2, m2, d2] = dmy.split('-').map(Number);
  return `${MONTHS[m1 - 1]} ${d1}, ${y1} or ${d2} ${MONTHS[m2 - 1]} ${y2}`;
}
