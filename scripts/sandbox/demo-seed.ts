#!/usr/bin/env bun
/**
 * Seed a THROWAWAY profile with the demo story (scripts/sandbox/demo-seed-data.ts) for `bun run demo:up`.
 *
 *   HOME=/private/tmp/claude-501/wilson-sandbox/demo bun run scripts/sandbox/demo-seed.ts
 *
 * Opens the default profile through the app's own code path (setActiveProfile + initDatabase, so migrations run) and
 * inserts obviously fake rows. Refuses to run unless HOME is a scratch dir under /private/tmp/ (the same guard as
 * scripts/webmcp-live-seed.ts), and refuses a profile that already has transactions.
 */
// Must stay the first import: it refuses a non-scratch HOME before any app module loads.
import { home } from '../webmcp-live-seed-guard.js';
import { chmodSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { setActiveProfile, DEFAULT_PROFILE } from '../../src/profile/index.js';
import { initDatabase } from '../../src/db/database.js';
import { insertAccount, insertBalanceSnapshot } from '../../src/db/net-worth-queries.js';
import { DEMO_BANK, DEMO_SOURCE_FILE, buildDemoSeed, type DemoAccountKey } from '../../src/sandbox/demo-seed-data.js';

// Keychain guard (see webmcp-live-seed.ts): a failing `security` shim first on PATH keeps the real keychain untouched.
const shimDir = join(home, '.webmcp-live-bin');
mkdirSync(shimDir, { recursive: true });
writeFileSync(join(shimDir, 'security'), '#!/bin/sh\nexit 44\n');
chmodSync(join(shimDir, 'security'), 0o755);
process.env.PATH = `${shimDir}:${process.env.PATH ?? ''}`;

const paths = setActiveProfile(DEFAULT_PROFILE);
const db = initDatabase();
const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
if (count('transactions') > 0) {
  console.error(`Profile at ${paths.database} already has transactions; delete the scratch HOME and rerun.`);
  process.exit(1);
}

const seed = buildDemoSeed();

const write = db.transaction(() => {
  const ids = {} as Record<DemoAccountKey, number>;
  for (const a of seed.accounts) {
    ids[a.key] = insertAccount(db, {
      name: a.name,
      account_type: a.type,
      account_subtype: a.subtype,
      institution: DEMO_BANK,
      account_number_last4: a.last4,
      current_balance: seed.balances[a.key],
      notes: 'Dummy account for the demo sandbox',
    });
  }
  for (const s of seed.snapshots) insertBalanceSnapshot(db, { account_id: ids[s.account], balance: s.balance, snapshot_date: s.date, source: DEMO_SOURCE_FILE });

  const last4 = Object.fromEntries(seed.accounts.map((a) => [a.key, a.last4]));
  const names = Object.fromEntries(seed.accounts.map((a) => [a.key, a.name]));
  const insertTxn = db.prepare(
    `INSERT INTO transactions (date, description, amount, category, category_confidence, user_verified, source_file, bank, account_last4, account_name, account_id)
     VALUES (@date, @desc, @amount, @cat, @conf, @verified, '${DEMO_SOURCE_FILE}', '${DEMO_BANK}', @last4, @acctName, @acctId)`,
  );
  const txnParams = (r: { date: string; description: string; amount: number; category: string | null; account: DemoAccountKey }) => ({
    date: r.date,
    desc: r.description,
    amount: r.amount,
    cat: r.category,
    conf: r.category ? 0.95 : null,
    verified: r.category ? 1 : 0,
    last4: last4[r.account],
    acctName: names[r.account],
    acctId: ids[r.account],
  });
  for (const r of seed.transactions) insertTxn.run(txnParams(r));
  for (const r of seed.uncategorized) insertTxn.run(txnParams(r));

  const insertReview = db.prepare(
    `INSERT INTO categorization_reviews (transaction_id, suggested_category, confidence, status) VALUES (@tid, @cat, @conf, 'pending')`,
  );
  for (const r of seed.reviews) {
    const res = insertTxn.run(txnParams({ ...r, category: null }));
    insertReview.run({ tid: Number(res.lastInsertRowid), cat: r.suggested, conf: r.confidence });
  }

  const insertBudget = db.prepare(`INSERT OR REPLACE INTO budgets (category, monthly_limit) VALUES (@cat, @lim)`);
  for (const b of seed.budgets) insertBudget.run({ cat: b.category, lim: b.monthlyLimit });

  db.prepare(
    `INSERT INTO goals (title, goal_type, target_amount, current_amount, target_date, account_id, status, notes)
     VALUES (@title, 'financial', @target, @current, @td, @acct, 'active', @notes)`,
  ).run({
    title: seed.goal.title,
    target: seed.goal.targetAmount,
    current: seed.goal.currentAmount,
    td: seed.goal.targetDate,
    acct: ids[seed.goal.account],
    notes: seed.goal.notes,
  });
});
write();

console.log(`Seeded the demo story into ${paths.database} (today = ${seed.today})`);
for (const t of ['accounts', 'balance_snapshots', 'transactions', 'categorization_reviews', 'budgets', 'goals']) console.log(`  ${t}: ${count(t)}`);
console.log(`  uncategorized: ${(db.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE category IS NULL`).get() as { n: number }).n}`);
db.close();
