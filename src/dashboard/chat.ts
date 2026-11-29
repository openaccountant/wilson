import type { Database } from '../db/compat-sqlite.js';
import { AgentRunnerController } from '../controllers/index.js';
import { createHash } from 'node:crypto';
import type { ApprovalDecision, ToolApprovalRequest } from '../agent/types.js';
import { InMemoryChatHistory } from '../utils/in-memory-chat-history.js';
import { getConfiguredModel } from '../utils/config.js';
import { initAgentTools } from '../agent/init-tools.js';
import { logger } from '../utils/logger.js';
import { formatUserFacingError } from '../utils/errors.js';
import {
  createOperation,
  expirePendingOperationsBySource,
  getOperation,
  isDashboardAuthEnabled,
  isOperationExpired,
  markOperationStatus,
  type McpOperation,
} from '../mcp/store.js';
import { expandSlashCommand } from './chat-commands.js';
import { categorizeTool } from '../tools/categorize/categorize.js';
import type { ToolProgress } from '../model/types.js';
import { getTaskModel, type OverridableTask } from '../model/task-models.js';
import { resolveProvider } from '../providers.js';
import { isChatProviderLocal } from './local-handoff.js';
import { modelLocality } from '../model/locality.js';
import { formatCategorizeSummary, parseCategorizeResult } from '../tools/categorize/summary.js';
import { canWrite, getUser, mayUseChatSession, onAuthEnabled, onWriteRevoked, type DashboardUser } from './auth.js';
import { ensureHandoffSecret, setHandoffReplayDb } from '../training/handoff-tag.js';
import { isAgentAccessEnabled } from '../mcp/global-state.js';
import { CHAT_AGENT_ACCESS_OFF_ANSWER } from './ui/src/lib/agentAccessCopy.js';

/** The dashboard user a chat run belongs to (auth on); null when auth is off. */
export type ChatUser = Pick<DashboardUser, 'id' | 'role'>;

let chatHistory: InMemoryChatHistory | null = null;
let agentRunner: AgentRunnerController | null = null;
/** DB the current runner's approval cards live in (set by initChatSession). */
let chatDb: Database | null = null;

// Last model applied to the runner + history (null = nothing applied yet).
let appliedModel: { model: string; provider: string } | null = null;

/**
 * Last chat model applied to the runner and history (null before the first
 * apply). Test/diagnostic accessor.
 */
export function getAppliedChatModel(): { model: string; provider: string } | null {
  return appliedModel;
}

/** Task models the dashboard chat agent can reach through its tools. */
const AGENT_TASK_MODELS: readonly OverridableTask[] = ['categorization', 'entity-classification'];

/**
 * Where the model that answers dashboard chat runs, for the browser's
 * provenance badge (#167). Local only by isChatProviderLocal (the saved
 * provider is local and the prefix-routed model stays on this machine by
 * modelLocality: an Ollama cloud model or a non-loopback OLLAMA_BASE_URL is
 * not local); a mismatch, an unreadable profile or anything unknown counts as
 * cloud, so the badge can never claim local processing it cannot vouch for.
 * serverProvider names who the model routes to ('OpenAI', 'Ollama Cloud'), and
 * is null when the call is local, so a cloud-classified reply never names a
 * local runtime. A local runtime pointed at another machine (a LAN
 * OLLAMA_BASE_URL) is named by its provider ('Ollama') with serverHost set,
 * so the badge says "on another machine (<host>)" rather than "cloud model";
 * it is still not local for every privacy decision.
 * Prefers the model applied to the runner (what actually answered: every
 * message re-applies the setting first) over the saved setting.
 *
 * The chat agent's categorize and entity-classify tools (and /categorize) send
 * ledger rows to their own task model, which an admin can pin to a cloud model
 * in Settings > Models. Any task model that routes to a cloud provider makes
 * the reply cloud too, named when the chat model itself is not cloud.
 */
export function serverChatModelInfo(): ServerChatModelInfo {
  return chatModelInfo(() => appliedModel ?? getConfiguredModel());
}

/**
 * The same, for the turn the browser is about to send rather than the reply it
 * got: the saved setting, which every message applies first (refreshChatModel),
 * so a model changed in Settings since the last message already counts.
 * GET /api/config/local-chat reports it, and the browser lets this server
 * answer while the in-tab model downloads only when it is local.
 */
export function nextChatModelInfo(): ServerChatModelInfo {
  return chatModelInfo(() => getConfiguredModel());
}

/**
 * The model id the next dashboard turn would use (the saved setting), for the Chat opt-in copy
 * ("questions go to <model>"). Null when the settings cannot be read.
 */
export function nextChatModelId(): string | null {
  try {
    return getConfiguredModel().model || null;
  } catch {
    return null;
  }
}

/** What /api/chat reports about the server agent's model (chat-provenance.ts ServerModelInfo). */
export interface ServerChatModelInfo {
  serverModelLocal: boolean;
  serverProvider: string | null;
  /**
   * The other machine's host when what answers off this machine is a local runtime pointed there (a LAN Ollama),
   * and nothing went to a cloud provider; null otherwise. The reply is still not local.
   */
  serverHost: string | null;
}

function chatModelInfo(model: () => { model: string; provider: string }): ServerChatModelInfo {
  try {
    const cfg = model();
    const routed = modelLocality(cfg.model);
    const tasks = AGENT_TASK_MODELS.map((task) => modelLocality(getTaskModel(task)));
    const cloudTask = tasks.find((l) => !l.local);
    // Who is named: a cloud provider over another machine (the rows went to the cloud), the chat model first.
    const offMachine = [routed, ...tasks].filter((l) => !l.local);
    const cloud = offMachine.find((l) => l.remoteHost === undefined);
    const other = cloud ? undefined : offMachine[0];
    const serverProvider = cloud ? cloud.displayName : other ? other.provider.displayName : null;
    return { serverModelLocal: isChatProviderLocal(cfg) && !cloudTask, serverProvider, serverHost: other?.remoteHost ?? null };
  } catch {
    return { serverModelLocal: false, serverProvider: null, serverHost: null };
  }
}

/** The chat history backing the dashboard chat (null before initChatSession). */
export function getActiveChatHistory(): InMemoryChatHistory | null {
  return chatHistory;
}

/**
 * Re-read the chat model from settings and, when it changed, apply it through
 * the same live-update path the TUI's /model switch uses:
 * agentRunner.updateModel(model, provider) + chatHistory.setModel(model).
 *
 * This is the single apply point for the chat model: the panel write route
 * only persists the setting, and this refresh runs per dashboard message —
 * so the next message (and its background summarize/relevance calls, which
 * read chatHistory's model) uses the new model with no restart. One mechanism
 * covers every writer of the setting: the panel, the TUI's /model switch, or
 * a hand-edited settings.json.
 */
export function refreshChatModel(): void {
  if (!agentRunner || !chatHistory) return;
  const { model, provider } = getConfiguredModel();
  if (
    appliedModel &&
    appliedModel.model === model &&
    appliedModel.provider === provider
  ) {
    return;
  }
  agentRunner.updateModel(model, provider);
  chatHistory.setModel(model);
  appliedModel = { model, provider };
  logger.info(`Dashboard chat model applied`, { model, provider });
}

/**
 * Bound scope for chat-originated confirmations — fixed rather than
 * per-browser-tab, because the agent runner itself is a single server-side
 * singleton shared across the dashboard, not a per-tab WebMCP grant. The
 * approve/reject endpoint is still gated by the normal dashboard auth
 * middleware, and approving needs canWrite (#156); each card is stamped with
 * the user whose run raised it. This only feeds the shared confirmation queue/UI.
 */
const CHAT_ORIGIN = 'dashboard-chat';
const CHAT_SESSION_GENERATION = 'dashboard-chat';

/**
 * Longest a dashboard chat message may run before /api/chat answers with an
 * error. Neither the server route nor the browser has any other timeout, so
 * without this a stuck run (a local model grinding on a prompt it cannot
 * finish, an approval nobody answers) left the request pending forever.
 * Generous: local models legitimately take minutes, and it includes the time
 * spent waiting on an approval card.
 */
const DEFAULT_CHAT_DEADLINE_MS = 10 * 60_000;
let chatDeadlineMs = DEFAULT_CHAT_DEADLINE_MS;

/** Override the chat deadline (tests); null restores the default. */
export function setChatDeadlineMs(ms: number | null): void {
  chatDeadlineMs = ms ?? DEFAULT_CHAT_DEADLINE_MS;
}

/** The agent runner's in-flight approval request, if any (diagnostic/test accessor). */
export function getPendingChatApproval(): ToolApprovalRequest | null {
  return agentRunner?.pendingApproval ?? null;
}

/**
 * The approval card (mcp_operations row) currently standing for the runner's
 * pending request, and the identity of that exact request: the request object
 * itself, the runner's per-request id (a nonce minted for every request) and
 * the tool name + canonical args hash. A card answers only the request it was
 * created for; anything else is refused (see respondToChatOperation).
 */
interface ChatApprovalBinding {
  operationId: string;
  request: ToolApprovalRequest;
  requestId: string;
  tool: string;
  argsHash: string;
}

let binding: ChatApprovalBinding | null = null;

/**
 * The user whose run is in flight (#156), or null when unknown (auth off, or
 * an in-process caller that named nobody). Its approval cards are stamped
 * with this user, so only they can see, approve or reject them — not whoever
 * happens to poll /api/mcp/operations first.
 */
let chatRunOwner: ChatUser | null = null;

/**
 * Whether a run owned by `owner` may still write, asked again at the moment each of its writes would run (#165):
 * every mutating tool call (whether a card or a session approval would let it through), each approval of its card,
 * each poll of that card and each "/categorize" batch. It reads the owner's CURRENT row in the chat session's
 * database, not the role the run started with, so a demotion or deactivation by any path (setUserRole,
 * deactivateUser, or the row edited directly) is honoured at the run's next write. The owner must still exist, be
 * active and hold a role that canWrite. Fails closed: a session replaced since the run started, no session to check
 * the owner against, or a row that cannot be read, means no. An ownerless run (auth off when it started) has no role
 * to lose; switching auth on ends it (cancelOwnerlessRun).
 */
function runMayWrite(db: Database | null, owner: ChatUser | null): boolean {
  if (!owner) return true;
  if (!db || db !== chatDb) return false;
  try {
    const row = getUser(db, owner.id);
    return !!row && !!row.is_active && canWrite(row.role);
  } catch {
    return false;
  }
}

/**
 * Whether Wilson's own Chat may run any tool (read or write) right now: the Agent access switch
 * (Settings → Agent access, src/mcp/global-state.ts). Process-global, kept outside every profile, so it holds across
 * profile switches exactly as it does for MCP clients (TM-8.8/TM-8.9). Asked at every point a chat tool would run:
 * the start of each message and "/categorize", every tool call (approval-gate.ts `mayUseTools`), every write a
 * tool makes in batches (`mayWrite`), each poll and each approval of a pending card, and once more before an answer
 * is returned, so a switch turned off mid-conversation stops the next step and drops what the run read.
 */
export function chatMayUseTools(): boolean {
  return isAgentAccessEnabled();
}

/** Deterministic JSON (object keys sorted at every level). */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function argsHash(args: unknown): string {
  return createHash('sha256').update(canonicalJson(args)).digest('hex');
}

function isLive(op: McpOperation): boolean {
  return op.status === 'pending' && new Date(op.expires_at).getTime() > Date.now();
}

/**
 * The bound card's request is gone (answered elsewhere, cancelled by the chat
 * deadline, superseded, or its run ended): take the card off the queue so
 * nobody can approve it, and forget it.
 */
function retireBinding(db: Database | null, reason: string): void {
  const b = binding;
  if (!b) return;
  binding = null;
  if (!db) return;
  const op = getOperation(db, b.operationId);
  if (op && op.status === 'pending') {
    markOperationStatus(db, b.operationId, 'expired', { reason });
  }
}

/** Runner change listener: retire the card as soon as its request stops being the pending one. */
function onRunnerChange(runner: AgentRunnerController): void {
  if (runner !== agentRunner || !binding) return;
  if (runner.pendingApprovalId !== binding.requestId) {
    retireBinding(chatDb, runner.pendingApprovalId ? 'superseded' : 'request no longer pending');
  }
}

/**
 * Surface the agent runner's in-flight approval request (if any) as an
 * mcp_operations row, so the dashboard's confirmation UI can render and
 * resolve it through the exact same queue used for WebMCP mutations —
 * "one confirmation surface, not two". Lazily creates the row the first
 * time a given pending request is observed; returns the existing row on
 * subsequent polls until it resolves. A row whose request is no longer the
 * pending one is expired here, so it drops out of /api/mcp/operations.
 */
export function getPendingChatOperation(
  db: Database,
  scope: { profile: string; userId: number | null; role: 'admin' | 'viewer' }
): McpOperation | null {
  // `scope` names the profile the card belongs to. It is NOT an identity fallback: see below.
  // A chat operation whose confirmation window closed can never be approved,
  // so it must not stay in the queue (or leave the agent waiting) forever.
  if (binding) {
    const tracked = getOperation(db, binding.operationId);
    if (tracked && (tracked.status === 'expired' || (tracked.status === 'pending' && isOperationExpired(tracked)))) {
      expireChatOperation(db, tracked.id);
    }
  }

  const runner = agentRunner;
  const current = runner?.pendingApproval ?? null;
  const requestId = runner?.pendingApprovalId ?? null;

  if (binding && (!current || binding.requestId !== requestId || binding.request !== current)) {
    retireBinding(db, current ? 'superseded' : 'request no longer pending');
  }
  if (!runner || !current || !requestId) return null;

  // Agent access was switched off while the request waited: it can never be approved, so deny it now and take its
  // card off the queue, for every viewer and every role.
  if (!chatMayUseTools()) {
    retireBinding(db, 'kill_switch');
    runner.respondToApproval('deny', requestId);
    return null;
  }

  // The run's owner can no longer write (demoted or deactivated since the request was raised, by any path): the
  // request can never be approved, so deny it now instead of leaving it waiting out the chat deadline (#165).
  if (chatRunOwner && !runMayWrite(chatDb, chatRunOwner)) {
    retireBinding(db, 'role_changed');
    runner.respondToApproval('deny', requestId);
    return null;
  }

  if (!binding) {
    // A chat mutation belongs to the user whose run asked for it. With auth on
    // and no run owner there is nobody to attribute it to, and falling back to
    // whoever is polling the queue would hand the card to the wrong account (an
    // ownerless row is visible to nobody). Refuse to create it and tell the
    // agent "no", so it does not wait for a card that will never appear. With
    // auth off there is one implicit user, so the card is theirs.
    if (!chatRunOwner && isDashboardAuthEnabled(db)) {
      runner.respondToApproval('deny', requestId);
      return null;
    }
    const operation = createOperation(db, {
      source: 'chat',
      grantId: null,
      toolName: current.tool,
      args: current.args,
      before: null,
      after: null,
      transactionId: null,
      revisionAtPrepare: null,
      profile: scope.profile,
      origin: CHAT_ORIGIN,
      sessionGeneration: CHAT_SESSION_GENERATION,
      userId: chatRunOwner?.id ?? null,
      role: chatRunOwner?.role ?? 'admin',
      // The request can wait as long as the chat deadline allows; the card
      // must not expire before the request it stands for.
      ttlMs: chatDeadlineMs,
    });
    binding = {
      operationId: operation.id,
      request: current,
      requestId,
      tool: current.tool,
      argsHash: argsHash(current.args),
    };
    return operation;
  }

  const op = getOperation(db, binding.operationId);
  if (!op || !isLive(op)) {
    // The card expired (or vanished) while its request still waits: nobody
    // can answer it any more, so deny the request rather than hang (fail closed).
    const b = binding;
    retireBinding(db, 'card expired');
    runner.respondToApproval('deny', b.requestId);
    return null;
  }
  return op;
}

export type ChatOperationResult =
  | { ok: true; status: 'committed' | 'rejected' }
  | { ok: false; error: string; code?: 'kill_switch' };

const STALE_CARD_ERROR =
  'This approval is no longer pending — the request it was created for was cancelled, answered or replaced. Nothing was changed.';

const WRITE_REVOKED_CARD_ERROR =
  'This change was not approved: the account whose chat asked for it can no longer make changes. Nothing was changed.';

/**
 * Resolve a chat-originated operation. Unlike a WebMCP/HTTP-MCP operation,
 * this never applies a DB write itself — it unblocks the agent's own
 * in-flight tool call (src/agent/tool-executor.ts), which then runs the
 * tool's real `func()` exactly as it always has.
 *
 * A card answers only the exact request it was created for: the operation
 * must be the bound one, still pending and unexpired, and the runner's pending
 * request must still be that same request (same object, same per-request id,
 * same tool and canonical args hash — on the runner and in the stored row).
 * Anything else is refused with an error and changes nothing; a stale card is
 * taken off the queue.
 */
export function respondToChatOperation(db: Database, operationId: string, decision: ApprovalDecision): ChatOperationResult {
  const runner = agentRunner;
  const b = binding;
  const op = getOperation(db, operationId);
  const stale = (): ChatOperationResult => {
    if (op && op.source === 'chat' && op.status === 'pending' && b?.operationId !== operationId) {
      markOperationStatus(db, operationId, 'expired', { reason: 'stale card' });
    }
    return { ok: false, error: STALE_CARD_ERROR };
  };

  if (runner && b && b.operationId === operationId && (!op || !isLive(op))) {
    // The bound card ran out of time while its request still waits: fail
    // closed, as getPendingChatOperation would on its next poll.
    retireBinding(db, 'card expired');
    runner.respondToApproval('deny', b.requestId);
    return { ok: false, error: STALE_CARD_ERROR };
  }
  if (!runner || !b || b.operationId !== operationId || !op || op.source !== 'chat') {
    return stale();
  }
  const current = runner.pendingApproval;
  let rowArgs: unknown;
  try {
    rowArgs = JSON.parse(op.args_json);
  } catch {
    rowArgs = undefined;
  }
  const exact =
    current !== null &&
    current === b.request &&
    runner.pendingApprovalId === b.requestId &&
    current.tool === b.tool &&
    argsHash(current.args) === b.argsHash &&
    op.tool_name === b.tool &&
    argsHash(rowArgs) === b.argsHash;
  if (!exact) {
    retireBinding(db, 'request no longer pending');
    return { ok: false, error: STALE_CARD_ERROR };
  }
  // Approving runs a chat tool: Agent access must be on now, not just when the card was raised.
  if (decision !== 'deny' && !chatMayUseTools()) {
    retireBinding(db, 'kill_switch');
    runner.respondToApproval('deny', b.requestId);
    return { ok: false, error: CHAT_AGENT_ACCESS_OFF_ANSWER, code: 'kill_switch' };
  }
  // Approving runs the owner's write: it needs the owner's write rights now, not when the card was raised (#165).
  if (decision !== 'deny' && !runMayWrite(chatDb, chatRunOwner)) {
    retireBinding(db, 'role_changed');
    runner.respondToApproval('deny', b.requestId);
    return { ok: false, error: WRITE_REVOKED_CARD_ERROR };
  }

  // Unbind before answering: the runner's change listener must not expire
  // the card we are about to resolve.
  binding = null;
  if (!runner.respondToApproval(decision, b.requestId)) {
    markOperationStatus(db, operationId, 'expired', { reason: 'request no longer pending' });
    return { ok: false, error: STALE_CARD_ERROR };
  }
  // 'committed' here means "approved, and the agent's own tool call has been
  // unblocked to run". Any mutating agent tool can land here (#152), not just
  // categorize; the tool applies its own write once unblocked, so there is no
  // revision-checked delta for this row to guard.
  const status = decision === 'deny' ? 'rejected' : 'committed';
  markOperationStatus(db, operationId, status);
  return { ok: true, status };
}

/**
 * The dashboard chat runs one agent query at a time. The runner, its chat
 * history (and current session id) and its single approval slot are shared
 * server-side singletons, so a second concurrent POST /api/chat — another tab,
 * or a message sent while a cancelled run is still winding down — is refused
 * with `busy` (POST /api/chat answers 409) instead of queued or interleaved.
 * Refusing rather than waiting keeps one run's approval card from ever
 * appearing to (and being approved from) a request that did not raise it. The
 * chat UI already never sends while a reply is outstanding.
 *
 * Held until the run itself settles, not just until /api/chat answers: after
 * the chat deadline the cancelled run may still be finishing an in-flight
 * model call.
 */
let activeChatRun: Promise<void> | null = null;

/**
 * Stops the run `activeChatRun` stands for: the agent runner's cancel for a chat message, an abort of the
 * categorizer for "/categorize". Set and cleared with `activeChatRun`; one cancel path serves deactivation
 * (cancelChatRunForUser), auth being switched on under an ownerless run, and a replaced session.
 */
let cancelActiveRun: (() => void) | null = null;

/**
 * Ends the writes of the run `activeChatRun` stands for and keeps its reads, for an owner demoted mid-run (#165):
 * an agent run's pending approval is denied and its card taken off the queue; a "/categorize", which only writes,
 * is stopped. Set and cleared with `cancelActiveRun`. Later writes are refused by the run's own runMayWrite check.
 */
let revokeActiveRunWrites: (() => void) | null = null;

/** True while a dashboard chat agent run is in progress (diagnostic/test accessor). */
export function isChatRunActive(): boolean {
  return activeChatRun !== null;
}

const STALE_PROFILE_MESSAGE =
  'The active profile changed while this message was being sent, so it was not run. Nothing was changed; send it again on the current profile.';

const CHAT_BUSY_MESSAGE =
  'Another chat message is still running. Wait for it to finish (or answer its approval) and try again.';

/**
 * A chat operation's confirmation window closed unanswered: record it as
 * expired, deny the agent's in-flight approval (it is told "no", exactly as if
 * the user had rejected) and forget the request, so the card does not come
 * back and the agent is not left blocked. Safe to call on an already-resolved id.
 */
export function expireChatOperation(db: Database, operationId: string): boolean {
  const op = getOperation(db, operationId);
  if (!op || op.source !== 'chat') return false;
  if (op.status === 'pending') markOperationStatus(db, operationId, 'expired', { reason: 'card expired' });
  const b = binding;
  if (!b || b.operationId !== operationId) return false;
  binding = null;
  agentRunner?.respondToApproval('deny', b.requestId);
  return true;
}

/**
 * A deactivated user's in-flight chat run ends with the account (#159): the
 * run they own is aborted, its pending approval is denied and its card is
 * taken off the queue, so nothing it was about to do can be approved or run.
 * Without this the run kept reading until its deadline. Covers a "/categorize"
 * too. Returns true when a run was cancelled; a run owned by someone else (or none) is left alone, and so
 * is any run when `db` is not the chat session's database (user ids are per profile).
 */
export function cancelChatRunForUser(db: Database, userId: number): boolean {
  // User ids are per profile database: only the session's own database can name this run's owner.
  if (db !== chatDb) return false;
  if (!activeChatRun || !cancelActiveRun || chatRunOwner?.id !== userId) return false;
  // Retire the card first, so no answer can reach the request while the run winds down.
  retireBinding(chatDb, 'user_deactivated');
  cancelActiveRun();
  return true;
}

/**
 * A user demoted to a role that cannot write (#165) keeps their in-flight run's reads but loses its writes now:
 * a pending approval is denied (its card leaves the queue) and a "/categorize" is stopped. Every later write the run
 * tries is refused by runMayWrite, which also covers a role changed directly in the database, where no hook fires.
 * Returns true when the user's run was in flight; the same per-profile rule as cancelChatRunForUser.
 */
export function revokeChatWritesForUser(db: Database, userId: number): boolean {
  if (db !== chatDb) return false;
  if (!activeChatRun || !revokeActiveRunWrites || chatRunOwner?.id !== userId) return false;
  revokeActiveRunWrites();
  return true;
}

/**
 * Agent access was just switched off (PUT /api/mcp/settings): the chat run in flight, if any, stops now. Its pending
 * approval is denied and its card taken off the queue, and a "/categorize" is aborted before its next batch. Not
 * scoped to a profile or user: the switch is process-global. Every tool call, write and approval re-checks the switch
 * on its own as well, so a flip made outside this process (the file edited by hand) is honoured at the next step.
 * Returns true when a run was stopped.
 */
export function stopChatForKillSwitch(): boolean {
  if (!activeChatRun || !cancelActiveRun) {
    retireBinding(chatDb, 'kill_switch');
    return false;
  }
  retireBinding(chatDb, 'kill_switch');
  cancelActiveRun();
  return true;
}

// deactivateUser and setUserRole call this (a hook, because auth.ts cannot import this module), so no caller of
// either can forget the run: deactivation cancels it (#159), a demotion strips its writes (#165). The user's
// 'allow-session' approvals are dropped either way, run or not, so a user given write rights back later in the
// same session is asked again; dropping them only ever costs a re-ask. Other users' approvals are theirs (#172).
onWriteRevoked((db, userId, why) => {
  if (db === chatDb) agentRunner?.clearSessionApprovals(userId);
  if (why === 'deactivated' || why === 'password_changed') cancelChatRunForUser(db, userId);
  else revokeChatWritesForUser(db, userId);
});

/**
 * Dashboard auth was switched on for `db`. A run in flight with no owner (it started while auth was off, so
 * it is anonymous: user null) must not carry on under the new login rules. Nobody owns its approval cards, and
 * a "/categorize" writes without any card, so both are cancelled and their pending card taken off the queue.
 * A run that has an owner, or one on another profile's database, is left alone.
 */
function cancelOwnerlessRun(db: Database): void {
  if (db !== chatDb) return;
  if (!activeChatRun || !cancelActiveRun || chatRunOwner !== null) return;
  retireBinding(chatDb, 'auth_enabled');
  cancelActiveRun();
}

// enableAuth calls this on the off -> on transition (a hook, because auth.ts cannot import this module).
onAuthEnabled(cancelOwnerlessRun);

/**
 * Initialize a chat session for the dashboard.
 * Reuses the same agent runner as headless mode.
 */
export function initChatSession(db: Database): void {
  const { model, provider } = getConfiguredModel();

  // Replacing the session (profile switch, restart): the old runner can no
  // longer be reached by any approval card, so stop it (denies its pending
  // approval) and expire every chat card still pending in this DB — rows left
  // behind by a previous runner or server process can never be answered. The
  // previous DB is not touched (a profile switch may already have closed it);
  // its leftover cards are expired here when it is next opened.
  const previous = agentRunner;
  const cancelPrevious = cancelActiveRun;
  binding = null;
  agentRunner = null;
  activeChatRun = null;
  cancelActiveRun = null;
  revokeActiveRunWrites = null;
  chatRunOwner = null;
  previous?.cancelExecution();
  cancelPrevious?.(); // a "/categorize" has no runner: stop it before it writes into the old profile's tools
  try {
    expirePendingOperationsBySource(db, 'chat', 'chat session replaced');
  } catch (err) {
    // Hygiene only — the cards are unanswerable either way (no runner holds
    // their requests, so respondToChatOperation refuses them).
    logger.warn(`Dashboard chat: could not expire leftover approval cards`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  chatDb = db;
  setHandoffReplayDb(db);
  // Create the handoff tag secret now (idempotent), so only rows recorded before this code ran are "legacy".
  try {
    ensureHandoffSecret(db);
  } catch (err) {
    logger.warn('Dashboard chat: could not create the handoff tag secret', { error: err instanceof Error ? err.message : String(err) });
  }

  // Wire every tool to the DB — without this the agent's tool calls fail and
  // the model answers from thin air instead of the user's real transactions.
  initAgentTools(db);

  chatHistory = new InMemoryChatHistory();
  chatHistory.setDatabase(db);
  const runner: AgentRunnerController = new AgentRunnerController(
    { model, modelProvider: provider, maxIterations: 10 },
    chatHistory,
    () => onRunnerChange(runner),
  );
  agentRunner = runner;

  // Fresh runner + history: force re-apply so the session never rides the
  // InMemoryChatHistory DEFAULT_MODEL — the session starts on the configured
  // chat model (and stays live via refreshChatModel on every message).
  appliedModel = null;
  refreshChatModel();
  logger.info(`Dashboard chat session initialized`, { model, provider });
}

/**
 * Handle a chat message from the dashboard UI.
 * If sessionId is provided, messages are appended to that session. Without one, the turn continues the current
 * conversation, unless `newSession` says the caller shows an empty one (the Chat tab's first message or "+ New Chat"):
 * then it starts a new session with no earlier turns in the model's prompt.
 * Returns the agent's response text.
 *
 * Slash commands are expanded first (chat-commands.ts); help, usage errors
 * and unknown commands are answered directly without calling any model.
 * `contextBlock` (resolved "@" mentions, see mentions.ts) is prepended to the
 * query — runQuery only takes a string, and this keeps the ids in history.
 */
export async function handleChatMessage(
  query: string, sessionId?: string, contextBlock?: string, options: { user?: ChatUser | null; db?: Database; newSession?: boolean } = {}
): Promise<{ answer: string; sessionId: string | null; busy?: true; stale?: true; failed?: true; agentAccessOff?: true }> {
  const user = options.user ?? null;
  // The runner and the agent tools are bound to the CURRENT profile's db (initChatSession). A caller that
  // authenticated against a different db (a request that outlived a profile switch) must not run on this one.
  if (options.db && options.db !== chatDb) {
    logger.warn(`Dashboard chat: refused a message authenticated against a different profile than the chat session`);
    return { answer: STALE_PROFILE_MESSAGE, sessionId: null, stale: true };
  }
  // A user whose role cannot write (viewer, with auth on) gets the same rule
  // in chat as on the REST write routes (#156): no write runs, and no card is
  // raised for one — every mutating tool call is denied at once.
  const readOnlyUser = user !== null && !canWrite(user.role);
  const expansion = expandSlashCommand(query);
  if ('direct' in expansion) {
    return { answer: expansion.direct, sessionId: callerSessionId(sessionId, user) };
  }
  // Agent access is off: no chat tool may read or write the user's data, and a model turn without tools makes numbers
  // up, so the model is not called at all. Local help (the `direct` answers above) still works. Same for every role.
  if (!chatMayUseTools()) {
    logger.info(`Dashboard chat: refused a turn while agent access is off`);
    return accessOffReply(sessionId, user);
  }
  if ('action' in expansion && readOnlyUser) {
    return { answer: viewerCannotWrite(user!, '/categorize'), sessionId: callerSessionId(sessionId, user) };
  }
  if ('action' in expansion) {
    // "/categorize" is a run like any other message: one at a time, owned by whoever typed it, and cancellable
    // (deactivation of its owner, auth switched on under an anonymous run, a replaced session).
    if (activeChatRun) {
      logger.warn(`Dashboard chat: refused /categorize while another run is active`);
      return { answer: CHAT_BUSY_MESSAGE, sessionId: callerSessionId(sessionId, user), busy: true };
    }
    const controller = new AbortController();
    const runDb = chatDb;
    // Asked before each batch writes (#165): an owner who lost write rights, or Agent access switched off, stops it.
    const mayWrite = () => {
      if (chatMayUseTools() && runMayWrite(runDb, user)) return true;
      controller.abort();
      return false;
    };
    const categorizing = runCategorizeCommand(expansion.limit, controller.signal, mayWrite);
    const settled: Promise<void> = categorizing.then(() => {}, () => {}).finally(() => {
      if (activeChatRun !== settled) return; // the session was replaced meanwhile
      activeChatRun = null;
      cancelActiveRun = null;
      revokeActiveRunWrites = null;
      chatRunOwner = null;
    });
    activeChatRun = settled;
    cancelActiveRun = () => controller.abort();
    revokeActiveRunWrites = cancelActiveRun; // a "/categorize" only writes
    chatRunOwner = user;
    // A run in which the model answered no batch (it could not be reached, the tool failed) is marked like a
    // failed agent turn, so no provenance badge claims a model answered it (#177).
    const outcome = await categorizing;
    if (!chatMayUseTools()) return accessOffReply(sessionId, user);
    return {
      answer: outcome.answer,
      sessionId: callerSessionId(sessionId, user),
      ...(outcome.failed ? { failed: true as const } : {}),
    };
  }
  query = contextBlock ? `${contextBlock}${expansion.query}` : expansion.query;

  if (!agentRunner || !chatHistory) {
    logger.warn(`Dashboard chat: session not initialized`);
    return { answer: 'Chat session not initialized.', sessionId: null, failed: true };
  }

  // One run at a time (see activeChatRun). Checked before anything touches
  // the shared runner or history (model refresh, session switch).
  if (activeChatRun) {
    logger.warn(`Dashboard chat: refused a concurrent message while another run is active`);
    return { answer: CHAT_BUSY_MESSAGE, sessionId: callerSessionId(sessionId, user), busy: true };
  }

  // Per-message resolution: a chat-model change (panel write, TUI /model
  // switch, hand-edited settings) applies to the very next message without a
  // restart — the agent runner is re-configured and the background
  // summarize/relevance consumers follow chatHistory's model.
  refreshChatModel();

  // The in-memory conversation follows the session owner too (not only the DB rows): a turn by another user, or in
  // another session, starts from an empty history, so nobody's turns reach another user's agent prompt.
  chatHistory.scopeContext(user?.id ?? null, sessionId ?? null);
  if (sessionId) {
    chatHistory.setSessionId(sessionId);
    logger.debug(`Dashboard chat: switched to session ${sessionId}`);
  } else if (options.newSession) {
    chatHistory.startSession(user?.id ?? null);
  } else if (user && !callerSessionId(undefined, user)) {
    // No session named and the current one is another user's: this user's turn starts a session of their own.
    chatHistory.startSession(user.id);
  }

  logger.info(`Dashboard chat query`, { query: query.slice(0, 200), sessionId: sessionId ?? chatHistory.getSessionId() });
  const startTime = Date.now();

  const runner = agentRunner;
  const runDb = chatDb;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  chatRunOwner = user;
  cancelActiveRun = () => runner.cancelExecution();
  revokeActiveRunWrites = () => {
    const requestId = runner.pendingApprovalId;
    retireBinding(chatDb, 'role_changed');
    if (requestId) runner.respondToApproval('deny', requestId);
  };
  // A writer's run re-checks its owner at every write it makes (#165), so rights lost mid-run are honoured.
  // Its 'allow-session' approvals are its owner's alone (#172); with auth off the owner is null, as before.
  const mayWrite = () => chatMayUseTools() && runMayWrite(runDb, user);
  // Every tool call, read or write, asks the Agent access switch again at the moment it would run.
  const mayUseTools = chatMayUseTools;
  const run = runner.runQuery(
    query,
    readOnlyUser ? { approvals: 'deny', mayUseTools } : { mayWrite, mayUseTools, userId: user?.id ?? null },
  );
  const settled: Promise<void> = run.then(
    () => {},
    () => {},
  ).finally(() => {
    if (activeChatRun !== settled) return; // the session was replaced meanwhile
    activeChatRun = null;
    cancelActiveRun = null;
    revokeActiveRunWrites = null;
    // The owner applies only to the run it started (held until the run settles, which can outlast the
    // request after the deadline); never leave it behind for the next caller.
    chatRunOwner = null;
    // The run is over: no card of it may stay approvable.
    if (runner === agentRunner) retireBinding(chatDb, 'run ended');
  });
  activeChatRun = settled;
  try {
    const timedOut = new Promise<'timeout'>((resolve) => {
      deadline = setTimeout(() => resolve('timeout'), chatDeadlineMs);
    });
    const result = await Promise.race([run, timedOut]);
    const durationMs = Date.now() - startTime;
    // Switched off while the run was in flight: its next tool call was refused (or it was stopped by
    // stopChatForKillSwitch), and whatever it read before the flip is dropped, not answered from.
    if (!chatMayUseTools()) {
      if (result === 'timeout') runner.cancelExecution();
      logger.info(`Dashboard chat: run ended by agent access being switched off`, { durationMs: Date.now() - startTime });
      return accessOffReply(undefined, user, chatHistory.getSessionId() ?? null);
    }
    if (result === 'timeout') {
      // Stops the agent loop and denies any pending approval (its card is
      // expired by the runner change listener). An in-flight local inference
      // call cannot be interrupted, but the request settles; the run keeps the
      // chat busy until it has wound down.
      runner.cancelExecution();
      const minutes = Math.round(chatDeadlineMs / 60_000);
      logger.error(`Dashboard chat deadline exceeded`, { durationMs });
      return {
        answer: `Error: The request did not finish within ${minutes >= 1 ? `${minutes} minutes` : `${chatDeadlineMs} ms`} and was cancelled. ` +
          'A local model may be too slow for this request — try a shorter question or a cloud model.',
        sessionId: chatHistory.getSessionId() ?? null,
        failed: true,
      };
    }
    // runQuery reports its own failures through `error` and resolves undefined.
    // A denied approval also ends the turn with no answer — say so (#152).
    const denied = runner.lastDeniedTools.at(-1);
    const answer =
      result?.answer ??
      (runner.error
        ? `Error: ${formatUserFacingError(runner.error)}`
        : denied
          ? readOnlyUser
            ? viewerCannotWrite(user!, denied)
            : user && !mayWrite()
              ? writeRightsLost(denied)
              : `Cancelled — you denied ${denied}.`
          : 'No response generated.');
    // A turn nothing answered (the model call failed, or no answer at all) is marked, so the
    // browser shows no provenance badge on it (#177). A denied write is the user's own choice: unmarked.
    const failed = result ? result.failed === true : Boolean(runner.error) || !denied;
    logger.info(`Dashboard chat response`, { durationMs, answerChars: answer.length, failed });
    return { answer, sessionId: chatHistory.getSessionId() ?? null, ...(failed ? { failed: true as const } : {}) };
  } catch (err) {
    const durationMs = Date.now() - startTime;
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error(`Dashboard chat error`, { durationMs, error: errorMsg });
    // The raw message (e.g. "[Ollama API] model 'qwen3:8b' not found") stays in the log; the
    // browser gets the plain-language version with the step that fixes it (#182).
    return { answer: `Error: ${formatUserFacingError(errorMsg)}`, sessionId: chatHistory.getSessionId() ?? null, failed: true };
  } finally {
    clearTimeout(deadline);
  }
}

/**
 * The session a reply names: the one the caller sent or, if none, the server's current session only when the caller
 * may use it (auth.ts mayUseChatSession). A user is never handed, and never appends to, another user's session.
 */
function callerSessionId(sessionId: string | undefined, user: ChatUser | null): string | null {
  if (sessionId) return sessionId;
  const current = chatHistory?.getSessionId() ?? null;
  return current && (!user || (chatDb !== null && mayUseChatSession(chatDb, current, user))) ? current : null;
}

/**
 * The reply to a chat turn while Agent access is off. No model answered it (so no provenance badge), and
 * `agentAccessOff` lets the Chat tab show its notice by the composer at once.
 */
function accessOffReply(
  sessionId: string | undefined, user: ChatUser | null, session: string | null = callerSessionId(sessionId, user),
): { answer: string; sessionId: string | null; failed: true; agentAccessOff: true } {
  return { answer: CHAT_AGENT_ACCESS_OFF_ANSWER, sessionId: session, failed: true, agentAccessOff: true };
}

/** Answer for a write a read-only dashboard user asked for (#156). */
function viewerCannotWrite(user: ChatUser, what: string): string {
  return `Not allowed — your dashboard role (${user.role}) cannot make changes, so ${what} was not run. ` +
    'Nothing was changed. Ask an admin to do this.';
}

/** Answer for a write refused because the run's owner lost write rights while it ran (#165). */
function writeRightsLost(what: string): string {
  return `Not allowed — your account can no longer make changes (its role changed while this message ran), so ${what} was not run. ` +
    'Anything changed before that stays as it is. Ask an admin to do this.';
}

/**
 * A bare "/categorize" on a local model does this many transactions per run:
 * at ~15s per batch of 10, a backlog of hundreds would otherwise keep the chat
 * silent for twenty minutes or more. The answer says how many remain.
 */
const LOCAL_CATEGORIZE_CHUNK = 50;

/**
 * Progress of the /categorize run in flight (null when none). Module-level
 * like the rest of the chat state: the dashboard runs one chat request at a
 * time, and GET /api/chat/progress lets the UI show it while POST /api/chat
 * is still pending.
 */
let categorizeProgress: ToolProgress | null = null;

const CATEGORIZE_CANCELLED_MESSAGE =
  '**Categorization cancelled.** It was stopped before it finished (the account that started it was deactivated ' +
  'or can no longer make changes, or dashboard login was switched on while it ran). Rows it had already categorized ' +
  'stay as they are; nothing further was changed.';

/** Live batch progress of the running /categorize, or null (route + test accessor). */
export function getCategorizeProgress(): ToolProgress | null {
  return categorizeProgress;
}

/**
 * "/categorize [n]": the categorize tool, called directly — the same path as
 * the terminal's /categorize (src/cli.ts). Typing the command is the consent,
 * so there is no approval round-trip, and the categorizer's own small batch
 * prompt is used instead of the agent's full tool-schema prompt. Failures
 * always come back as an answer, with `failed` set when nothing answered the
 * run (#177): the tool threw or reported an error, or every batch failed and
 * none was applied or routed for review. A cancel is not marked (like a denied
 * write, it is a stop, not a failure), and neither is a run that applied some
 * rows despite batch errors.
 */
async function runCategorizeCommand(
  limit: number | undefined, signal: AbortSignal, mayWrite: () => boolean,
): Promise<{ answer: string; failed?: true }> {
  const startTime = Date.now();
  const local = resolveProvider(getTaskModel('categorization')).id === 'transformers';
  const effectiveLimit = limit ?? (local ? LOCAL_CATEGORIZE_CHUNK : undefined);
  categorizeProgress = null;
  try {
    const resultJson = await categorizeTool.func(
      { ...(effectiveLimit !== undefined ? { limit: effectiveLimit } : {}), skipPendingReview: true },
      { onProgress: (p) => { categorizeProgress = p; }, signal, mayWrite },
    );
    const data = parseCategorizeResult(resultJson);
    let answer = formatCategorizeSummary(data, { errorDetail: true });
    const remaining = data.stillUncategorized ?? 0;
    const held = Math.min(data.pendingReview ?? 0, remaining);
    // Nothing was attempted and only held rows remain: the tool's message already says so.
    const nothingToDo = data.categorized === 0 && !data.totalUncategorized;
    if (!nothingToDo && remaining > 0 && (held > 0 || effectiveLimit !== undefined)) {
      answer += `\n\n${remaining} transactions are still uncategorized` +
        (held > 0 ? ` (${held} of them waiting in the Review tab)` : '');
      // Held rows are skipped, so only the rest has a next chunk to run.
      answer += effectiveLimit !== undefined && remaining > held
        ? ` — send \`/categorize\` again for the next ${effectiveLimit}.`
        : '.';
    }
    const failed = Boolean(data.error) || (!data.categorized && !data.routedForReview && Boolean(data.errors?.length));
    logger.info(`Dashboard /categorize`, { durationMs: Date.now() - startTime, limit: effectiveLimit, remaining, failed });
    return failed ? { answer, failed: true } : { answer };
  } catch (err) {
    if (signal.aborted) {
      logger.info(`Dashboard /categorize cancelled`, { durationMs: Date.now() - startTime });
      return { answer: CATEGORIZE_CANCELLED_MESSAGE };
    }
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error(`Dashboard /categorize error`, { durationMs: Date.now() - startTime, error: errorMsg });
    return { answer: `**Categorization failed:** ${formatUserFacingError(errorMsg)}`, failed: true };
  } finally {
    categorizeProgress = null;
  }
}
