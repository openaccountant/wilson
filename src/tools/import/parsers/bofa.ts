import { parse } from 'csv-parse/sync';
import type { ParsedTransaction } from './chase.js';
import { parseAmount } from './amount.js';
import { looksNumeric, unreadableAmounts, type ParseReport, type UnreadableLog } from './report.js';

/**
 * Parse a Bank of America CSV export (checking/savings or credit card).
 *
 * Auto-detects the format:
 * - Checking/Savings: Date,Description,Amount,Running Bal.
 * - Credit Card: Posted Date,Reference Number,Payee,Address,Amount
 *
 * BofA checking exports often prepend non-CSV metadata lines (account info,
 * date range) before the actual CSV header. These are stripped automatically.
 *
 * Amount convention: negative = debit/charge, positive = credit/payment.
 * This matches our internal convention, so amounts are kept as-is.
 */
export function parseBofA(content: string): ParsedTransaction[] {
  return parseBofADetailed(content).transactions;
}

/** `parseBofA` plus warnings about rows it had to leave out. BofA is a US format: month-first dates, decimal point. */
export function parseBofADetailed(content: string): ParseReport {
  const unreadable = unreadableAmounts();
  const transactions =
    content.includes('Posted Date') && content.includes('Reference Number')
      ? parseBofACreditCard(content, unreadable)
      : parseBofAChecking(content, unreadable);
  const warnings: string[] = [];
  unreadable.flush(warnings);
  return { transactions, warnings, detected: { decimal: '.', decimalSource: 'default', dateOrder: 'mdy', dateOrderSource: 'none' } };
}

/**
 * Strip non-CSV header lines that BofA prepends to checking/savings exports.
 * Scans for the line containing "Date,Description,Amount" and returns
 * everything from that line onward.
 */
function stripNonCsvHeaders(content: string): string {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^Date,Description,Amount/i.test(lines[i].trim())) {
      return lines.slice(i).join('\n');
    }
  }
  // No header found — return as-is and let csv-parse handle it
  return content;
}

/**
 * Convert MM/DD/YYYY to YYYY-MM-DD.
 */
function parseBofADate(dateStr: string): string {
  const parts = dateStr.trim().split('/');
  if (parts.length !== 3) return dateStr;
  const [month, day, year] = parts;
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * Parse BofA checking/savings CSV.
 * Headers: Date,Description,Amount,Running Bal.
 */
function parseBofAChecking(content: string, unreadable: UnreadableLog): ParsedTransaction[] {
  const cleaned = stripNonCsvHeaders(content);
  const records = parse(cleaned, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
  }) as Record<string, string>[];

  const transactions: ParsedTransaction[] = [];

  for (const row of records) {
    const rawDate = row['Date'] ?? '';
    const description = row['Description'] ?? '';
    const rawAmount = row['Amount'] ?? '';

    if (!rawDate || !description || !rawAmount) {
      continue;
    }

    // Skip summary rows (e.g. "Beginning balance as of ...")
    if (/^(beginning|ending) balance/i.test(description)) {
      continue;
    }

    const date = parseBofADate(rawDate);
    const amount = parseAmount(rawAmount);

    if (isNaN(amount)) {
      if (looksNumeric(rawAmount)) unreadable.add(rawAmount);
      continue;
    }

    transactions.push({
      date,
      description: description.trim(),
      amount,
      bank: 'bofa',
    });
  }

  return transactions;
}

/**
 * Parse BofA credit card CSV.
 * Headers: Posted Date,Reference Number,Payee,Address,Amount
 */
function parseBofACreditCard(content: string, unreadable: UnreadableLog): ParsedTransaction[] {
  const records = parse(content, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
  }) as Record<string, string>[];

  const transactions: ParsedTransaction[] = [];

  for (const row of records) {
    const rawDate = row['Posted Date'] ?? '';
    const payee = row['Payee'] ?? '';
    const rawAmount = row['Amount'] ?? '';
    const refNumber = row['Reference Number'] ?? '';

    if (!rawDate || !payee || !rawAmount) {
      continue;
    }

    const date = parseBofADate(rawDate);
    const amount = parseAmount(rawAmount);

    if (isNaN(amount)) {
      if (looksNumeric(rawAmount)) unreadable.add(rawAmount);
      continue;
    }

    transactions.push({
      date,
      description: payee.trim(),
      amount,
      bank: 'bofa-cc',
      merchant_name: payee.trim(),
      external_id: refNumber || undefined,
    });
  }

  return transactions;
}
