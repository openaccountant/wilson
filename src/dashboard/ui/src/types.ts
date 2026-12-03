/** Shared API response types for the Wilson dashboard. */

import type { LocalHandoffV1 } from '../../local-handoff-format.js';

export interface Transaction {
  id: number;
  date: string;
  description: string;
  merchant_name: string | null;
  amount: number;
  category: string | null;
  category_detailed: string | null;
  /** Model-assigned categorization confidence (0–1); null when the category came from the bank/import. */
  category_confidence: number | null;
  /** SQLite 0/1 flag: the user has personally verified the category. */
  user_verified: number;
  account_id: number | null;
  account_name: string | null;
  entity_id: number | null;
  pending: boolean;
}

// Mirrors AccountRow in src/db/net-worth-queries.ts — the GET /api/accounts wire format.
// Field names must match the API exactly; pinned by wire-contract tests in
// src/__tests__/dashboard-server.test.ts.
export type AccountType = 'asset' | 'liability';

export interface Account {
  id: number;
  name: string;
  account_type: AccountType;
  account_subtype: string;
  institution: string | null;
  account_number_last4: string | null;
  current_balance: number;
  currency: string;
  is_active: number;
  notes: string | null;
  plaid_account_id: string | null;
  // Added by the entities migration (ALTER TABLE accounts ADD COLUMN entity_id);
  // always present on the wire, declared optional because the server-side
  // AccountRow declaration predates the column.
  entity_id?: number | null;
  created_at: string;
  updated_at: string;
}

export interface PnlSummary {
  income: number;
  expenses: number;
  net: number;
}

export interface CategoryBreakdown {
  category: string;
  total: number;
  count: number;
  percent: number;
}

export interface BudgetItem {
  category: string;
  budget: number;
  spent: number;
  remaining: number;
  percent: number;
}

export interface Alert {
  type: 'critical' | 'warning' | 'info';
  message: string;
}

// Matches GET /api/daily-spending response
export interface DailySpendingRow {
  date: string;
  spending: number;
  count: number;
}

// Matches GET /api/streak response
export interface StreakData {
  current: number;
  longest: number;
  dailyBudget: number;
}

// Matches GET /api/weekly-summary response
export interface WeekCategorySpending {
  category: string;
  total: number;
}

export interface WeekData {
  total: number;
  byCategory: WeekCategorySpending[];
  topMerchant: string | null;
}

export interface WeeklySummaryData {
  thisWeek: WeekData;
  lastWeek: WeekData;
  change: { amount: number; percent: number };
}

// Matches GET /api/budget-countdown response
export interface BudgetCountdownItem {
  category: string;
  limit: number;
  spent: number;
  remaining: number;
  daysLeft: number;
  perDay: number;
}

// Matches GET /api/savings response (existing endpoint)
export interface SavingsPoint {
  month: string;
  income: number;
  expenses: number;
  savings: number;
  savingsRate: number;
}

// Matches GET /api/cashflow/monthly response (MonthlyCashflowRow in src/db/queries.ts).
// Complete calendar months only — the current partial month is never included.
export interface MonthlyCashflowRow {
  month: string;
  income: number;
  expenses: number;
}

// Matches GET /api/summary response (existing endpoint)
export interface SpendingSummaryItem {
  category: string;
  total: number;
  count: number;
}

// Matches GET /api/reviews (PendingReviewRow in src/db/categorization-review-queries.ts)
export interface ReviewQueueItem {
  review_id: number;
  transaction_id: number;
  suggested_category: string;
  confidence: number;
  suggested_at: string;
  date: string;
  description: string;
  merchant_name: string | null;
  amount: number;
  current_category: string | null;
}

// Matches GET /api/reviews/status (ReviewQueueStatus in src/db/categorization-review-queries.ts)
export interface ReviewQueueStatus {
  pending: number;
  uncategorized: number;
  transactions: number;
  uncategorizedFrom: string | null;
  uncategorizedTo: string | null;
}

// Matches GET /api/pnl response (existing endpoint)
export interface PnlResponse {
  totalIncome: number;
  totalExpenses: number;
  netProfitLoss: number;
  incomeByCategory: { category: string; total: number }[];
  expensesByCategory: { category: string; total: number }[];
}

// Matches GET /api/budgets response (existing endpoint)
export interface BudgetVsActualRow {
  category: string;
  monthly_limit: number;
  /** monthly_limit × months in the requested range (what percent_used compares against). */
  limit?: number;
  /** Budget months in the requested range, prorated by day (2 days of a 31-day month → 2/31). */
  months?: number;
  actual: number;
  remaining: number;
  percent_used: number;
  over: boolean;
}

// Matches GET /api/alerts response (existing endpoint)
export interface AlertItem {
  severity: string;
  message: string;
  category?: string;
}

// Matches GET /api/net-worth response (NetWorthSummary in src/db/net-worth-queries.ts)
export interface NetWorthResponse {
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
  assetsBySubtype: { subtype: string; total: number; count: number }[];
  liabilitiesBySubtype: { subtype: string; total: number; count: number }[];
  accounts: Account[];
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp?: string;
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: string;
  messages: ChatMessage[];
}

export interface ChatSessionRow {
  id: string;
  started_at: string;
  title: string | null;
}

export interface ChatHistoryRow {
  id: number;
  query: string;
  answer: string;
  summary: string | null;
  session_id: string;
  created_at: string;
}

export interface ChatResponse {
  answer: string;
  sessionId: string | null;
  /** True only when the server agent's model runs on this machine (a local provider). Absent = unknown = treated as cloud. */
  serverModelLocal?: boolean;
  /** Display name of the cloud provider the server model routes to; null when local or unknown. */
  serverProvider?: string | null;
  /** Host of the other machine a LAN runtime (Ollama via OLLAMA_BASE_URL) answered on; null otherwise. Still not local. */
  serverHost?: string | null;
  /** True when the turn failed (model unreachable, deadline, no answer): `answer` is the error text and the bubble gets no provenance badge (#177). */
  failed?: boolean;
  /** True when the Agent access switch is off: the turn was not run and `answer` says so (src/dashboard/chat.ts). */
  agentAccessOff?: boolean;
}

// "@" mention wire format for POST /api/chat (validated + re-resolved from the
// DB server-side in src/dashboard/mentions.ts). Max 10 per message.
export type MentionType = 'account' | 'category' | 'merchant' | 'goal' | 'entity';

export interface Mention {
  type: MentionType;
  /** DB id — required for every type except merchant. */
  id?: number;
  /** Merchant raw key (TRIM(merchant_name) or description from /api/merchants) — matched exactly server-side. */
  key?: string;
  /** ≤ 120 chars; display only — the server uses DB labels. */
  label: string;
}

export interface ChatRequest {
  query: string;
  sessionId?: string;
  /** The tab shows an empty conversation (first message, or "+ New Chat"): the server starts a new one too. */
  newSession?: true;
  mentions?: Mention[];
  /**
   * On-device browser-subagent notes for the server agent (specs/browser-subagent.md
   * section 8). Optional; the server validates, re-executes and frames it as untrusted.
   */
  localHandoff?: LocalHandoffV1;
}

// Matches GET /api/skills
export interface SkillListItem {
  name: string;
  description: string;
  tier: 'free' | 'paid';
  source: string;
}

// Matches GET /api/merchants?q=&limit=
export interface MerchantListItem {
  label: string;
  n: number;
  last: string;
}

// Matches GET /api/categories (CategoryRow in src/db/queries.ts)
export interface CategoryListItem {
  id: number;
  name: string;
  slug: string;
  parent_id: number | null;
  description: string | null;
}

// Matches GET /api/budgets/limits (BudgetRow in src/db/queries.ts)
export interface BudgetLimitRow {
  id: number;
  category: string;
  monthly_limit: number;
}

export interface LogRow {
  ts: string;
  level: string;
  msg: string;
  data?: unknown;
}

export interface TraceRow {
  id: string;
  model: string;
  provider: string;
  promptLength: number;
  responseLength: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  status: string;
  error: string | null;
  timestamp: string;
}

export interface TraceStats {
  totalCalls: number;
  successfulCalls: number;
  errorCalls: number;
  totalTokens: number;
  totalDurationMs: number;
  avgDurationMs: number;
  byModel: Record<string, { calls: number; tokens: number; avgMs: number }>;
}

export interface InteractionRow {
  id: number;
  run_id: string;
  sequence_num: number;
  call_type: string;
  model: string;
  provider: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  duration_ms: number;
  status: string;
  created_at: string;
  /** The current human rating (one row per interaction; older versions are history). */
  rating: number | null;
  preference: string | null;
  /** `dashboard_agent_present` when the current human label was made while an agent had live access. */
  annotation_via?: string | null;
  /** The newest judge row still in play, or null. */
  judge_status?: 'proposed' | 'accepted' | 'rejected' | null;
}

/** A judge's proposal as `GET /api/judgements` and the interaction detail return it. */
export interface JudgementRow {
  id: number;
  interaction_id: number;
  rating: number | null;
  preference: string | null;
  tags: string[];
  /** Agent-written. Render as plain text with links removed. */
  rationale: string | null;
  criteria: Record<string, number> | null;
  /** Declared by the agent: cannot be verified. */
  judge_model: string | null;
  rubric_version: string | null;
  created_via: string;
  version: number;
  status: 'proposed' | 'accepted' | 'rejected' | 'superseded';
  annotated_at: string;
  reviewed_at: string | null;
  /** A person reviewed it while an agent had live access. */
  review_agent_present?: boolean;
  /** Present in the queue only: the current human rating for the same interaction. */
  human_rating?: number | null;
}

export interface JudgementList {
  judgements: JudgementRow[];
  total: number;
  nextCursor?: string;
  agreement: { n: number; within1Pct: number | null };
}

/** One version of a human annotation, from the interaction detail's `history`. */
export interface AnnotationVersion {
  id: number;
  rating: number | null;
  preference: string | null;
  pair_id: string | null;
  notes: string | null;
  version: number;
  status: string;
  created_via: string;
  annotated_at: string;
}

export interface AnnotationStats {
  total: number;
  annotated: number;
  ratingCounts: { rating: number; count: number }[];
  /** Complete DPO pairs (both sides qualify), as the export counts them. */
  dpoPairs: number;
  /** Runs, i.e. SFT lines the default export emits. */
  sftReady: number;
  judge?: { proposed: number; accepted: number; rejected: number };
  agreement?: { n: number; within1Pct: number | null };
  /** Runs and pairs the default export leaves out because their prompt carries an on-device handoff block. */
  handoffExcluded?: { sft: number; dpo: number };
}

// Matches GET /api/net-worth/trend response (NetWorthTrendPoint in src/db/net-worth-queries.ts)
export interface NetWorthTrendPoint {
  date: string;
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
}

/** A row of `GET /api/categories` (the categories table, raw). */
export interface CategoryRow {
  id: number;
  name: string;
  is_system: number;
  sort_order: number;
}

/** A row of `GET /api/budgets/limits` (the budgets table, raw). */
export interface BudgetLimitRow {
  id: number;
  category: string;
  monthly_limit: number;
}

export interface DateRange {
  startDate: string;
  endDate: string;
}

// Matches GET /api/transactions/search response
export interface SemanticSearchMatch extends Transaction {
  /** Cosine similarity in [-1, 1] (both vectors L2-normalized). */
  score: number;
}

export interface SemanticSearchResponse {
  results: SemanticSearchMatch[];
  /** Transactions that have an embedding for the model. */
  indexed: number;
  /** Total transaction count. */
  total: number;
  model: string;
  /** False when the embedding model is not downloaded yet (search did not run). */
  modelReady: boolean;
}

export interface Entity {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  color: string;
  is_default: number;
}

export interface Goal {
  id: number;
  title: string;
  goal_type: 'financial' | 'behavioral';
  target_amount: number | null;
  target_percent: number | null;
  income_period: string | null;
  current_amount: number;
  target_date: string | null;
  category: string | null;
  account_id: number | null;
  status: 'active' | 'completed' | 'paused' | 'abandoned';
  notes: string | null;
  created_at: string;
  updated_at: string;
  effective_target?: number | null;
  period_income?: number | null;
}

export interface GoalSnapshot {
  id: number;
  goal_id: number;
  amount: number;
  resolved_target?: number | null;
  snapshot_date: string;
  created_at: string;
}

export interface Memory {
  id: number;
  memory_type: 'context' | 'insight' | 'advice';
  content: string;
  category: string | null;
  source_query: string | null;
  expires_at: string | null;
  is_active: number;
  created_at: string;
}

// Matches GET /api/models response (see src/model/task-models.ts)
export type TaskExecution = 'local' | 'server';
/** Ollama rows only: is the model installed? (#189) */
export type ModelAvailability = 'installed' | 'not-installed' | 'unreachable';

export interface ModelTaskRow {
  task: 'chat' | 'categorization' | 'entity-classification' | 'embeddings';
  label: string;
  inUse: boolean;
  model: string | null;
  modelName: string | null;
  provider: string | null;
  providerName: string | null;
  execution: TaskExecution | null;
  webgpu: boolean;
  assignment: 'default' | 'override';
  note: string | null;
  /** Null when not checked (non-Ollama rows, not in use). */
  availability: ModelAvailability | null;
}

// One catalog entry an admin can pin to a task (POST /api/models)
export interface CatalogModel {
  id: string;
  displayName: string;
  provider: string;
  providerName: string;
  isLocal: boolean;
  cached: boolean;
  /** False when `cached` couldn't be checked (Ollama didn't answer); absent from older servers. */
  installKnown?: boolean;
  downloadSize: string | null;
}

// Matches GET /api/models response (see src/model/task-models.ts)
export interface ModelsPanel {
  tasks: ModelTaskRow[];
  catalog: CatalogModel[];
}

// Matches GET /api/coverage response (CoverageResult in src/db/overview-sql.ts):
// months that have ANY imported transactions, unfiltered.
export interface CoverageResponse {
  start: string | null;
  end: string | null;
  months: string[];
}

// ── Spending drill (GET /api/spending/breakdown, GET /api/spending/series) ──
// Matches SpendingBreakdownResult / SpendingSeriesResult in
// src/db/spending-drill-sql.ts (both endpoints are mirrored). All amounts are
// POSITIVE spend under the dashboard spend rules. A bad param answers
// 400 { error } online and offline alike.

export type SpendingBreakdownBy = 'category' | 'merchant' | 'detailed';

export interface SpendingBreakdownRow {
  /** Group key: category label (→ cat), merchant key (→ merchant), or category_detailed ('' = none). */
  key: string;
  /** Display label (PFC detailed codes humanized; '' detail → 'No detail'). */
  label: string;
  total: number;
  count: number;
  /** Latest transaction date in the group (YYYY-MM-DD). */
  last: string;
  /** Spend in the comparison window: null = not requested or no coverage there; 0 = covered, no spend. */
  prevTotal: number | null;
}

export interface SpendingBreakdownResponse {
  /** Grouping applied: the `by` param, else 'merchant' when cat is set, else 'category'. */
  by: SpendingBreakdownBy;
  total: number;
  count: number;
  /** Distinct groups in the whole range. */
  groupCount: number;
  /** Outflows excluded as transfers & card payments (Income is not counted). */
  excludedTotal: number;
  /** Total spend in the comparison window: null = not requested or no coverage there. */
  prevTotal: number | null;
  rows: SpendingBreakdownRow[];
  /** Spend of the groups ranked after this page (offset + limit onward). */
  otherTotal: number;
  /** Number of groups ranked after this page. */
  otherCount: number;
  /** Transactions in the groups ranked after this page. */
  otherTxnCount: number;
  /** More than one distinct non-blank category_detailed: show the by=detailed toggle. */
  hasDetailed: boolean;
}

export interface SpendingSeriesResponse {
  /** YYYY-MM, every month of the requested window. */
  periods: string[];
  /** null = month outside unfiltered coverage ('no data'); 0 = covered, no spend. */
  values: (number | null)[];
  coverageStart: string | null;
  coverageEnd: string | null;
}

// ── open-jev pre-labeler (specs/open-jev-labeler.md §9.1) ───────────────────

// Matches PRELABEL_MODEL in src/prelabel/config.ts, as served in /api/prelabel/config
export interface PrelabelPins {
  repo: string;
  dtype: 'q4f16';
  device: 'webgpu';
  temperature: number;
  templateVersion: 'prelabel-tmpl-v1';
  modelId: string;
  revision: string;
  configSha: string;
  approxDownloadBytes: number;
}

// Matches GET /api/prelabel/config (see src/prelabel/routes.ts)
export interface PrelabelConfig {
  enabled: boolean;
  profile: string;
  pins: PrelabelPins;
  labels: string[];
  labelSetVersion: string;
  marginCut: number;
  maxRowsPerRun: number;
  approxDownloadBytes: number;
}
