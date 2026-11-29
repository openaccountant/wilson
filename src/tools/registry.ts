import type { ToolDef } from '../model/types.js';
import { discoverSkills } from '../skills/index.js';
import { skillTool, SKILL_TOOL_DESCRIPTION } from './skill.js';
import { getOrchestrationTools } from '../orchestration/registry.js';
import { getCachedMcpTools } from '../mcp/adapter.js';
import { mayMutate } from './mutation.js';
import { logger } from '../utils/logger.js';


/**
 * A registered tool with its rich description for system prompt injection.
 */
export interface RegisteredTool {
  /** Tool name (must match the tool's name property) */
  name: string;
  /** The actual tool instance */
  tool: ToolDef;
  /** Rich description for system prompt (includes when to use, when not to use, etc.) */
  description: string;
}

// ============================================================================
// Tool Descriptions
// ============================================================================

const MONARCH_IMPORT_DESCRIPTION = `
**Requires Pro license.** Import transactions from Monarch Money into the local database.

## When to Use

- When the user wants to import transactions from Monarch Money
- When the user says "sync from Monarch", "import from Monarch", or "pull my Monarch transactions"
- When the user wants to connect their Monarch Money account

## When NOT to Use

- When the user wants to import from a CSV file (use csv_import instead)
- When the user is asking about already-imported transactions

## Usage Notes

- Requires MONARCH_TOKEN env var (or MONARCH_EMAIL + MONARCH_PASSWORD)
- Fetches transactions via Monarch's GraphQL API
- Supports date range filtering via startDate/endDate
- Skips pending transactions
- Deduplicates against previously imported Monarch transactions
`.trim();

const FIREFLY_IMPORT_DESCRIPTION = `
**Requires Pro license.** Import transactions from a self-hosted Firefly III instance into the local database.

## When to Use

- When the user wants to import transactions from Firefly III
- When the user says "sync from Firefly", "import from Firefly III", or "pull my Firefly transactions"
- When the user wants to connect their self-hosted Firefly III instance

## When NOT to Use

- When the user wants to import from a CSV file (use csv_import instead)
- When the user is asking about already-imported transactions

## Usage Notes

- Requires FIREFLY_API_URL and FIREFLY_API_TOKEN env vars
- Fetches transactions via Firefly III REST API (v1)
- Supports date range filtering via startDate/endDate
- Transfers are skipped by default (use includeTransfers to include them)
- Deduplicates by external_id and composite key (date|description|amount)
- Skips reconciliation and opening balance entries
`.trim();

const CSV_IMPORT_DESCRIPTION = `
Import transactions from a CSV file into the local database.

## When to Use

- When the user wants to import bank or credit card statements
- When the user provides a CSV file path for transaction data
- When the user says "import", "load", or "add" transactions from a file

## When NOT to Use

- When the user is asking about already-imported transactions
- When the user wants to export or download data

## Usage Notes

- Accepts standard bank/credit card CSV formats (date, description, amount)
- Automatically detects column mapping for common bank formats
- Deduplicates against existing transactions in the database
- Returns count of imported vs skipped transactions
- Number format (1,234.56 vs 1.234,56) and date order (month-first vs day-first) are detected per file
- If a file is refused because its dates could be read either way (e.g. 03/04/2026), do NOT guess: ask the user whether the file is month-first or day-first, then call again with dateOrder ('mdy' or 'dmy')
- Relay any warnings in the result to the user
`.trim();

const CATEGORIZE_DESCRIPTION = `
Categorize transactions using AI-powered classification.

## When to Use

- When the user wants to categorize uncategorized transactions
- When the user asks to "organize", "label", or "sort" their spending
- After importing new transactions that need categorization
- When the user wants to recategorize transactions

## When NOT to Use

- When transactions are already categorized and user hasn't asked to recategorize
- When the user is just querying existing data

## Usage Notes

- Call ONCE with the full batch — it handles multiple transactions internally
- Suggestions below the confidence threshold (default 0.7; setting "categorizationConfidenceThreshold")
  are NOT applied to transactions — they are routed to the persistent review queue
  (categorization_reviews table) and reported as "routed for human review"
- Uses local LLM (Ollama) for privacy-first categorization
- Categories include: Groceries, Dining, Transport, Housing, Utilities, Entertainment, Shopping, Health, Travel, Income, Transfer, and more
- This is a bulk operation that requires user approval before execution
`.trim();

const TRANSACTION_SEARCH_DESCRIPTION = `
Search and filter transactions in the local database.

## When to Use

- When the user asks about specific transactions ("show me all Amazon charges")
- When the user wants to find transactions by merchant, category, date range, or amount
- When the user asks "what did I spend on..." or "how many times did I..."
- When looking up individual charges or patterns

## When NOT to Use

- When the user wants aggregate summaries (use spending_summary instead)
- When the user wants to detect anomalies (use anomaly_detect instead)

## Usage Notes

- Supports filtering by: merchant name, category, date range, amount range, description keywords
- Returns individual transaction records with full details
- Results are sorted by date (most recent first) by default
- Use natural language queries — the tool parses intent from the query
`.trim();

const SPENDING_SUMMARY_DESCRIPTION = `
Generate spending summaries and reports with breakdowns.

## When to Use

- When the user asks "how much did I spend" on something
- When the user wants a breakdown by category, merchant, or time period
- When the user asks for monthly/weekly/yearly spending reports
- When the user wants to compare spending across periods
- When the user asks "where does my money go"

## When NOT to Use

- When the user wants to find specific individual transactions (use transaction_search)
- When the user wants to detect unusual charges (use anomaly_detect)

## Usage Notes

- Supports breakdowns by: category, merchant, month, week
- Can filter by date range, category, or merchant
- Returns totals, averages, and percentage breakdowns
- Handles multiple time period comparisons (e.g., "this month vs last month")
`.trim();

const ANOMALY_DETECT_DESCRIPTION = `
Detect unusual transactions, duplicate charges, and subscription issues.

## When to Use

- When the user asks about unusual or suspicious charges
- When the user wants to find duplicate transactions
- When the user asks about subscription costs or unused subscriptions
- When the user says "anything weird" or "check for problems"
- When the user wants to audit their spending for issues

## When NOT to Use

- When the user wants normal spending summaries (use spending_summary)
- When the user is looking for specific known transactions (use transaction_search)

## Usage Notes

- Detects: unusually large charges, duplicate charges, subscription changes, unused subscriptions
- Configurable detection types via the types parameter
- Returns flagged transactions with explanations of why they were flagged
- For subscription analysis, identifies recurring charges and estimates monthly/annual cost
`.trim();

const BUDGET_SET_DESCRIPTION = `
Set or update a monthly spending budget for a category.

## When to Use

- When the user wants to set a spending limit for a category
- When the user says "set budget", "limit my spending", or "I want to spend no more than..."
- When updating an existing budget amount

## When NOT to Use

- When the user wants to check budget status (use budget_check instead)
- When the user is asking about spending without setting limits

## Usage Notes

- One budget per category — setting a new amount overwrites the old one
- Category names should match the categorization system (e.g., Dining, Groceries, Shopping)
`.trim();

const BUDGET_CHECK_DESCRIPTION = `
Compare actual spending vs budget limits for a month.

## When to Use

- When the user asks "am I over budget", "how's my budget", or "budget status"
- When the user wants to see remaining spending capacity
- When the user asks about spending relative to limits

## When NOT to Use

- When the user wants to set or change budget limits (use budget_set instead)
- When the user wants spending summaries without budget context (use spending_summary)

## Usage Notes

- Shows per-category breakdown: budget, actual, remaining, % used, over/under status
- Defaults to current month if no month specified
- Can filter to a single category
`.trim();

const EXPORT_TRANSACTIONS_DESCRIPTION = `
Export transactions to CSV or XLSX files.

## When to Use

- When the user wants to export, download, or save their transactions to a file
- When the user says "export to CSV", "save as spreadsheet", "download my transactions"
- When the user wants to share their financial data or open it in Excel/Google Sheets

## When NOT to Use

- When the user is asking about or querying transactions (use transaction_search)
- When the user wants to import data (use csv_import or monarch_import)
- When the user wants a tax / Schedule C export of flagged deductions (use tax_flag with action: export)

## Usage Notes

- Supports CSV and XLSX (Excel) formats
- Can filter by date range, category, and merchant/description
- Resolves ~ in file paths to home directory
- Exported columns: date, description, amount, category
`.trim();

const PROFIT_LOSS_DESCRIPTION = `
Generate a profit & loss report showing income vs expenses by category.

## When to Use

- When the user asks about their P&L, profit and loss, income vs expenses
- When the user says "am I making money", "what's my net income", "show my P&L"
- When the user wants to see their financial position for a period

## When NOT to Use

- When the user only wants spending breakdown without income (use spending_summary)
- When the user wants to compare two periods (use profit_diff instead)

## Usage Notes

- Shows income by category, expenses by category, and net profit/loss
- Supports month, quarter, and year periods with offset
- Positive net = profit, negative net = loss
`.trim();

const PROFIT_DIFF_DESCRIPTION = `
Compare profit & loss between two periods to identify changes.

## When to Use

- When the user wants to compare spending/income between periods
- When the user asks "how did my finances change", "month over month comparison"
- When the user wants to see what categories grew or shrank

## When NOT to Use

- When the user just wants a single period P&L (use profit_loss)
- When the user wants a simple spending comparison (use spending_summary with compareWithPrevious)

## Usage Notes

- Shows per-category deltas and percent changes
- Highlights top 3 biggest movers
- Identifies new and dropped categories
`.trim();

const CATEGORY_MANAGE_DESCRIPTION = `
Manage spending categories — add custom categories, delete custom categories, or list all.

## When to Use

- When the user wants to add a custom spending category or sub-category
- When the user says "add a category", "create a sub-category", "list categories", "delete category"
- When the user wants to see the category hierarchy

## When NOT to Use

- When the user wants to categorize transactions (use categorize instead)
- When the user wants to set a budget (use budget_set instead)

## Usage Notes

- 18 system categories are pre-seeded and cannot be deleted
- Custom categories can be nested under any existing category
- Sub-category spending rolls up into parent budgets
- Actions: add (name, optional parentName, description), delete (categoryId), list
`.trim();

const GOAL_MANAGE_DESCRIPTION = `
Manage financial and behavioral goals — add, update, track progress, list, or change status.

## When to Use

- When the user wants to set a financial goal ("save $10K for emergency fund by December")
- When the user wants to set a percentage-of-income goal ("save 10% of every paycheck")
- When the user wants to set a behavioral goal ("reduce dining to $200/month")
- When the user says "update my goal", "how are my goals", "I reached my goal"
- When tracking progress toward savings targets, debt payoff, or spending reduction

## When NOT to Use

- When the user wants to set a monthly budget (use budget_set instead)
- When the user is asking about spending or transactions without goal context

## Usage Notes

- Financial goals have a target_amount and track current_amount progress
- Financial goals use target_amount for fixed figures, or target_percent + income_period for a share of actual period income — the dollar target is computed from real income each period (a goal carries one or the other, never both)
- Behavioral goals track spending patterns relative to a category target
- Goals can be linked to accounts (e.g., savings account for emergency fund)
- Status transitions: active → completed/paused/abandoned
- Progress updates automatically record snapshots for trend tracking
`.trim();

const MEMORY_MANAGE_DESCRIPTION = `
Store and retrieve memories — context about the user, insights discovered, and advice given.

## When to Use

- When the user shares important context ("I'm self-employed", "my income varies monthly")
- When you discover a spending pattern or insight worth remembering
- When you give important financial advice that should be referenced later
- When the user asks "what do you know about me" or "what have you told me before"
- When the user says "remember that..." or "keep in mind that..."

## When NOT to Use

- For transient queries or one-off lookups
- When the information is already captured in the database (transactions, budgets, etc.)

## Usage Notes

- Memory types: context (user facts), insight (discovered patterns), advice (recommendations given)
- Memories are injected into the system prompt so the agent is always aware of them
- Expired memories are automatically pruned
- Use deactivate to remove memories that are no longer relevant
`.trim();

const ENTITY_MANAGE_DESCRIPTION = `
Manage business entities for multi-entity finance tracking.

## When to Use

- When the user wants to separate finances by business entity (personal, side hustle, LLC, etc.)
- When the user says "add an entity", "list entities", "assign transactions to my side hustle"
- When the user wants to tag transactions or accounts with a business entity

## When NOT to Use

- When the user wants to categorize transactions by spending type (use categorize instead)
- When the user wants to manage accounts (use account_manage instead)

## Usage Notes

- Every database starts with a "Personal" default entity
- Entities have a name, slug, description, and color
- Transactions and accounts can be assigned to an entity
- NULL entity_id = unassigned (works with all existing data)
- Actions: list, add (name, description?, color?), update (entityId, name?, description?, color?), delete (entityId), assign (entityId + transactionIds or accountId)
`.trim();

const ENTITY_CLASSIFY_DESCRIPTION = `
Classify unassigned transactions into business entities using AI.

## When to Use

- When the user wants to automatically assign transactions to entities (personal, business, side hustle)
- When the user says "classify transactions", "which transactions are business expenses", "sort by entity"
- After creating multiple entities and wanting to bulk-assign transactions
- When the user wants to separate personal and business spending

## When NOT to Use

- When the user wants to manually assign specific transactions (use entity_manage assign)
- When there is only one entity (nothing to classify between)
- When the user wants to categorize by spending type (use categorize instead)

## Usage Notes

- Requires at least 2 entities to classify between
- Supports dryRun mode to preview classifications before committing
- Returns confidence scores and one-sentence reasoning for each classification
- Conservative bias: when uncertain, leans personal (lower tax risk)
- confidenceThreshold (default 0.7) controls auto-assignment cutoff
- Low-confidence items are returned as reviewItems for manual decision
`.trim();

const RULE_MANAGE_DESCRIPTION = `
Manage categorization rules for automatic transaction classification.

## When to Use

- When the user wants to create rules for auto-categorizing transactions
- When the user says "always categorize X as Y", "set up a rule", "manage rules"
- When the user wants to list, add, update, or delete categorization rules

## When NOT to Use

- When the user wants to manually categorize specific transactions (use categorize)
- When the user is asking about existing categories without wanting to create rules

## Usage Notes

- Rules are matched before the LLM runs during categorization
- Supports glob patterns (e.g., "*AMAZON*") and regex
- Higher priority rules match first
- Actions: add, update, delete, list
`.trim();

const TAX_FLAG_DESCRIPTION = `
**Requires Pro license.** Track tax-deductible transactions with IRS Schedule C categories.

## When to Use

- When the user wants to flag a transaction as tax-deductible
- When the user asks about tax deductions, Schedule C, or business expenses
- When the user wants a tax summary or list of flagged deductions
- When the user wants a Schedule C export / file for taxes, tax software, or their accountant (action: export)

## When NOT to Use

- When the user is just asking about spending (use spending_summary)
- When the user wants general categorization (use categorize)

## Usage Notes

- Uses official IRS Schedule C categories (22 categories)
- Actions: flag, unflag, summary, list, export
- Summary shows total deductions by IRS category
- export writes a Schedule C file to filePath: xlsx (default) has a per-line Summary sheet plus a Transactions sheet; csv is the per-line summary only
- export filePath must end in .xlsx or .csv to match the format
`.trim();

const SAVINGS_RATE_DESCRIPTION = `
Calculate and track savings rate over time with income vs expense trend.

## When to Use

- When the user asks about their savings rate, how much they're saving
- When the user wants to see income vs expenses over time
- When the user asks about the 50/30/20 rule or savings benchmarks

## When NOT to Use

- When the user wants a P&L for a single period (use profit_loss)
- When the user wants detailed spending categories (use spending_summary)

## Usage Notes

- Shows monthly income, expenses, savings, and savings rate
- Includes 50/30/20 benchmark comparison for the latest month
- Default: last 6 months
`.trim();

const ALERT_CHECK_DESCRIPTION = `
Check for active spending alerts and warnings.

## When to Use

- When the user asks "any alerts", "anything I should know about", "check my finances"
- When the user wants to see budget warnings or unusual activity
- As part of a financial health check

## When NOT to Use

- When the user wants detailed anomaly analysis (use anomaly_detect)
- When the user is asking about a specific transaction

## Usage Notes

- Checks: budget warnings (>=80%), budget exceeded (>=100%), spending spikes (>2.5x average), new recurring charges
- All computed in real-time from existing data
- Severity levels: info, warning, critical
`.trim();

const EDIT_TRANSACTION_DESCRIPTION = `
Edit a transaction's fields (date, description, amount, category, notes).

## When to Use

- When the user wants to change a transaction's category, description, date, amount, or notes
- When the user says "change", "update", "edit", "fix", or "correct" a transaction
- When the user wants to recategorize a specific transaction manually

## When NOT to Use

- When the user wants to bulk-categorize (use categorize instead)
- When the user wants to delete a transaction (use delete_transaction)

## Usage Notes

- Requires a transaction ID — use transaction_search first to find it
- Only the specified fields are updated; others remain unchanged
`.trim();

const DELETE_TRANSACTION_DESCRIPTION = `
Delete a transaction permanently from the database.

## When to Use

- When the user wants to remove a transaction
- When the user says "delete", "remove", or "get rid of" a transaction
- When a transaction was imported in error or is a duplicate

## When NOT to Use

- When the user wants to edit a transaction (use edit_transaction)
- When the user hasn't identified which transaction to delete

## Usage Notes

- This is permanent and cannot be undone
- Requires a transaction ID — use transaction_search first to find it
- Confirm with the user before deleting
`.trim();

const GENERATE_REPORT_DESCRIPTION = `
Generate a comprehensive Markdown financial report and save to a file.

## When to Use

- When the user asks to "generate a report", "export a report", "create a financial summary"
- When the user wants a printable/shareable overview of their finances
- When the user specifies a file path for report output

## When NOT to Use

- When the user just wants to see data in the terminal (use specific query tools)
- When the user wants CSV/XLSX export (use export_transactions)

## Usage Notes

- Sections: summary, spending, budget, anomalies, savings, transactions
- Output is Markdown, suitable for viewing in any Markdown renderer
- Supports filtering by month and section selection
`.trim();

const ACCOUNT_MANAGE_DESCRIPTION = `
Add, update, remove, or list financial accounts for net worth tracking.

## When to Use

- When the user says "add my house", "track my 401k", "I have a car loan", "what accounts do I have"
- When the user wants to set up accounts for net worth tracking
- When the user mentions bank accounts, investment accounts, real estate, vehicles, or loans

## When NOT to Use

- When the user wants to import transactions (use csv_import)
- When the user is asking about transaction-level data

## Usage Notes

- Supports asset types: checking, savings, investment, real_estate, vehicle, cash, crypto
- Supports liability types: mortgage, auto_loan, student_loan, personal_loan, credit_card, heloc, medical_debt
- Remove is a soft delete (deactivate) — data is preserved
`.trim();

const BALANCE_UPDATE_DESCRIPTION = `
Update the current balance of a financial account and record a point-in-time snapshot.

## When to Use

- When the user says "my 401k is now worth $215k", "house appraised at $425k"
- When the user wants to update an account balance
- When the user provides a new balance for any tracked account

## When NOT to Use

- When the user wants to add a new account (use account_manage)
- When the user is talking about transactions, not balances

## Usage Notes

- Updates current_balance and records a snapshot for trend tracking
- Snapshots are stored per date — updating twice on the same day overwrites
`.trim();

const NET_WORTH_DESCRIPTION = `
Calculate and display net worth summary, trend over time, or full balance sheet.

## When to Use

- When the user asks "what's my net worth", "show my balance sheet", "am I building wealth"
- When the user wants to see their overall financial position
- When the user asks about assets vs liabilities

## When NOT to Use

- When the user is asking about spending or transactions (use spending_summary or transaction_search)
- When the user wants to manage individual accounts (use account_manage)

## Usage Notes

- summary: current net worth with asset/liability breakdown by subtype (Free)
- trend: monthly net worth change over N months — requires balance snapshots (Pro)
- balance_sheet: full account listing with equity calculations for financed assets (Free)
`.trim();

const MORTGAGE_MANAGE_DESCRIPTION = `
**Requires Pro license.** Manage loans and view amortization schedules, payoff simulations.

## When to Use

- When the user asks "show my mortgage schedule", "when will my loan be paid off"
- When the user says "what if I pay $200 extra per month"
- When the user wants to add or update loan details

## When NOT to Use

- When the user wants to add a liability account (use account_manage first, then mortgage_manage)
- When the user is asking about spending, not debt

## Usage Notes

- Interest rate is entered as percentage (6.5, not 0.065)
- add: creates loan record linked to a liability account, optionally links to asset
- schedule: shows full/partial amortization table
- payoff: simulates early payoff with extra monthly payments
`.trim();

const LINK_TRANSACTIONS_DESCRIPTION = `
Link unlinked transactions to an account by matching account_last4, bank, or account_name.
Can look up the target account by numeric ID or by name (use lookupName when the ID is unknown).

## When to Use

- When the user says "these Chase transactions are from my checking"
- When the user wants to associate existing transactions with a tracked account
- After importing transactions and setting up accounts
- Use lookupName (e.g., "Amex Gold") instead of accountId when the numeric ID is not known

## When NOT to Use

- When the user wants to import new transactions (use csv_import)
- When the user wants to add accounts (use account_manage)

## Usage Notes

- Only links transactions where account_id is currently NULL
- Supports dry run to preview matches before committing
- Matches on account_last4, bank name, or account_name
- If accountId is wrong or unknown, pass lookupName with the account name for automatic lookup
`.trim();

const PLAID_BALANCES_DESCRIPTION = `
**Requires Pro license.** Show current account balances for all linked bank accounts. Also updates account records and balance snapshots for net worth tracking.

## When to Use

- When the user asks "what's my balance", "how much do I have", "account balances"
- When the user wants to see their current financial position across accounts
- When checking net worth or liquidity

## When NOT to Use

- When the user wants to see transactions (use plaid_sync or transaction_search)
- When no bank accounts are linked (direct user to /connect first)

## Usage Notes

- Requires linked Plaid accounts (set up via /connect)
- Shows current and available balances for each account
- Includes account type (checking, savings, credit, etc.)
- Automatically creates/updates accounts in the net worth tracker
- Records balance snapshots for trend tracking
- Pro users without local Plaid credentials use the OA API proxy automatically
- Always call this tool when the user asks — the tool handles license and credential checks internally
`.trim();

const PLAID_RECURRING_DESCRIPTION = `
**Requires Pro license.** Show recurring transactions (subscriptions, bills, income) for linked accounts.

## When to Use

- When the user asks about subscriptions, recurring charges, or bills
- When the user says "what subscriptions do I have", "show my recurring expenses"
- When analyzing fixed vs variable spending
- When looking for subscriptions to cancel

## When NOT to Use

- When the user wants one-time transaction analysis (use spending_summary or anomaly_detect)
- When no bank accounts are linked (direct user to /connect first)

## Usage Notes

- Uses Plaid's recurring transaction detection algorithm
- Shows both inflows (recurring income) and outflows (subscriptions/bills)
- Includes frequency, amount, merchant, and active/inactive status
- Pro users without local Plaid credentials use the OA API proxy automatically
- Always call this tool when the user asks — the tool handles license and credential checks internally
`.trim();

const PLAID_SYNC_DESCRIPTION = `
**Requires Pro license.** Sync transactions from linked bank accounts via Plaid.

## When to Use

- When the user says "sync", "pull transactions", or "update from bank"
- When the user wants to import latest transactions from linked accounts
- After the user has connected a bank account with /connect

## When NOT to Use

- When the user wants to import from a CSV file (use csv_import instead)
- When no bank accounts are linked (direct user to /connect first)

## Usage Notes

- Requires linked Plaid accounts (set up via /connect)
- Uses incremental sync — only fetches new transactions since last sync
- Deduplicates against previously synced transactions via plaid_transaction_id
- Pro users without local Plaid credentials use the OA API proxy automatically
- Always call this tool when the user asks to sync — the tool handles license and credential checks internally
`.trim();

const COINBASE_SYNC_DESCRIPTION = `
**Requires Pro license.** Sync transactions from linked Coinbase crypto accounts.

## When to Use

- When the user says "sync coinbase", "pull crypto transactions", or "update from Coinbase"
- When the user wants to import latest crypto transactions from Coinbase
- After the user has connected Coinbase with /connect-coinbase

## When NOT to Use

- When the user wants to import from a CSV file (use csv_import instead)
- When no Coinbase account is linked (direct user to /connect-coinbase first)
- When the user is asking about Plaid/bank sync (use plaid_sync instead)

## Usage Notes

- Requires a linked Coinbase account (set up via /connect-coinbase)
- Deduplicates against previously synced transactions via external_id
- Only imports completed transactions
- Skips internal transfers (trade, transfer, exchange_deposit, exchange_withdrawal)
- Pro users without local Coinbase credentials use the OA API proxy automatically
- Always call this tool when the user asks to sync Coinbase — the tool handles license and credential checks internally
`.trim();

const WEB_SEARCH_DESCRIPTION = `
Search the web for current information on any topic.

## When to Use

- When the user asks about current financial news or events
- When looking up information about a merchant or service
- When the user needs general knowledge to supplement their financial data
- When verifying claims about companies, services, or financial topics

## When NOT to Use

- When the user's question can be answered from their transaction data alone
- For pure conceptual/definitional questions ("What is a budget?")

## Usage Notes

- Provide specific, well-formed search queries for best results
- Returns up to 5 results with URLs and content snippets
- Use for supplementary research when local data doesn't cover the topic
`.trim();

// ============================================================================
// Safe import helper
// ============================================================================

/**
 * Safely require a module, returning null if it doesn't exist yet.
 *
 * Takes a thunk around a literal `require('./x.js')` rather than a path: the
 * bundler only resolves a literal specifier, and a compiled binary
 * (`bun build --compile`) has no source tree to resolve a runtime path
 * against, so `require(modulePath)` there found nothing and the registry came
 * back empty. Bun allows `require` in ES modules.
 */
function safeRequire<T>(load: () => unknown): T | null {
  try {
    return load() as T;
  } catch {
    return null;
  }
}

// ============================================================================
// Registry
// ============================================================================

/**
 * Get all registered tools with their descriptions.
 * Conditionally includes tools based on environment configuration.
 *
 * @param model - The model name (needed for tools that require model-specific configuration)
 * @returns Array of registered tools
 */
export async function getToolRegistry(model: string): Promise<RegisteredTool[]> {
  const tools: RegisteredTool[] = [];

  // Always-available tools (gracefully skip if not yet implemented)

  const csvMod = safeRequire<{ csvImportTool: ToolDef }>(() => require('./import/csv-import.js'));
  if (csvMod?.csvImportTool) {
    tools.push({
      name: 'csv_import',
      tool: csvMod.csvImportTool,
      description: CSV_IMPORT_DESCRIPTION,
    });
  }

  if (process.env.MONARCH_TOKEN || (process.env.MONARCH_EMAIL && process.env.MONARCH_PASSWORD)) {
    const monarchMod = safeRequire<{ monarchImportTool: ToolDef }>(() => require('./import/monarch.js'));
    if (monarchMod?.monarchImportTool) {
      tools.push({
        name: 'monarch_import',
        tool: monarchMod.monarchImportTool,
        description: MONARCH_IMPORT_DESCRIPTION,
      });
    }
  }

  if (process.env.FIREFLY_API_URL && process.env.FIREFLY_API_TOKEN) {
    const fireflyMod = safeRequire<{ fireflyImportTool: ToolDef }>(() => require('./import/firefly.js'));
    if (fireflyMod?.fireflyImportTool) {
      tools.push({
        name: 'firefly_import',
        tool: fireflyMod.fireflyImportTool,
        description: FIREFLY_IMPORT_DESCRIPTION,
      });
    }
  }

  const catMod = safeRequire<{ categorizeTool: ToolDef }>(() => require('./categorize/categorize.js'));
  if (catMod?.categorizeTool) {
    tools.push({
      name: 'categorize',
      tool: catMod.categorizeTool,
      description: CATEGORIZE_DESCRIPTION,
    });
  }

  const catManageMod = safeRequire<{ categoryManageTool: ToolDef }>(() => require('./categorize/category-manage.js'));
  if (catManageMod?.categoryManageTool) {
    tools.push({
      name: 'category_manage',
      tool: catManageMod.categoryManageTool,
      description: CATEGORY_MANAGE_DESCRIPTION,
    });
  }

  // Goals & Memory tools (always available)
  const goalMod = safeRequire<{ goalManageTool: ToolDef }>(() => require('./goals/goal-manage.js'));
  if (goalMod?.goalManageTool) {
    tools.push({ name: 'goal_manage', tool: goalMod.goalManageTool, description: GOAL_MANAGE_DESCRIPTION });
  }

  const memoryMod = safeRequire<{ memoryManageTool: ToolDef }>(() => require('./memory/memory-manage.js'));
  if (memoryMod?.memoryManageTool) {
    tools.push({ name: 'memory_manage', tool: memoryMod.memoryManageTool, description: MEMORY_MANAGE_DESCRIPTION });
  }

  // Entity management
  const entityMod = safeRequire<{ entityManageTool: ToolDef }>(() => require('./entity/entity-manage.js'));
  if (entityMod?.entityManageTool) {
    tools.push({ name: 'entity_manage', tool: entityMod.entityManageTool, description: ENTITY_MANAGE_DESCRIPTION });
  }

  const entityClassifyMod = safeRequire<{ entityClassifyTool: ToolDef }>(() => require('./entity/entity-classify.js'));
  if (entityClassifyMod?.entityClassifyTool) {
    tools.push({ name: 'entity_classify', tool: entityClassifyMod.entityClassifyTool, description: ENTITY_CLASSIFY_DESCRIPTION });
  }

  const txnMod = safeRequire<{ transactionSearchTool: ToolDef }>(() => require('./query/transaction-search.js'));
  if (txnMod?.transactionSearchTool) {
    tools.push({
      name: 'transaction_search',
      tool: txnMod.transactionSearchTool,
      description: TRANSACTION_SEARCH_DESCRIPTION,
    });
  }

  const editTxnMod = safeRequire<{ editTransactionTool: ToolDef }>(() => require('./query/edit-transaction.js'));
  if (editTxnMod?.editTransactionTool) {
    tools.push({ name: 'edit_transaction', tool: editTxnMod.editTransactionTool, description: EDIT_TRANSACTION_DESCRIPTION });
  }

  const deleteTxnMod = safeRequire<{ deleteTransactionTool: ToolDef }>(() => require('./query/delete-transaction.js'));
  if (deleteTxnMod?.deleteTransactionTool) {
    tools.push({ name: 'delete_transaction', tool: deleteTxnMod.deleteTransactionTool, description: DELETE_TRANSACTION_DESCRIPTION });
  }

  const sumMod = safeRequire<{ spendingSummaryTool: ToolDef }>(() => require('./query/spending-summary.js'));
  if (sumMod?.spendingSummaryTool) {
    tools.push({
      name: 'spending_summary',
      tool: sumMod.spendingSummaryTool,
      description: SPENDING_SUMMARY_DESCRIPTION,
    });
  }

  const anomMod = safeRequire<{ anomalyDetectTool: ToolDef }>(() => require('./query/anomaly-detect.js'));
  if (anomMod?.anomalyDetectTool) {
    tools.push({
      name: 'anomaly_detect',
      tool: anomMod.anomalyDetectTool,
      description: ANOMALY_DETECT_DESCRIPTION,
    });
  }

  const exportMod = safeRequire<{ exportTransactionsTool: ToolDef }>(() => require('./export/export-transactions.js'));
  if (exportMod?.exportTransactionsTool) {
    tools.push({
      name: 'export_transactions',
      tool: exportMod.exportTransactionsTool,
      description: EXPORT_TRANSACTIONS_DESCRIPTION,
    });
  }

  // Budget tools (always available)
  const budgetSetMod = safeRequire<{ budgetSetTool: ToolDef }>(() => require('./budget/budget-set.js'));
  if (budgetSetMod?.budgetSetTool) {
    tools.push({
      name: 'budget_set',
      tool: budgetSetMod.budgetSetTool,
      description: BUDGET_SET_DESCRIPTION,
    });
  }

  const budgetCheckMod = safeRequire<{ budgetCheckTool: ToolDef }>(() => require('./budget/budget-check.js'));
  if (budgetCheckMod?.budgetCheckTool) {
    tools.push({
      name: 'budget_check',
      tool: budgetCheckMod.budgetCheckTool,
      description: BUDGET_CHECK_DESCRIPTION,
    });
  }

  const plaidMod = safeRequire<{ plaidSyncTool: ToolDef }>(() => require('./import/plaid-sync.js'));
  if (plaidMod?.plaidSyncTool) {
    tools.push({
      name: 'plaid_sync',
      tool: plaidMod.plaidSyncTool,
      description: PLAID_SYNC_DESCRIPTION,
    });
  }

  const plaidBalMod = safeRequire<{ plaidBalancesTool: ToolDef }>(() => require('./import/plaid-balances.js'));
  if (plaidBalMod?.plaidBalancesTool) {
    tools.push({
      name: 'plaid_balances',
      tool: plaidBalMod.plaidBalancesTool,
      description: PLAID_BALANCES_DESCRIPTION,
    });
  }

  const plaidRecMod = safeRequire<{ plaidRecurringTool: ToolDef }>(() => require('./import/plaid-recurring.js'));
  if (plaidRecMod?.plaidRecurringTool) {
    tools.push({
      name: 'plaid_recurring',
      tool: plaidRecMod.plaidRecurringTool,
      description: PLAID_RECURRING_DESCRIPTION,
    });
  }

  const coinbaseMod = safeRequire<{ coinbaseSyncTool: ToolDef }>(() => require('./import/coinbase-sync.js'));
  if (coinbaseMod?.coinbaseSyncTool) {
    tools.push({
      name: 'coinbase_sync',
      tool: coinbaseMod.coinbaseSyncTool,
      description: COINBASE_SYNC_DESCRIPTION,
    });
  }

  // P&L tools
  const pnlMod = safeRequire<{ profitLossTool: ToolDef }>(() => require('./query/profit-loss.js'));
  if (pnlMod?.profitLossTool) {
    tools.push({ name: 'profit_loss', tool: pnlMod.profitLossTool, description: PROFIT_LOSS_DESCRIPTION });
  }

  const diffMod = safeRequire<{ profitDiffTool: ToolDef }>(() => require('./query/profit-diff.js'));
  if (diffMod?.profitDiffTool) {
    tools.push({ name: 'profit_diff', tool: diffMod.profitDiffTool, description: PROFIT_DIFF_DESCRIPTION });
  }

  // Rules engine
  const ruleMod = safeRequire<{ ruleManageTool: ToolDef }>(() => require('./rules/rule-manage.js'));
  if (ruleMod?.ruleManageTool) {
    tools.push({ name: 'rule_manage', tool: ruleMod.ruleManageTool, description: RULE_MANAGE_DESCRIPTION });
  }

  // Tax tracking
  const taxMod = safeRequire<{ taxFlagTool: ToolDef }>(() => require('./tax/tax-flag.js'));
  if (taxMod?.taxFlagTool) {
    tools.push({ name: 'tax_flag', tool: taxMod.taxFlagTool, description: TAX_FLAG_DESCRIPTION });
  }

  // Savings rate
  const savingsMod = safeRequire<{ savingsRateTool: ToolDef }>(() => require('./query/savings-rate.js'));
  if (savingsMod?.savingsRateTool) {
    tools.push({ name: 'savings_rate', tool: savingsMod.savingsRateTool, description: SAVINGS_RATE_DESCRIPTION });
  }

  // Alerts
  const alertMod = safeRequire<{ alertCheckTool: ToolDef }>(() => require('./query/alert-check.js'));
  if (alertMod?.alertCheckTool) {
    tools.push({ name: 'alert_check', tool: alertMod.alertCheckTool, description: ALERT_CHECK_DESCRIPTION });
  }

  // Report generation
  const reportMod = safeRequire<{ generateReportTool: ToolDef }>(() => require('./export/generate-report.js'));
  if (reportMod?.generateReportTool) {
    tools.push({ name: 'generate_report', tool: reportMod.generateReportTool, description: GENERATE_REPORT_DESCRIPTION });
  }

  // Net worth tools
  const acctMod = safeRequire<{ accountManageTool: ToolDef }>(() => require('./net-worth/account-manage.js'));
  if (acctMod?.accountManageTool) {
    tools.push({ name: 'account_manage', tool: acctMod.accountManageTool, description: ACCOUNT_MANAGE_DESCRIPTION });
  }

  const balMod = safeRequire<{ balanceUpdateTool: ToolDef }>(() => require('./net-worth/balance-update.js'));
  if (balMod?.balanceUpdateTool) {
    tools.push({ name: 'balance_update', tool: balMod.balanceUpdateTool, description: BALANCE_UPDATE_DESCRIPTION });
  }

  const nwMod = safeRequire<{ netWorthTool: ToolDef }>(() => require('./net-worth/net-worth.js'));
  if (nwMod?.netWorthTool) {
    tools.push({ name: 'net_worth', tool: nwMod.netWorthTool, description: NET_WORTH_DESCRIPTION });
  }

  const mortMod = safeRequire<{ mortgageManageTool: ToolDef }>(() => require('./net-worth/mortgage-manage.js'));
  if (mortMod?.mortgageManageTool) {
    tools.push({ name: 'mortgage_manage', tool: mortMod.mortgageManageTool, description: MORTGAGE_MANAGE_DESCRIPTION });
  }

  const linkMod = safeRequire<{ linkTransactionsTool: ToolDef }>(() => require('./net-worth/link-transactions.js'));
  if (linkMod?.linkTransactionsTool) {
    tools.push({ name: 'link_transactions', tool: linkMod.linkTransactionsTool, description: LINK_TRANSACTIONS_DESCRIPTION });
  }

  // Conditional: web_search (if any search API key is configured)
  if (process.env.EXASEARCH_API_KEY) {
    const mod = safeRequire<{ exaSearch: ToolDef }>(() => require('./search/exa.js'));
    if (mod?.exaSearch) {
      tools.push({
        name: 'web_search',
        tool: mod.exaSearch,
        description: WEB_SEARCH_DESCRIPTION,
      });
    }
  } else if (process.env.PERPLEXITY_API_KEY) {
    const mod = safeRequire<{ perplexitySearch: ToolDef }>(() => require('./search/perplexity.js'));
    if (mod?.perplexitySearch) {
      tools.push({
        name: 'web_search',
        tool: mod.perplexitySearch,
        description: WEB_SEARCH_DESCRIPTION,
      });
    }
  } else if (process.env.TAVILY_API_KEY) {
    const mod = safeRequire<{ tavilySearch: ToolDef }>(() => require('./search/tavily.js'));
    if (mod?.tavilySearch) {
      tools.push({
        name: 'web_search',
        tool: mod.tavilySearch,
        description: WEB_SEARCH_DESCRIPTION,
      });
    }
  } else if (process.env.BRAVE_API_KEY) {
    const mod = safeRequire<{ braveSearch: ToolDef }>(() => require('./search/brave.js'));
    if (mod?.braveSearch) {
      tools.push({
        name: 'web_search',
        tool: mod.braveSearch,
        description: WEB_SEARCH_DESCRIPTION,
      });
    }
  }

  // Conditional: skill tool (if any skills are discovered)
  const availableSkills = discoverSkills();
  if (availableSkills.length > 0) {
    tools.push({
      name: 'skill',
      tool: skillTool,
      description: SKILL_TOOL_DESCRIPTION,
    });
  }

  // Orchestration: chains + teams registered as tools.
  for (const orchTool of await getOrchestrationTools()) {
    tools.push({
      name: orchTool.name,
      tool: orchTool,
      description: orchTool.description,
    });
  }

  // MCP tools (loaded at startup from ~/.openaccountant/mcp.json) go after
  // every built-in, conditional and orchestration tool: names are unique and
  // the first registration wins, so an external tool can never shadow one of
  // ours (see dedupeToolNames).
  for (const mcpTool of getCachedMcpTools()) {
    tools.push({
      name: mcpTool.name,
      tool: mcpTool,
      description: mcpTool.description,
    });
  }

  // Last, once every tool is registered (conditional, MCP and orchestration
  // tools included), so no tool a chain names is missed for being pushed later.
  return resolveOrchestrationMutation(dedupeToolNames(tools));
}

/**
 * Tool names are unique: the executor, the chain/team resolver and the
 * approval flags all look tools up by name, so a second tool with a taken
 * name could run in place of — or be approved as — the first. The first
 * registration wins (built-ins and orchestration tools are registered before
 * MCP tools); every later duplicate is dropped with a warning.
 */
export function dedupeToolNames(tools: RegisteredTool[]): RegisteredTool[] {
  const seen = new Set<string>();
  const kept: RegisteredTool[] = [];
  for (const entry of tools) {
    const names = new Set([entry.name, entry.tool.name]);
    const taken = [...names].find((n) => seen.has(n));
    if (taken !== undefined) {
      logger.warn(`Tool registry: dropped duplicate tool "${taken}" — a tool with that name is already registered`, {
        tool: taken,
      });
      continue;
    }
    for (const n of names) seen.add(n);
    kept.push(entry);
  }
  return kept;
}

/**
 * Set the mutation flag of every chain/team tool (#152). Each tool call their
 * steps/members make is gated on its own (orchestration/tool-calls.ts); on
 * top of that the chain/team call is asked once per run when any tool it names:
 *   - can write,
 *   - is itself a chain or team (nested orchestration), or
 *   - is not registered at all (a typo, or a tool behind a missing env var):
 *     what it would run cannot be shown to be read-only.
 */
export function resolveOrchestrationMutation(tools: RegisteredTool[]): RegisteredTool[] {
  const byName = new Map(tools.map((t) => [t.name, t.tool]));
  const toolMutates = (name: string): boolean => {
    const target = byName.get(name);
    if (!target) return true;
    if (target.usesTools !== undefined) return true;
    return mayMutate(target);
  };
  return tools.map((entry) => {
    const uses = entry.tool.usesTools;
    if (uses === undefined) return entry;
    const mutates = uses.some(toolMutates);
    return { ...entry, tool: { ...entry.tool, mutates } };
  });
}

/**
 * Get just the tool instances for binding to the LLM.
 *
 * @param model - The model name
 * @returns Array of tool instances
 */
export async function getTools(model: string): Promise<ToolDef[]> {
  return (await getToolRegistry(model)).map((t) => t.tool);
}

/**
 * Get tools by their names (for chain/team orchestration).
 *
 * @param names - Array of tool names to resolve
 * @returns Array of matching tool instances
 */
export async function getToolsByNames(names: string[]): Promise<ToolDef[]> {
  // Use a default model since tool availability is mostly API-key based
  const registry = await getToolRegistry('gpt-5.2');
  const byName = new Map(registry.map((t) => [t.name, t.tool]));
  // Exactly one tool per requested name (registry names are unique); names
  // nothing registers are left out.
  return [...new Set(names)].flatMap((name) => {
    const tool = byName.get(name);
    return tool ? [tool] : [];
  });
}

/**
 * Build the tool descriptions section for the system prompt.
 * Formats each tool's rich description with a header.
 *
 * @param model - The model name
 * @returns Formatted string with all tool descriptions
 */
export async function buildToolDescriptions(model: string): Promise<string> {
  return (await getToolRegistry(model))
    .map((t) => `### ${t.name}\n\n${t.description}`)
    .join('\n\n');
}
