/**
 * The demo story's rows, as plain data (pure, unit-tested; no DB, no app imports). scripts/sandbox/demo-seed.ts writes
 * them into a throwaway profile for `bun run demo:up`.
 *
 * Everything is obviously fake ("FAKE … (dummy)") and every date is relative to `today`, so the demo always looks
 * current. Nothing is random: the same `today` gives the same rows. Balances, snapshots and the goal's progress are
 * DERIVED from the transactions, never typed in, so every figure on screen traces back to a seeded row (NN-09).
 *
 * The story: one person, three accounts (checking, savings, a credit card), six months of pay, rent, groceries,
 * dining and subscriptions; three budgets and an emergency-fund goal; a few rows nobody categorized yet and a few
 * low-confidence suggestions waiting in Review.
 */

export const DEMO_SOURCE_FILE = 'demo-seed';
export const DEMO_BANK = 'Fake Bank (dummy)';
export const DEMO_MONTHS = 6;

export type DemoAccountKey = 'checking' | 'savings' | 'card';

export interface DemoAccount {
  key: DemoAccountKey;
  name: string;
  type: 'asset' | 'liability';
  subtype: 'checking' | 'savings' | 'credit_card';
  last4: string;
  /** Balance before the first seeded row. For the card: amount owed (liabilities are stored positive). */
  opening: number;
}

export interface DemoTransaction {
  date: string;
  description: string;
  /** Negative = money out of the account, positive = money in (on the card, a payment). */
  amount: number;
  /** null = nobody has categorized it yet. */
  category: string | null;
  account: DemoAccountKey;
}

export interface DemoReview {
  date: string;
  description: string;
  amount: number;
  account: DemoAccountKey;
  suggested: string;
  confidence: number;
}

export interface DemoSnapshot {
  account: DemoAccountKey;
  date: string;
  balance: number;
}

export interface DemoSeed {
  today: string;
  accounts: DemoAccount[];
  transactions: DemoTransaction[];
  uncategorized: DemoTransaction[];
  reviews: DemoReview[];
  budgets: { category: string; monthlyLimit: number }[];
  goal: { title: string; targetAmount: number; currentAmount: number; targetDate: string; account: DemoAccountKey; notes: string };
  /** Month-end balance per account, plus today's, all derived from the rows. */
  snapshots: DemoSnapshot[];
  /** Current balance per account, derived from the rows. */
  balances: Record<DemoAccountKey, number>;
}

export const DEMO_ACCOUNTS: DemoAccount[] = [
  { key: 'checking', name: 'FAKE Everyday Checking (dummy)', type: 'asset', subtype: 'checking', last4: '0001', opening: 2400 },
  { key: 'savings', name: 'FAKE Rainy Day Savings (dummy)', type: 'asset', subtype: 'savings', last4: '0002', opening: 1800 },
  { key: 'card', name: 'FAKE Rewards Card (dummy)', type: 'liability', subtype: 'credit_card', last4: '0003', opening: 0 },
];

const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Midnight UTC of the given calendar day, so date math never trips over DST. */
function utcDay(d: Date): number {
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}
const isoUtc = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A small deterministic wobble in [0, 1) so repeated charges are not all identical. */
function wobble(i: number, salt: number): number {
  const x = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

export function buildDemoSeed(now: Date = new Date()): DemoSeed {
  const todayMs = utcDay(now);
  const today = isoUtc(todayMs);
  const horizon = todayMs - 182 * DAY; // ~6 months of history
  const tx: DemoTransaction[] = [];
  const push = (ms: number, description: string, amount: number, category: string | null, account: DemoAccountKey) => {
    if (ms <= todayMs && ms >= horizon) tx.push({ date: isoUtc(ms), description, amount: round2(amount), category, account });
  };

  // Every-N-days patterns, counted back from today.
  const every = (n: number, offset: number, fn: (ms: number, i: number) => void) => {
    for (let i = 0, d = offset; d <= 182; d += n, i++) fn(todayMs - d * DAY, i);
  };
  every(14, 3, (ms) => push(ms, 'FAKE Acme Payroll (dummy)', 1850, 'Income', 'checking'));
  every(6, 2, (ms, i) => push(ms, 'FAKE Greenfield Market (dummy)', -(68 + 34 * wobble(i, 1)), 'Groceries', 'checking'));
  every(15, 5, (ms) => push(ms, 'FAKE Metro Transit (dummy)', -42, 'Transport', 'checking'));
  every(4, 1, (ms, i) => push(ms, 'FAKE Corner Cafe (dummy)', -(9 + 9 * wobble(i, 2)), 'Dining', 'card'));
  every(9, 2, (ms, i) => push(ms, 'FAKE Taco Palace (dummy)', -(22 + 14 * wobble(i, 3)), 'Dining', 'card'));
  every(21, 8, (ms) => push(ms, 'FAKE Cinema Nine (dummy)', -24, 'Entertainment', 'card'));
  every(25, 11, (ms, i) => push(ms, 'FAKE Pixel Gadgets (dummy)', -(30 + 60 * wobble(i, 4)), 'Shopping', 'card'));

  // Monthly items on a fixed day of each calendar month (clamped to the month's length).
  const monthStarts: number[] = [];
  const t = new Date(todayMs);
  for (let m = DEMO_MONTHS; m >= 0; m--) monthStarts.push(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - m, 1));
  const onDay = (monthStart: number, day: number) => {
    const d = new Date(monthStart);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return monthStart + (Math.min(day, last) - 1) * DAY;
  };
  monthStarts.forEach((ms, i) => {
    push(onDay(ms, 1), 'FAKE Landlord LLC (dummy)', -1450, 'Home', 'checking');
    push(onDay(ms, 12), 'FAKE Power & Light (dummy)', -(84 + 26 * wobble(i, 5)), 'Utilities', 'checking');
    push(onDay(ms, 18), 'FAKE Fiber Internet (dummy)', -55, 'Utilities', 'checking');
    push(onDay(ms, 22), 'FAKE Renters Shield (dummy)', -18.5, 'Insurance', 'checking');
    push(onDay(ms, 7), 'FAKE StreamBox (dummy)', -15.99, 'Subscriptions', 'card');
    push(onDay(ms, 15), 'FAKE CloudDrive (dummy)', -2.99, 'Subscriptions', 'card');
    // A gym membership that started two months ago: something new for "where does the money go".
    if (i >= DEMO_MONTHS - 2) push(onDay(ms, 9), 'FAKE Gym Plus (dummy)', -39, 'Health', 'card');
    // One weekend trip three months ago: a spike the trend and heatmap can point at.
    if (i === DEMO_MONTHS - 3) {
      push(onDay(ms, 14), 'FAKE Seaside Motel (dummy)', -386, 'Travel', 'card');
      push(onDay(ms, 15), 'FAKE Pier Fish Shack (dummy)', -58.4, 'Dining', 'card');
    }
    // Moving money between your own accounts is a Transfer, never spending or income.
    push(onDay(ms, 4), 'FAKE Transfer to Savings (dummy)', -400, 'Transfer', 'checking');
    push(onDay(ms, 4), 'FAKE Transfer from Checking (dummy)', 400, 'Transfer', 'savings');
    push(onDay(ms, 28), 'FAKE Savings Interest (dummy)', 2 + 1.5 * wobble(i, 6), 'Income', 'savings');
  });

  // The card is paid in full on the 20th for everything charged the month before (derived, not typed in).
  for (let i = 1; i < monthStarts.length; i++) {
    const prevStart = isoUtc(monthStarts[i - 1]);
    const prevEnd = isoUtc(monthStarts[i] - DAY);
    const charged = tx
      .filter((r) => r.account === 'card' && r.amount < 0 && r.date >= prevStart && r.date <= prevEnd)
      .reduce((s, r) => s - r.amount, 0);
    if (charged <= 0) continue;
    const payDay = onDay(monthStarts[i], 20);
    push(payDay, 'FAKE Rewards Card Payment (dummy)', -charged, 'Transfer', 'checking');
    push(payDay, 'FAKE Payment Thank You (dummy)', charged, 'Transfer', 'card');
  }

  // Rows nobody categorized yet (no suggestion either): work for /categorize and "fix a category".
  const uncategorized: DemoTransaction[] = [
    { date: isoUtc(todayMs - 3 * DAY), description: 'FAKE Hardware Hut (dummy)', amount: -47.25, category: null, account: 'card' },
    { date: isoUtc(todayMs - 6 * DAY), description: 'FAKE Parking Garage 7 (dummy)', amount: -12, category: null, account: 'checking' },
    { date: isoUtc(todayMs - 10 * DAY), description: 'FAKE Paper Lantern Books (dummy)', amount: -21.6, category: null, account: 'card' },
    { date: isoUtc(todayMs - 13 * DAY), description: 'FAKE Sunny Side Pharmacy (dummy)', amount: -16.4, category: null, account: 'checking' },
  ];

  // Low-confidence suggestions waiting for a person in Review (#84: the row itself stays uncategorized).
  const reviews: DemoReview[] = [
    { date: isoUtc(todayMs - 2 * DAY), description: 'FAKE Noodle House (dummy)', amount: -31.4, account: 'card', suggested: 'Dining', confidence: 0.55 },
    { date: isoUtc(todayMs - 5 * DAY), description: 'FAKE Gadget Outlet (dummy)', amount: -64.9, account: 'card', suggested: 'Shopping', confidence: 0.48 },
    { date: isoUtc(todayMs - 8 * DAY), description: 'FAKE Ride Share Co (dummy)', amount: -18.75, account: 'checking', suggested: 'Transport', confidence: 0.61 },
    { date: isoUtc(todayMs - 9 * DAY), description: 'FAKE Mystery Vendor 42 (dummy)', amount: -18, account: 'checking', suggested: 'Other', confidence: 0.35 },
  ];

  tx.sort((a, b) => a.date.localeCompare(b.date) || a.description.localeCompare(b.description));
  const all = [...tx, ...uncategorized, ...reviews.map(({ date, description, amount, account }) => ({ date, description, amount, category: null, account }))];

  // Balances: opening + every row up to the date. The card's balance is what is owed, so its sign flips.
  const balanceAt = (key: DemoAccountKey, date: string) => {
    const acct = DEMO_ACCOUNTS.find((a) => a.key === key)!;
    const sum = all.filter((r) => r.account === key && r.date <= date).reduce((s, r) => s + r.amount, 0);
    return round2(acct.type === 'liability' ? acct.opening - sum : acct.opening + sum);
  };
  const snapshotDates = monthStarts.slice(1).map((ms) => isoUtc(ms - DAY)).filter((d) => d >= isoUtc(horizon));
  snapshotDates.push(today);
  const snapshots: DemoSnapshot[] = [];
  for (const a of DEMO_ACCOUNTS) for (const date of snapshotDates) snapshots.push({ account: a.key, date, balance: balanceAt(a.key, date) });
  const balances = Object.fromEntries(DEMO_ACCOUNTS.map((a) => [a.key, balanceAt(a.key, today)])) as Record<DemoAccountKey, number>;

  return {
    today,
    accounts: DEMO_ACCOUNTS,
    transactions: tx,
    uncategorized,
    reviews,
    budgets: [
      { category: 'Dining', monthlyLimit: 250 },
      { category: 'Groceries', monthlyLimit: 450 },
      { category: 'Entertainment', monthlyLimit: 60 },
    ],
    goal: {
      title: 'FAKE Emergency Fund (dummy)',
      targetAmount: 6000,
      // Progress is the savings account's balance, so the goal and the Accounts tab agree.
      currentAmount: balances.savings,
      targetDate: isoUtc(todayMs + 300 * DAY),
      account: 'savings',
      notes: 'Dummy goal for the demo sandbox',
    },
    snapshots,
    balances,
  };
}
