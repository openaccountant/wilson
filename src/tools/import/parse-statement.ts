import type { BankType } from './detect-bank.js';
import { parseChaseCSVDetailed } from './parsers/chase.js';
import { parseAmexCSVDetailed } from './parsers/amex.js';
import { parseBofADetailed } from './parsers/bofa.js';
import { parseGenericCSVDetailed } from './parsers/generic.js';
import { parseOfxDetailed } from './parsers/ofx.js';
import { parseQifDetailed } from './parsers/qif.js';
import type { ImportParseOptions, ParseReport } from './parsers/report.js';

/**
 * Run the parser for a detected format/bank. The one parser switch shared by
 * the CLI pipeline (csv-import.ts) and the dashboard's in-browser preview
 * (client-import.ts), so both always agree on the rows and the warnings.
 *
 * Browser-safe: no Node built-ins. Throws when a parser rejects the content,
 * including when a file's dates or amounts contradict each other.
 */
export function parseStatement(
  format: 'csv' | 'ofx' | 'qif',
  bank: BankType,
  content: string,
  options: ImportParseOptions = {},
): ParseReport {
  switch (format) {
    case 'ofx':
      return parseOfxDetailed(content, options);
    case 'qif':
      return parseQifDetailed(content, options);
    default:
      switch (bank) {
        case 'chase':
          return parseChaseCSVDetailed(content);
        case 'amex':
          return parseAmexCSVDetailed(content);
        case 'bofa':
        case 'bofa-cc':
          return parseBofADetailed(content);
        default:
          return parseGenericCSVDetailed(content, options);
      }
  }
}
