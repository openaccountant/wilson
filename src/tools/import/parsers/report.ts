import type { ParsedTransaction } from './chase.js';
import type { DecimalSeparator } from './amount.js';
import type { DateOrder } from './date.js';

export type { DecimalSeparator, DateOrder };

/**
 * Caller overrides for what the parsers otherwise detect from the file.
 * Honoured by the generic CSV, QIF and OFX (decimal only) parsers; the
 * Chase/Amex/BofA presets are fixed US formats and ignore them.
 */
export interface ImportParseOptions {
  /** Day/month order of numeric dates: `mdy` = 03/04/2026 is March 4, `dmy` = 3 April. */
  dateOrder?: DateOrder;
  /** Decimal separator of amounts: `.` = 1,234.56, `,` = 1.234,56. */
  decimal?: DecimalSeparator;
}

/** The number/date format a file was read with, and how it was arrived at. */
export interface DetectedFormat {
  decimal?: DecimalSeparator;
  decimalSource?: 'option' | 'detected' | 'default';
  dateOrder?: DateOrder;
  dateOrderSource?: 'option' | 'detected' | 'assumed' | 'none';
  /** When the date order was `assumed`: one date from the file that reads differently in each order. */
  ambiguousDate?: string;
}

/** A parser's full result: the rows plus everything the user should be told about them. */
export interface ParseReport {
  transactions: ParsedTransaction[];
  /**
   * Human-readable problems that did not stop the parse but may mean the rows
   * are wrong or incomplete (ambiguous date order or number format, rows left
   * out because a value could not be read). Callers must show these.
   */
  warnings: string[];
  detected: DetectedFormat;
}

/** Collects values a parser could not read, for one summary warning per kind. */
export class UnreadableLog {
  private count = 0;
  private samples: string[] = [];

  constructor(private readonly describe: (count: number, samples: string) => string) {}

  add(raw: string): void {
    this.count++;
    const sample = raw.trim().slice(0, 40);
    if (this.samples.length < 3 && !this.samples.includes(sample)) this.samples.push(sample);
  }

  /** Appends the summary warning to `warnings` when anything was logged. */
  flush(warnings: string[]): void {
    if (this.count === 0) return;
    warnings.push(this.describe(this.count, this.samples.map((s) => `"${s}"`).join(', ')));
  }
}

/** Rows dropped because the amount cell holds a number we could not read. */
export function unreadableAmounts(): UnreadableLog {
  return new UnreadableLog(
    (n, samples) =>
      `${n} row${n === 1 ? ' was' : 's were'} left out because the amount could not be read (${samples}).`,
  );
}

/** An amount cell worth reporting when unparseable: blank and wordy placeholders ("N/A", "—") are not. */
export function looksNumeric(raw: string | undefined): raw is string {
  return !!raw && /\d/.test(raw);
}
