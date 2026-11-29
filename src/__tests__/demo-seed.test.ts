import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { DEMO_ACCOUNTS, buildDemoSeed } from '../sandbox/demo-seed-data.js';
import { CATEGORIES } from '../tools/categorize/categories.js';

/**
 * The demo sandbox's seed (`bun run demo:up`, scripts/sandbox/demo-seed.ts): every row obviously fake, every date
 * relative to today, every balance derived from the rows (NN-09), and the same real-HOME guard as the live-check seed.
 */

const SCRIPT = join(import.meta.dir, '../../scripts/sandbox/demo-seed.ts');
const ROOT = join(import.meta.dir, '../..');
const FAKE = /^FAKE .+ \(dummy\)$/;
const at = (iso: string) => new Date(`${iso}T12:00:00`);
const DAY = 86_400_000;

describe('buildDemoSeed (pure)', () => {
  const seed = buildDemoSeed(at('2026-10-25'));
  const everyRow = [...seed.transactions, ...seed.uncategorized, ...seed.reviews];

  test('every name a person sees is obviously fake', () => {
    for (const r of everyRow) expect(r.description).toMatch(FAKE);
    for (const a of seed.accounts) expect(a.name).toMatch(FAKE);
    expect(seed.goal.title).toMatch(FAKE);
    // No real-looking account numbers: the last 4 are 0001..0003.
    expect(seed.accounts.map((a) => a.last4)).toEqual(['0001', '0002', '0003']);
  });

  test('dates are relative to today: nothing in the future, about six months back, this month has data', () => {
    for (const r of everyRow) {
      expect(r.date <= seed.today).toBe(true);
      expect(r.date >= '2026-04-25').toBe(true);
    }
    expect(seed.today).toBe('2026-10-25');
    expect(seed.transactions.some((r) => r.date.startsWith('2026-10') && r.category === 'Dining')).toBe(true);
    // Moving "today" moves every row with it.
    const later = buildDemoSeed(at('2027-03-10'));
    expect(later.today).toBe('2027-03-10');
    expect(later.transactions.every((r) => r.date <= '2027-03-10' && r.date >= '2026-09-09')).toBe(true);
    expect(later.goal.targetDate > later.today).toBe(true);
  });

  test('deterministic: the same today gives the same rows', () => {
    expect(buildDemoSeed(at('2026-10-25'))).toEqual(seed);
  });

  test('the story has what the demo needs: three accounts, income and spending, budgets, a goal, review work', () => {
    expect(new Set(seed.transactions.map((r) => r.account))).toEqual(new Set(['checking', 'savings', 'card']));
    expect(seed.transactions.some((r) => r.category === 'Income' && r.amount > 0)).toBe(true);
    expect(seed.transactions.filter((r) => r.amount < 0).length).toBeGreaterThan(100);
    expect(seed.budgets.length).toBeGreaterThanOrEqual(1);
    expect(seed.uncategorized.length).toBeGreaterThanOrEqual(3);
    expect(seed.uncategorized.every((r) => r.category === null)).toBe(true);
    expect(seed.reviews.length).toBeGreaterThanOrEqual(3);
    for (const r of seed.reviews) {
      expect(CATEGORIES).toContain(r.suggested);
      expect(r.confidence).toBeLessThan(0.7); // below the review threshold, like the categorize guardrail leaves them
    }
    // Every category used is one the dashboard knows.
    for (const r of seed.transactions) expect(CATEGORIES).toContain(r.category!);
  });

  test('balances, snapshots and the goal are derived from the rows (NN-09)', () => {
    const all = everyRow.map((r) => ({ ...r }));
    for (const a of DEMO_ACCOUNTS) {
      const sum = all.filter((r) => r.account === a.key).reduce((s, r) => s + r.amount, 0);
      const expected = a.type === 'liability' ? a.opening - sum : a.opening + sum;
      expect(seed.balances[a.key]).toBeCloseTo(expected, 2);
      const todays = seed.snapshots.find((s) => s.account === a.key && s.date === seed.today);
      expect(todays?.balance).toBeCloseTo(expected, 2);
    }
    expect(seed.goal.currentAmount).toBe(seed.balances.savings);
    // Transfers between own accounts net to zero: money moved is never income or spending.
    const transfers = seed.transactions.filter((r) => r.category === 'Transfer').reduce((s, r) => s + r.amount, 0);
    expect(transfers).toBeCloseTo(0, 2);
  });

  test('works on the first of a month and at year end', () => {
    for (const d of ['2026-11-01', '2026-12-31', '2027-01-01']) {
      const s = buildDemoSeed(at(d));
      expect(s.transactions.every((r) => r.date <= d)).toBe(true);
      expect(Math.abs(new Date(`${d}T00:00:00Z`).getTime() - new Date(`${s.transactions[0].date}T00:00:00Z`).getTime()) / DAY).toBeLessThanOrEqual(183);
    }
  });
});

describe('the demo seed script', () => {
  const source = readFileSync(SCRIPT, 'utf8');

  test('imports the real-HOME guard first, before any app module (source guard)', () => {
    expect(source.match(/^import .*$/m)?.[0]).toContain("from '../webmcp-live-seed-guard.js'");
    expect(source).toContain('already has transactions; delete the scratch HOME and rerun.');
  });

  // The seed guard (scripts/webmcp-live-seed-guard.ts) accepts only a HOME under /private/tmp. Windows has no such
  // root and its homedir() ignores HOME, so the script refuses there by design; a Linux runner that cannot create
  // /private is skipped by the catch.
  let home: string | null = null;
  if (process.platform !== 'win32') {
    try {
      mkdirSync('/private/tmp', { recursive: true });
      home = mkdtempSync('/private/tmp/demo-seed-test-');
    } catch {
      home = null;
    }
  }
  const run = home ? test : test.skip;
  const runSeed = async (homeEnv: string) => {
    const proc = Bun.spawn(['bun', 'run', SCRIPT], { cwd: ROOT, env: { ...process.env, HOME: homeEnv }, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, stdout, stderr };
  };

  run('seeds accounts, linked rows, reviews, budgets and a goal; refuses a second run and a non-scratch HOME', async () => {
    try {
      const first = await runSeed(home!);
      expect(first.code, first.stderr).toBe(0);
      const db = new Database(join(home!, '.openaccountant/profiles/default/data.db'), { readonly: true });
      const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
      expect(n('SELECT COUNT(*) AS n FROM accounts')).toBe(3);
      // Every row is linked to an account, so the Account column is never "--".
      expect(n('SELECT COUNT(*) AS n FROM transactions WHERE account_id IS NULL')).toBe(0);
      expect(n("SELECT COUNT(*) AS n FROM transactions WHERE description NOT LIKE 'FAKE % (dummy)'")).toBe(0);
      expect(n("SELECT COUNT(*) AS n FROM categorization_reviews WHERE status = 'pending'")).toBeGreaterThanOrEqual(3);
      expect(n('SELECT COUNT(*) AS n FROM transactions WHERE category IS NULL')).toBeGreaterThanOrEqual(6);
      expect(n('SELECT COUNT(*) AS n FROM budgets')).toBeGreaterThanOrEqual(1);
      expect(n('SELECT COUNT(*) AS n FROM goals WHERE account_id IS NOT NULL')).toBe(1);
      expect(n('SELECT COUNT(*) AS n FROM balance_snapshots')).toBeGreaterThanOrEqual(18);
      db.close();

      const second = await runSeed(home!);
      expect(second.code).toBe(1);
      expect(second.stderr).toContain('already has transactions');

      const notScratchHome = mkdtempSync('/private/var/tmp/oa-not-scratch-home-');
      try {
        const notScratch = await runSeed(notScratchHome);
        expect(notScratch.code).toBe(1);
        expect(notScratch.stderr).toContain('Refusing to seed');
        expect(existsSync(join(notScratchHome, '.openaccountant'))).toBe(false);
      } finally {
        rmSync(notScratchHome, { recursive: true, force: true });
      }
    } finally {
      rmSync(home!, { recursive: true, force: true });
    }
  }, 60_000);
});
