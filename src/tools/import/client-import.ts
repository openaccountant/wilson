import { detectFormat, type BankType } from './detect-bank.js';
import { parseStatement } from './parse-statement.js';
import type { ParsedTransaction } from './parsers/chase.js';
import type { DetectedFormat, ImportParseOptions } from './parsers/report.js';

export type { ParsedTransaction, BankType, DetectedFormat, ImportParseOptions };

/**
 * Browser-safe helpers shared by the dashboard's statement importer (the UI
 * bundles this module via the @import-tools alias) and covered by bun tests.
 *
 * Keep this module free of Node built-ins and DB imports: the UI's tsc program
 * and vite build compile it for the browser. Anything Node-flavoured
 * (createHash, bun:sqlite, ...) must stay out — the ui build breaks loudly if
 * it ever creeps in, which is the guardrail.
 */

/** Result of parsing statement text client-side — everything the preview shows. */
export interface ParsedStatement {
  format: 'csv' | 'ofx' | 'qif';
  bank: BankType;
  transactions: ParsedTransaction[];
  dateRange: { start: string; end: string };
  /** Net total of the statement (sum of signed amounts). */
  total: number;
  /**
   * Problems that did not stop the parse but may mean the rows are wrong or
   * incomplete — an ambiguous date order or number format, rows left out. The
   * preview must show these before the user commits.
   */
  warnings: string[];
  /** The number format and date order the file was read with, and whether each was detected or assumed. */
  detectedFormat: DetectedFormat;
}

/**
 * Parse raw statement text (CSV/OFX/QIF) in the browser.
 *
 * Byte-faithful to steps 3–4 of importSingleFile in csv-import.ts — same
 * detectFormat, same parser switch (parseStatement; minus the CLI's `bank`
 * override flag) — so the preview always agrees with the CLI on which parser
 * runs. `options` overrides the detected date order / decimal separator. Throws when a
 * parser rejects the content; callers must also treat an empty transactions
 * array as a parse failure. Nothing here touches the network.
 */
export function parseStatementContent(content: string, options: ImportParseOptions = {}): ParsedStatement {
  const detected = detectFormat(content);
  const bank: BankType = detected.bank ?? 'generic';

  const { transactions, warnings, detected: detectedFormat } = parseStatement(detected.format, bank, content, options);

  const dates = transactions.map((t) => t.date).sort();
  return {
    format: detected.format,
    bank,
    transactions,
    dateRange: { start: dates[0] ?? '', end: dates[dates.length - 1] ?? '' },
    total: transactions.reduce((sum, t) => sum + t.amount, 0),
    warnings,
    detectedFormat,
  };
}

/**
 * SHA-256 hex digest of a string via WebCrypto — byte-identical to the CLI
 * pipeline's `createHash('sha256').update(content).digest('hex')` over the same
 * string (csv-import.ts), so a file hashed in the browser dedups against one
 * imported via the CLI or the API. Always hash the exact decoded text that was
 * parsed and previewed.
 *
 * globalThis.crypto.subtle exists in browsers and in Bun (tests run it natively).
 * Note: Blob.text()/TextDecoder strip a leading UTF-8 BOM where Node's
 * readFileSync keeps it — such files only differ in file-hash dedup across
 * paths; row-level external_id dedup still prevents duplicate transactions.
 */
export async function sha256Hex(content: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Minimal auth-status shape the UI fetches from GET /api/auth/status. */
export interface CommitAuthStatus {
  authEnabled?: boolean;
  user?: { role?: string } | null;
}

/**
 * Whether the signed-in user may commit an import — mirrors the /api/import RBAC
 * (admin-only when auth is enabled, open otherwise; server.ts canWrite). A
 * not-yet-loaded auth status is treated as open (standalone-demo default); if
 * auth is actually on, the server still rejects the POST with 401/403 and the
 * dialog surfaces the error.
 */
export function canCommitImport(
  auth: CommitAuthStatus | null | undefined,
): boolean {
  if (!auth?.authEnabled) return true;
  return auth.user?.role === 'admin';
}