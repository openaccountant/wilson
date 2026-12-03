import type { Database } from '../db/compat-sqlite.js';
import { resolve as resolvePath, sep as pathSep } from 'node:path';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { getDashboardHtml } from './html.js';
import { compressBytes, negotiateEncoding, varyWithEncoding, type Encoding } from './compression.js';
import { extractEmbeddedDir, readEmbeddedText } from '../utils/embedded-assets.js';
import { consumeInitialAdminPasswordFile } from './bootstrap.js';
import {
  apiSummary, apiPnl, apiBudgets, apiCoverage, apiBudgetLimits, apiCategories, apiCategoryOptions, apiSpendingBreakdown, apiSpendingSeries, apiSavings, apiCashflowMonthly, apiAlerts,
  apiTransactions, apiSemanticSearch, apiExportCsv, apiExportXlsx, apiExportPnlCsv, apiExportNetWorthCsv,
  apiLogs, apiChatHistory, apiChatSessions, apiChatSessionHistory,
  apiLocalChatConfig, apiRecordLocalChatMessage, MAX_CHAT_QUERY_CHARS, apiModels, apiSetTaskModel,
  type SetTaskModelBody,
  apiDemoShowdownSamples, apiDemoShowdownCloud, apiDemoShowdownLocal, apiDemoShowdownBrowserTrace,
  apiUpdateTransaction, apiDeleteTransaction,
  apiTraces, apiTraceStats,
  apiAccounts, apiCreateAccount, apiNetWorth, apiNetWorthTrend, apiAccountTransactions, apiSpendingByInstitution,
  apiInteractions, apiInteractionDetail, apiRunInteractions,
  apiAnnotateInteraction, apiAnnotationStats,
  apiDailySpending, apiStreak, apiWeeklySummary, apiBudgetCountdown,
  apiGoals, apiGoalSnapshots,
  apiMemories, apiAddMemory, apiDeactivateMemory,
  apiGetCustomPrompt, apiSetCustomPrompt,
  apiEntities, apiCreateEntity, apiUpdateEntity, apiDeleteEntity,
  apiImport, apiDemoTraceStep, type ImportRequestBody,
  apiReviewQueue, apiReviewQueueStatus, apiConfirmReview, apiCorrectReview, apiSetBudget, apiUpdateGoal,
  apiDemoPrivacyStart, apiDemoPrivacyLedger, apiDemoPrivacyExhibit,
  apiSkills, apiMerchants,
} from './api.js';
import { validateMentions, resolveMentionContext } from './mentions.js';
import { isBadRequest, outOfRangeInt } from './spending-params.js';
import { checkTransactionListParams } from './transactions-query.js';
import { HttpError, checkBody, jsonBody, jsonValue } from './http-errors.js';
import { z } from 'zod';
import { buildHandoffContext, serverReadExecutor } from './local-handoff.js';
import { apiDemoAutoBookCandidates } from '../demo/auto-book.js';
import type { EmbedFn } from '../demo/statement-trace.js';
import { exportSftJsonl, exportDpoJsonl, getTrainingStats, exportProvenance, type ExportQualifyOptions } from '../training/export.js';
import { annotateAgentPresent, handleJudgementRoute } from './judgement-routes.js';
import { buildScheduleC, scheduleCToCsv, scheduleCToXlsxBuffer } from '../tools/tax/schedule-c.js';
import { hasLicense } from '../licensing/license.js';
import { getCheckoutUrl } from '../licensing/upsell.js';
import { initChatSession, handleChatMessage, getCategorizeProgress, nextChatModelId, nextChatModelInfo, serverChatModelInfo } from './chat.js';
import { CHAT_AGENT_ACCESS_OFF_ANSWER } from './ui/src/lib/agentAccessCopy.js';
import {
  isAuthEnabled, enableAuth, disableAuth, lanAuthReady, hasActiveAdmin,
  listUsers, getUserCount, deactivateUser, LastAdminError, hashPassword, insertUser, createFirstAdmin,
  verifyLogin, validateToken, revokeToken, cleanExpiredSessions, canWrite, mayUseChatSession,
  verifyCurrentPassword, applyPasswordChange, MIN_PASSWORD_LENGTH,
  type DashboardUser,
} from './auth.js';
import {
  getActiveDb, getOpenDbs, switchProfile, peekProfileDb, getAvailableProfiles, getCurrentProfileName, setInitialProfile,
} from './db-manager.js';
import {
  checkHost, checkStateChange, corsHeaders, isAllowedOrigin, isLoopbackBind, isLoopbackPeer, requireBrowserProof,
} from './origin-gate.js';
import { getGlobalAgentState, isAgentAccessEnabled } from '../mcp/global-state.js';
import { handleMcpRoute } from './mcp-routes.js';
import { bodyCapFor, isStateChanging, readBodyThenRecheck } from './write-recheck.js';
import { handleSyncRoute, syncCorsHeaders } from './sync-routes.js';
import { handleMcpHttpRequest } from '../mcp/http-server.js';
import { isAgentPresent, revokeGrantsForUser } from '../mcp/store.js';
import { runMcpMaintenance, runMcpMaintenanceAll, MAINTENANCE_INTERVAL_MS } from '../mcp/maintenance.js';
import { appendRestExportAudit, appendRestWriteAudit } from '../mcp/audit.js';
import { handlePrelabelRoute } from '../prelabel/routes.js';

const DEFAULT_PORT = 3141;

/** The 6-hourly MCP housekeeping timer for each running server, so stopDashboardServer can clear it. */
const maintenanceTimers = new WeakMap<object, ReturnType<typeof setInterval>>();

/**
 * Paths whose own auth model replaces the dashboard bearer-token check:
 * `/mcp` authenticates each call with its own grant-bound bearer token
 * (see src/mcp/http-server.ts), not the dashboard_sessions token — an
 * external MCP client like Hronaut has no dashboard login of its own.
 */
const MCP_HTTP_PATH = '/mcp';

/**
 * Bun's idle timeout is per connection and its maximum is 255 s. A `/mcp` tool
 * call that waits for a human to approve a card holds its connection open for up
 * to 240 s (see MUTATION_APPROVAL_WAIT_MS in src/mcp/http-server.ts), so the
 * default 10 s would cut it off.
 */
export const DASHBOARD_IDLE_TIMEOUT_S = 255;

const LOOPBACK_DEFAULT = '127.0.0.1';

/** `WILSON_DASHBOARD_HOST`, else `dashboardHost` in agent-access.json, else loopback. Read once at startup. */
function resolveBindHost(): string {
  return process.env.WILSON_DASHBOARD_HOST?.trim() || getGlobalAgentState().dashboardHost || LOOPBACK_DEFAULT;
}

/**
 * Bundle webmcp-bridge.ts into browser-runnable JS once, at server startup.
 * A compiled binary has no source to bundle, so it carries the script prebuilt
 * by scripts/build-binaries.ts instead.
 */
async function buildWebMcpBridgeScript(): Promise<string> {
  const prebuilt = await readEmbeddedText('src/dashboard/webmcp-bridge.js');
  if (prebuilt !== null) return prebuilt;
  try {
    const result = await Bun.build({
      entrypoints: [fileURLToPath(new URL('./webmcp-bridge.ts', import.meta.url))],
      target: 'browser',
      minify: false,
    });
    const output = result.outputs[0];
    return output ? await output.text() : '';
  } catch (err) {
    console.error('[webmcp-bridge] failed to build bridge script:', err);
    return '';
  }
}

/** Injects the WebMCP bridge <script> tag into either the React build or the legacy HTML. */
function injectWebMcpBridge(html: string, port: number): string {
  const tag = `<script src="/webmcp-bridge.js" data-port="${port}" defer></script>`;
  if (html.includes('</body>')) return html.replace('</body>', `${tag}</body>`);
  return html + tag;
}

// ── Static assets ───────────────────────────────────────────────────────────

/** Output of the hybrid vite build (`npm run build:hybrid` in src/dashboard/ui). */
// fileURLToPath, not .pathname: on Windows .pathname is `/C:/...`, and anywhere it keeps %20 for spaces.
// A compiled binary carries these builds embedded (scripts/build-binaries.ts) and extracts them on first use.
export const DASHBOARD_ASSETS_DIR =
  extractEmbeddedDir('src/dashboard/ui/dist-hybrid') ?? fileURLToPath(new URL('./ui/dist-hybrid/', import.meta.url));

/**
 * URL prefix and directory of the React dashboard's content-hashed build output (`assetsDir` in
 * src/dashboard/ui/vite.config.ts): the entry chunk, CSS, one chunk per tab, the mirror worker and
 * the wa-sqlite wasm. index.html only references these; nothing is inlined into it.
 */
export const DASHBOARD_APP_PREFIX = '/_app/';
export const DASHBOARD_APP_DIR =
  extractEmbeddedDir('src/dashboard/ui/dist/_app') ?? fileURLToPath(new URL('./ui/dist/_app/', import.meta.url));

/** A hashed file never changes under the same name, so a browser may keep it for a year without asking again. */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** Vite's `[name]-[hash].[ext]` (an 8-character base64url hash). Only such a name is sent as immutable. */
const HASHED_ASSET_NAME = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

const ASSET_MIME_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** Types worth compressing; fonts and images are already compressed, so they go out as-is. */
const COMPRESSIBLE_ASSET_EXTS = new Set(['.js', '.mjs', '.css', '.wasm', '.json', '.svg']);

/** Compressed asset bodies, keyed by path + encoding and stamped with the file's mtime/size so a rebuild is picked up. */
const assetCompressionCache = new Map<string, { stamp: string; body: Promise<Uint8Array<ArrayBuffer>> }>();

export interface ServeAssetOptions {
  /** URL prefix the file name follows (default `/assets/`). */
  prefix?: string;
  /** Send content-hashed names with `Cache-Control: immutable` (the /_app/ build); anything else gets `no-cache`. */
  immutableHashed?: boolean;
}

/**
 * Serve a build-output file under a public static prefix: /assets/ (the hybrid build) or /_app/
 * (the React dashboard's hashed chunks).
 *
 * These must be public (no auth): the page's own module scripts, the hybrid chunk and the mirror
 * worker load before (or without) a login and cannot attach an Authorization header, and the
 * onnxruntime-web binaries are fetched by ORT itself. They are build artifacts only, identical for
 * every user, so serving them pre-login leaks nothing the public npm package does not already hold.
 * A 404 under /assets/ is the normal "hybrid not built" state; the client treats a failed chunk load
 * as capability-unavailable and silently uses the server path.
 *
 * Rejects path traversal: the resolved path must stay inside `dir` and be a regular file.
 */
export async function serveDashboardAsset(
  pathname: string,
  dir: string,
  headers: Record<string, string>,
  acceptEncoding?: string | null,
  options: ServeAssetOptions = {},
): Promise<Response> {
  const prefix = options.prefix ?? '/assets/';
  const notFound = () => new Response('Not Found', { status: 404, headers });

  if (!pathname.startsWith(prefix)) return notFound();
  const rel = pathname.slice(prefix.length);
  if (!rel || rel.includes('\0') || rel.includes('\\')) return notFound();

  const root = resolvePath(dir);
  const resolved = resolvePath(root, rel);
  if (resolved === root || !resolved.startsWith(root + pathSep)) return notFound();

  try {
    if (!(await stat(resolved)).isFile()) return notFound();
  } catch {
    return notFound();
  }
  const file = Bun.file(resolved);

  const ext = resolved.slice(resolved.lastIndexOf('.'));
  const contentType = ASSET_MIME_TYPES[ext] ?? 'application/octet-stream';
  const cacheHeaders: Record<string, string> = options.immutableHashed
    ? { 'Cache-Control': HASHED_ASSET_NAME.test(resolved) ? IMMUTABLE_CACHE_CONTROL : 'no-cache' }
    : {};
  const baseHeaders = { ...headers, ...cacheHeaders, 'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff' };
  const encoding = COMPRESSIBLE_ASSET_EXTS.has(ext) ? negotiateEncoding(acceptEncoding) : null;
  if (!encoding) {
    // Compressible types vary by Accept-Encoding even when sent identity, so a shared cache never mixes them up.
    const plainHeaders: Record<string, string> = { ...baseHeaders };
    if (COMPRESSIBLE_ASSET_EXTS.has(ext)) plainHeaders.Vary = varyWithEncoding(headers.Vary);
    return new Response(file, { headers: plainHeaders });
  }

  const cacheKey = `${resolved}\0${encoding}`;
  const stamp = `${file.lastModified}:${file.size}`;
  let cached = assetCompressionCache.get(cacheKey);
  if (!cached || cached.stamp !== stamp) {
    // Cache the in-flight promise so concurrent first requests share one job; drop it on failure so a retry can succeed.
    const job = file.arrayBuffer().then((buf) => compressBytes(new Uint8Array(buf), encoding));
    cached = { stamp, body: job };
    assetCompressionCache.set(cacheKey, cached);
    job.catch(() => { if (assetCompressionCache.get(cacheKey)?.body === job) assetCompressionCache.delete(cacheKey); });
  }
  return new Response(await cached.body, {
    headers: {
      ...baseHeaders,
      'Content-Encoding': encoding,
      Vary: varyWithEncoding(headers.Vary),
    },
  });
}

// Profile names become path segments (see resolveProfile in profile/context.ts),
// so the HTTP API validates them — unlike the CLI's --profile flag, this accepts
// arbitrary input over the network and must not allow "../" traversal.
const PROFILE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

// ── RBAC ────────────────────────────────────────────────────────────────────

type Role = 'admin' | 'viewer';

/** Auth routes that need no token (they establish or report a login, so there is none to re-check). */
const PUBLIC_AUTH_PATHS = ['/api/auth/status', '/api/auth/setup', '/api/auth/login'];
function isPublicAuthPath(path: string): boolean {
  return PUBLIC_AUTH_PATHS.includes(path);
}

/** Routes that expose recorded LLM interactions (prompts, replies, tool results) or data derived from them. */
export function isTrainingDataPath(path: string): boolean {
  return (
    path === '/api/interactions' ||
    path.startsWith('/api/interactions/') ||
    path === '/api/judgements' ||
    path.startsWith('/api/judgements/') ||
    path === '/api/annotations/stats' ||
    path.startsWith('/api/export/training/')
  );
}

function canManageUsers(role: Role): boolean {
  return role === 'admin';
}

/**
 * A hostile page must not be able to frame the dashboard: a framed page is same-origin
 * with itself, so it would pass the browser-proof gate and could show the user's approval
 * cards and kill-switch controls under an attacker's overlay (clickjacking). Sent on every
 * response, API and static assets included.
 */
export const ANTI_FRAMING_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
};

function withAntiFraming(res: Response): Response {
  try {
    for (const [k, v] of Object.entries(ANTI_FRAMING_HEADERS)) res.headers.set(k, v);
    return res;
  } catch {
    // Immutable headers (a proxied or already-sent response): rebuild around the same body.
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(ANTI_FRAMING_HEADERS)) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

// ── Server ──────────────────────────────────────────────────────────────────

/**
 * Start the dashboard HTTP server.
 * Supports optional auth/RBAC and multi-profile DB switching.
 */
export interface DashboardServerOptions {
  /**
   * Injectable embed function for the Demo tab's statement trace chain
   * (tests inject a deterministic fake embedder so no model download happens).
   * Production default is the local embedTexts engine.
   */
  traceEmbed?: EmbedFn;
  /**
   * Bind address. Defaults to `WILSON_DASHBOARD_HOST`, then `dashboardHost` in
   * `~/.openaccountant/agent-access.json`, then 127.0.0.1. A non-loopback bind
   * is the "LAN mode": it refuses to start, and answers 503, while the active
   * profile has dashboard auth off.
   */
  hostname?: string;
}

/** A request's JSON body, or `null` when it is missing or malformed (the route's schema then answers 400). */
// Field types of the auth, profile and chat write bodies. A wrong type is a 400 with zod's message before any
// hash, SQLite bind or chat run sees it (an object username was a bind 500; a number one became user "5").
const CredentialsBody = z.object({
  username: z.string().optional(),
  password: z.string().optional(),
  role: z.enum(['admin', 'viewer']).optional(),
});
const AuthConfigBody = z.object({ auth_enabled: z.boolean().optional() });
const ProfileSwitchBody = z.object({ name: z.string().optional() });
const ChatSessionBody = z.object({ sessionId: z.string().nullable().optional(), newSession: z.boolean().optional() });

async function readJsonBody(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

/** Each of these is a separate, explicit per-export opt-in; anything but the literal "true" is off. */
function trainingExportFlags(url: URL): ExportQualifyOptions {
  return {
    includeJudge: url.searchParams.get('includeJudge') === 'true',
    includeAgentPresent: url.searchParams.get('includeAgentPresent') === 'true',
    includeHandoff: url.searchParams.get('includeHandoff') === 'true',
  };
}

export async function startDashboardServer(db: Database, preferredPort?: number, options?: DashboardServerOptions) {
  const traceEmbed = options?.traceEmbed;
  const port = preferredPort ?? DEFAULT_PORT;

  // The bind address is read once, here: a profile switch cannot change it.
  const hostname = options?.hostname ?? resolveBindHost();
  const lanMode = !isLoopbackBind(hostname);
  if (lanMode && !lanAuthReady(db)) {
    throw new Error(
      `Refusing to bind the dashboard to ${hostname} until dashboard auth is on AND an active admin user exists for this profile. ` +
      'Start on 127.0.0.1, create the admin account (the dashboard asks on first visit) and enable auth, then bind to the network. ' +
      'Turning auth on with no users is not enough: the first caller of /api/auth/setup would become admin.'
    );
  }

  // Load the React dashboard build (index.html; its scripts and styles are hashed files under /_app/):
  // embedded in a compiled binary, else from the source tree, else fall back to legacy html.ts.
  let reactDashboardHtml: string | null = await readEmbeddedText('src/dashboard/ui/dist/index.html');
  if (reactDashboardHtml === null) {
    try {
      reactDashboardHtml = await Bun.file(
        new URL('./ui/dist/index.html', import.meta.url)
      ).text();
    } catch {
      // React build not available — fall back to legacy getDashboardHtml()
    }
  }

  // The served page (HTML + bridge tag) and its compressed bodies, filled on first request.
  let pageHtml: string | null = null;
  const pageBodies = new Map<Encoding, Promise<Uint8Array<ArrayBuffer>>>();
  const bridgeBodies = new Map<Encoding, Promise<Uint8Array<ArrayBuffer>>>();

  // Bundle the WebMCP bridge once at startup — deliberately independent of
  // the React dashboard build so the bridge works whether or not `ui/dist`
  // exists. Injected into whichever HTML the page route returns below.
  const webMcpBridgeScript = await buildWebMcpBridgeScript();

  // Set up initial DB in manager and chat session
  setInitialProfile(getCurrentProfileName(), db);
  initChatSession(db);

  // Clean expired sessions on startup
  try { cleanExpiredSessions(db); } catch { /* table may not exist yet */ }

  // WebMCP housekeeping (expired grants, tokens, old operations, audit retention) at startup and every 6 h.
  runMcpMaintenance(db);

  const handleRequest = async (req: Request, bunServer: { requestIP(req: Request): { address: string } | null; timeout(req: Request, seconds: number): void }): Promise<Response> => {
      // `port` may be 0 (ephemeral, e.g. in tests) — server.port is the actual
      // bound port once Bun.serve has returned, which is what a real request's
      // Origin header will contain. `server` is safe to reference here even
      // though it's declared by this same Bun.serve(...) call: fetch only
      // ever runs after that assignment has completed.
      const actualPort = server.port ?? port;

      // DNS rebinding: only our own loopback names (or an allowlisted Host) may address this server.
      // Applies to every path, the HTML page and the bridge script included.
      // This runs before the URL is parsed: a malformed Host makes `req.url` unparseable.
      const hostDenied = checkHost(req, actualPort);
      if (hostDenied) return hostDenied;

      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        return new Response(null, { status: 400 });
      }
      const path = url.pathname;

      // CORS reflects an allowlisted Origin and nothing else. There is no wildcard.
      const requestOrigin = req.headers.get('Origin');
      const headers: Record<string, string> = {
        // The reflected origin differs per request, so a cache must key on it.
        Vary: 'Origin',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, X-Wilson-Agent-Session',
        ...corsHeaders(actualPort, requestOrigin),
      };
      if (path.startsWith('/api/sync/')) {
        // Raw ledger rows for the mirror: never the wildcard (see sync-routes.ts).
        for (const k of Object.keys(headers)) delete headers[k];
        Object.assign(headers, syncCorsHeaders(actualPort, req.headers.get('Origin')));
      }

      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers });
      }

      // `/mcp` authenticates with a client token, so the state-change rule below does not apply
      // to it, but a browser page from another origin must not be able to reach it either.
      if (path === MCP_HTTP_PATH && requestOrigin !== null && !isAllowedOrigin(requestOrigin, actualPort)) {
        return Response.json(
          { jsonrpc: '2.0', error: { code: -32000, message: 'Origin not allowed' }, id: null },
          { status: 403, headers }
        );
      }

      const stateDenied = checkStateChange(req, path, actualPort);
      if (stateDenied) {
        for (const [k, v] of Object.entries(headers)) stateDenied.headers.set(k, v);
        return stateDenied;
      }

      try {
        // Get active DB (may change after profile switch)
        const activeDb = getActiveDb();

        // LAN rule, checked on EVERY request: auth is per profile, so a switch (or an admin turning
        // auth off) can leave the served profile open while the socket is reachable from the network.
        if (lanMode && !lanAuthReady(activeDb)) {
          return Response.json(
            { error: { code: 'lan_auth_required', message: 'This profile needs dashboard auth enabled and an active admin user before it can be used over the network.' } },
            { status: 503, headers }
          );
        }

        // ── Static build assets (public) ──────────────────────────────
        // Module scripts, workers and ORT's own wasm fetches cannot send auth
        // headers, so /assets/* (hybrid build) and /_app/* (the dashboard's
        // hashed chunks) are served without the auth middleware (same treatment
        // as the HTML page). Contents are build artifacts only. Only GET/HEAD.
        if (path.startsWith('/assets/') || path.startsWith(DASHBOARD_APP_PREFIX)) {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            return new Response('Method Not Allowed', { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
          }
          return path.startsWith(DASHBOARD_APP_PREFIX)
            ? serveDashboardAsset(path, DASHBOARD_APP_DIR, headers, req.headers.get('Accept-Encoding'), { prefix: DASHBOARD_APP_PREFIX, immutableHashed: true })
            : serveDashboardAsset(path, DASHBOARD_ASSETS_DIR, headers, req.headers.get('Accept-Encoding'));
        }

        // ── Auth middleware ──────────────────────────────────────────
        let currentUser: DashboardUser | null = null;
        let bearerToken: string | null = null;
        const authEnabled = isAuthEnabled(activeDb);

        if (authEnabled) {
          // The bearer comes from the Authorization header. A `?token=` query token is accepted
          // only for GET /api/export/* downloads (an <a href> cannot send a header); anywhere else
          // it would put a credential in logs and Referer headers for no reason.
          const authHeader = req.headers.get('Authorization');
          const isExportDownload = req.method === 'GET' && path.startsWith('/api/export/');
          const token = authHeader?.startsWith('Bearer ')
            ? authHeader.slice(7)
            : isExportDownload ? url.searchParams.get('token') : null;

          bearerToken = token;
          if (token) {
            currentUser = validateToken(activeDb, token);
          }

          // Public auth routes (no token required)
          const isPublicAuth = isPublicAuthPath(path);
          const isHtmlPage = path === '/' || path === '/index.html' || path === '/webmcp-bridge.js';
          // /mcp authenticates each call with its own grant-bound bearer token
          // (see src/mcp/http-server.ts) — an external MCP client has no
          // dashboard login to present here.
          const isMcpHttp = path === MCP_HTTP_PATH;

          if (!isPublicAuth && !isHtmlPage && !isMcpHttp && !currentUser) {
            return Response.json(
              { error: 'Unauthorized' },
              { status: 401, headers }
            );
          }
        }

        // `authEnabled` is what the middleware saw when this request arrived.
        // A route that awaits its body (or a password hash) before writing
        // can find auth turned on by another request in between; one that
        // got past the middleware with no login must then be refused.
        const authTurnedOnMidRequest = () => !authEnabled && isAuthEnabled(activeDb);
        const unauthorized = () => Response.json({ error: 'Unauthorized' }, { status: 401, headers });
        const profileChanged = () => Response.json(
          { error: 'The active profile changed while this request was in flight, so it was not run. Nothing was changed; send it again on the current profile.' },
          { status: 409, headers },
        );

        // What this request arrived with. A login-less request (auth off, or a public auth route)
        // has nothing to re-validate beyond the profile and the auth flag.
        const arrivedUser = currentUser;
        const arrivedToken = bearerToken;
        const hasLogin = authEnabled && arrivedUser !== null && arrivedToken !== null && !isPublicAuthPath(path);

        /**
         * Is this request still what it was when its headers arrived? Anything that awaits between the
         * middleware and a write (the body, a password hash, a handoff build) asks again before writing:
         *  - The active profile changed: the middleware authenticated against `activeDb`, but the chat runner
         *    and the agent tools follow the CURRENT profile, so a request that outlives a switch would run on
         *    a profile whose login it never presented ('profile_changed', 409).
         *  - It arrived with auth off and auth is on now: it carries no login ('unauthorized').
         *  - It arrived with a login that is gone or belongs to someone else now (deactivated, logged out,
         *    expired): an offboarded admin must not finish a held write ('unauthorized'). A still-valid login
         *    replaces `currentUser`, so a role change mid-request is honoured by the route's own canWrite checks.
         */
        const recheck = (): 'profile_changed' | 'unauthorized' | null => {
          if (getActiveDb() !== activeDb) return 'profile_changed';
          if (authTurnedOnMidRequest()) return 'unauthorized';
          if (hasLogin) {
            const fresh = validateToken(activeDb, arrivedToken!);
            if (!fresh || fresh.id !== arrivedUser!.id) return 'unauthorized';
            currentUser = fresh;
          }
          return null;
        };
        const refusal = (reason: 'profile_changed' | 'unauthorized') => (reason === 'profile_changed' ? profileChanged() : unauthorized());

        // One write-time re-check for every state-changing route (#157): the body is read here, once,
        // before any route sees it, and the request is refused if its authority changed meanwhile.
        // `/mcp` is excluded because it authenticates each call with its own client token and reads its
        // own body; the public auth routes (status, setup, login) carry no login to re-check, but their
        // body is still read here so the size cap holds for them too. A body over the cap (1 MB of JSON;
        // statement imports keep Bun's own limit) is a 413 before any route parses it (#197).
        if (isStateChanging(req.method) && path !== MCP_HTTP_PATH) {
          const mayRecheck = !authEnabled || hasLogin;
          const refused = await readBodyThenRecheck(req, mayRecheck ? recheck : () => null, bodyCapFor(path));
          if (refused) return refusal(refused);
        }

        // Export downloads are the one REST read path the audit log covers.
        // Every request that reaches an export route is audited whatever its
        // method, and only GET is served: a POST used to return the ledger
        // with no audit row.
        if (path.startsWith('/api/export/')) {
          try {
            const exportUserId = authEnabled && currentUser ? currentUser.id : null;
            // A training export says what it may contain (human, judge, agent-present, handoff) and whether an agent had
            // live access, so a download with opt-ins never looks like a default one in the log.
            const detail = path.startsWith('/api/export/training/')
              ? `provenance=${exportProvenance(trainingExportFlags(url))} agent_present=${isAgentPresent(activeDb, exportUserId, getCurrentProfileName())}`
              : undefined;
            appendRestExportAudit(activeDb, {
              route: path,
              userId: exportUserId,
              role: authEnabled && currentUser ? currentUser.role : 'admin',
              origin: req.headers.get('Origin') ?? 'direct',
              detail,
            });
          } catch (err) {
            console.error('[mcp-audit] failed to audit export:', err);
          }
          if (req.method !== 'GET') {
            return Response.json({ error: 'Method Not Allowed' }, { status: 405, headers: { ...headers, Allow: 'GET' } });
          }
        }

        // ── WebMCP bridge (Streamable-HTTP fallback + browser-facing API) ──

        if (path === MCP_HTTP_PATH) {
          return handleMcpHttpRequest(activeDb, req, bunServer.requestIP(req)?.address, getCurrentProfileName(), {
            setIdleTimeout: (seconds) => bunServer.timeout(req, seconds),
          });
        }

        if (path.startsWith('/api/mcp/')) {
          const mcpResponse = await handleMcpRoute(req, url, path, {
            activeDb,
            currentUser,
            authEnabled,
            port: actualPort,
            headers,
          });
          if (mcpResponse) return mcpResponse;
        }

        // Raw rows for the offline mirror's v4 sync (behind the auth gate above).
        const syncResponse = handleSyncRoute(req, path, { activeDb, headers, port: actualPort });
        if (syncResponse) return syncResponse;

        // ── HTML page ───────────────────────────────────────────────
        if (path === '/' || path === '/index.html') {
          // The bridge tag is per-port, so compress after injecting; each variant is built once and reused.
          pageHtml ??= injectWebMcpBridge(reactDashboardHtml ?? getDashboardHtml(port), port);
          const encoding = negotiateEncoding(req.headers.get('Accept-Encoding'));
          // no-cache: the HTML names this build's hashed /_app/ files, so it must be revalidated to pick up a new release.
          const pageHeaders = { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', Vary: varyWithEncoding(headers.Vary) };
          if (!encoding) return new Response(pageHtml, { headers: pageHeaders });
          let body = pageBodies.get(encoding);
          if (!body) {
            const job = compressBytes(new TextEncoder().encode(pageHtml), encoding);
            body = job;
            pageBodies.set(encoding, job);
            job.catch(() => { if (pageBodies.get(encoding) === job) pageBodies.delete(encoding); });
          }
          return new Response(await body, { headers: { ...pageHeaders, 'Content-Encoding': encoding } });
        }

        if (path === '/webmcp-bridge.js') {
          // Built once per process, so its compressed bodies are too. Not hashed (the page names it by a fixed
          // path), so no long-lived caching: the browser revalidates it like the HTML.
          const bridgeHeaders = { ...headers, 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', Vary: varyWithEncoding(headers.Vary) };
          const encoding = negotiateEncoding(req.headers.get('Accept-Encoding'));
          if (!encoding || !webMcpBridgeScript) return new Response(webMcpBridgeScript, { headers: bridgeHeaders });
          let body = bridgeBodies.get(encoding);
          if (!body) {
            const job = compressBytes(new TextEncoder().encode(webMcpBridgeScript), encoding);
            body = job;
            bridgeBodies.set(encoding, job);
            job.catch(() => { if (bridgeBodies.get(encoding) === job) bridgeBodies.delete(encoding); });
          }
          return new Response(await body, { headers: { ...bridgeHeaders, 'Content-Encoding': encoding } });
        }

        // ── Auth API routes ─────────────────────────────────────────

        if (path === '/api/auth/status') {
          return Response.json({
            authEnabled,
            user: currentUser ? { id: currentUser.id, username: currentUser.username, role: currentUser.role } : null,
            userCount: getUserCount(activeDb),
          }, { headers });
        }

        if (path === '/api/auth/setup' && req.method === 'POST') {
          // Only allowed when 0 users exist, and in LAN mode only from this machine
          // (defense in depth: the LAN rule above already refuses a profile with no admin).
          if (lanMode && !isLoopbackPeer(bunServer.requestIP(req)?.address)) {
            return Response.json({ error: 'First-admin setup is only allowed from this machine while the dashboard is on the network.' }, { status: 403, headers });
          }
          if (getUserCount(activeDb) > 0) {
            return Response.json({ error: 'Admin already exists' }, { status: 400, headers });
          }
          const body = checkBody(CredentialsBody, await jsonBody(req));
          if (!body.username || !body.password) {
            return Response.json({ error: 'username and password required' }, { status: 400, headers });
          }
          // Decide at write time: another setup may have created the admin
          // while this one awaited its body or the hash.
          const user = createFirstAdmin(activeDb, body.username, await hashPassword(body.password));
          if (!user) {
            return Response.json({ error: 'Admin already exists' }, { status: 400, headers });
          }
          const login = await verifyLogin(activeDb, body.username, body.password);
          return Response.json({ user, token: login?.token }, { headers });
        }

        if (path === '/api/auth/login' && req.method === 'POST') {
          const body = checkBody(CredentialsBody, await jsonBody(req));
          if (!body.username || !body.password) {
            return Response.json({ error: 'username and password required' }, { status: 400, headers });
          }
          const result = await verifyLogin(activeDb, body.username, body.password);
          if (!result) {
            return Response.json({ error: 'Invalid credentials' }, { status: 401, headers });
          }
          // A first-boot generated password (bootstrap.ts) has done its job once someone has signed in.
          consumeInitialAdminPasswordFile();
          return Response.json({ token: result.token, user: result.user }, { headers });
        }

        if (path === '/api/auth/logout' && req.method === 'POST') {
          const authHeader = req.headers.get('Authorization');
          const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
          if (token) {
            revokeToken(activeDb, token);
            // A dashboard logout ends the browser's WebMCP grants too — a
            // stolen/replayed session token shouldn't be able to keep using
            // tool access minted under the now-dead login.
            if (currentUser) revokeGrantsForUser(activeDb, currentUser.id);
          }
          return Response.json({ success: true }, { headers });
        }

        if (path === '/api/auth/password' && req.method === 'POST') {
          if (!currentUser || !bearerToken) {
            return Response.json({ error: 'Sign in to change your password.' }, { status: 401, headers });
          }
          const body = await jsonBody<{ currentPassword?: unknown; newPassword?: unknown }>(req);
          if (typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string' || !body.currentPassword || !body.newPassword) {
            return Response.json({ error: 'currentPassword and newPassword required' }, { status: 400, headers });
          }
          if (body.newPassword.length < MIN_PASSWORD_LENGTH) {
            return Response.json({ error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters.` }, { status: 400, headers });
          }
          if (body.newPassword === body.currentPassword) {
            return Response.json({ error: 'New password must differ from the current one.' }, { status: 400, headers });
          }
          const userId = currentUser.id;
          const checked = await verifyCurrentPassword(activeDb, userId, body.currentPassword, bearerToken);
          if (checked === 'rate_limited') {
            return Response.json({ error: 'Too many wrong passwords. This session was signed out; sign in again.' }, { status: 429, headers });
          }
          if (checked === 'inactive') return unauthorized();
          if (checked === 'wrong_password') {
            return Response.json({ error: 'Current password is incorrect.' }, { status: 403, headers });
          }
          const newHash = await hashPassword(body.newPassword);
          // The verify and hash awaited: same profile, and the login still live and still this user's.
          const stale = recheck();
          if (stale) return refusal(stale);
          applyPasswordChange(activeDb, userId, newHash, bearerToken);
          // The generated first-boot password is dead now; its plaintext file must not outlive it.
          consumeInitialAdminPasswordFile();
          return Response.json({ success: true }, { headers });
        }

        if (path === '/api/auth/users' && req.method === 'GET') {
          if (authEnabled && (!currentUser || !canManageUsers(currentUser.role))) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          return Response.json(listUsers(activeDb), { headers });
        }

        if (path === '/api/auth/users' && req.method === 'POST') {
          if (authEnabled && (!currentUser || !canManageUsers(currentUser.role))) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = checkBody(CredentialsBody, await jsonBody(req));
          if (!body.username || !body.password) {
            return Response.json({ error: 'username and password required' }, { status: 400, headers });
          }
          const passwordHash = await hashPassword(body.password);
          // The hash awaited: same profile, live login (not deactivated or logged out meanwhile), auth not
          // switched on under a login-less request. Otherwise an offboarded admin finishes a backdoor account.
          const stale = recheck();
          if (stale) return refusal(stale);
          const user = insertUser(activeDb, body.username, passwordHash, body.role ?? 'viewer');
          return Response.json(user, { headers });
        }

        const userDeleteMatch = path.match(/^\/api\/auth\/users\/(\d+)$/);
        if (userDeleteMatch && req.method === 'DELETE') {
          if (authEnabled && (!currentUser || !canManageUsers(currentUser.role))) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const id = parseInt(userDeleteMatch[1], 10);
          let success: boolean;
          try {
            success = deactivateUser(activeDb, id);
          } catch (err) {
            if (err instanceof LastAdminError) {
              return Response.json({ error: err.message, id }, { status: 409, headers });
            }
            throw err;
          }
          // A deactivated user's WebMCP grants die with the account, not at the grant's TTL. (A chat run they have
          // in flight, and its pending card, is cancelled by deactivateUser itself: see onWriteRevoked.)
          if (success) {
            revokeGrantsForUser(activeDb, id);
          }
          return Response.json({ success, id }, { headers });
        }

        if (path === '/api/auth/config' && req.method === 'PATCH') {
          if (authEnabled && (!currentUser || !canManageUsers(currentUser.role))) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = checkBody(AuthConfigBody, await jsonBody(req));
          // Auth on with no active admin is a bootstrap hijack (#157): /api/auth/setup stays public
          // while no users exist, so whoever called it first would become admin. The first enable
          // goes through /api/auth/setup, which creates the admin and flips the flag in one
          // transaction. This check and enableAuth run with no await between them.
          if (body.auth_enabled === true && !isAuthEnabled(activeDb) && !hasActiveAdmin(activeDb)) {
            return Response.json(
              { error: 'Cannot enable auth: no active admin user exists. Create the first admin through /api/auth/setup, which also enables auth.' },
              { status: 409, headers },
            );
          }
          // Write-time backstop: a request that arrived with auth off carries no login, so if auth came on
          // since (a concurrent /api/auth/setup) it must not enable, and above all must not DISABLE, it.
          if (authTurnedOnMidRequest()) return unauthorized();
          if (body.auth_enabled === true) enableAuth(activeDb);
          else if (body.auth_enabled === false) disableAuth(activeDb);
          return Response.json({ auth_enabled: isAuthEnabled(activeDb) }, { headers });
        }

        // ── Profile API routes ──────────────────────────────────────

        if (path === '/api/profiles') {
          return Response.json({
            profiles: getAvailableProfiles(),
            active: getCurrentProfileName(),
          }, { headers });
        }

        if (path === '/api/profiles/switch' && req.method === 'POST') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = checkBody(ProfileSwitchBody, await jsonBody(req));
          if (!body.name) {
            return Response.json({ error: 'name required' }, { status: 400, headers });
          }
          if (!PROFILE_NAME_RE.test(body.name)) {
            return Response.json(
              { error: 'name must be 1-64 characters of letters, numbers, "-" or "_"' },
              { status: 400, headers },
            );
          }
          // In LAN mode a switch must not expose a profile that has no dashboard auth.
          if (lanMode) {
            const target = peekProfileDb(body.name);
            if (!target || !lanAuthReady(target)) {
              return Response.json(
                { error: 'That profile has no dashboard auth and admin user; set them up before switching while the dashboard is on the network.' },
                { status: 409, headers }
              );
            }
          }
          switchProfile(body.name);
          return Response.json({ active: getCurrentProfileName() }, { headers });
        }

        // A human REST write that an agent could also drive through the page (budget, goal, review confirm and
        // correct) leaves a `transport='rest'` audit row saying whether an agent had live access at the time,
        // computed here from server state. A failed write changed nothing and is not recorded.
        const auditRestWrite = (route: string, success: boolean, agentPresentOverride?: boolean): void => {
          if (!success) return;
          try {
            const userId = authEnabled && currentUser ? currentUser.id : null;
            appendRestWriteAudit(activeDb, {
              route,
              userId,
              role: authEnabled && currentUser ? currentUser.role : 'admin',
              origin: req.headers.get('Origin') ?? 'direct',
              agentPresent: agentPresentOverride ?? isAgentPresent(activeDb, userId, getCurrentProfileName()),
            });
          } catch (err) {
            console.error('[mcp-audit] failed to audit a REST write:', err);
          }
        };

        // ── Data API routes ─────────────────────────────────────────

        if (path === '/api/summary') {
          return Response.json(apiSummary(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/pnl') {
          return Response.json(apiPnl(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/budgets') {
          return Response.json(apiBudgets(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/coverage') {
          return Response.json(apiCoverage(activeDb), { headers });
        }
        // Set one category's monthly limit (admin only). The Goals tab's budget form; an agent reaches the same
        // change through the `set_budget` tool and its confirmation card.
        const budgetPutMatch = path.match(/^\/api\/budgets\/([^/]+)$/);
        if (budgetPutMatch && budgetPutMatch[1] !== 'limits' && req.method === 'PUT') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          let category: string;
          try {
            category = decodeURIComponent(budgetPutMatch[1]);
          } catch {
            return Response.json({ error: 'malformed category' }, { status: 400, headers });
          }
          const result = apiSetBudget(activeDb, category, await readJsonBody(req));
          auditRestWrite('/api/budgets/:category', result.success);
          return Response.json(result, { status: result.success ? 200 : result.status, headers });
        }
        if (path === '/api/budgets/limits') {
          // Raw budget rows (sync feed for the offline mirror) — distinct from
          // /api/budgets, the vs-actual aggregation. Exact-match check, so the
          // two routes never collide.
          return Response.json(apiBudgetLimits(activeDb), { headers });
        }
        if (path === '/api/categories') {
          // Raw category rows (sync feed for the offline mirror).
          return Response.json(apiCategories(activeDb), { headers });
        }
        if (path === '/api/category-options') {
          // Header category filter options (every label in transactions).
          return Response.json(apiCategoryOptions(activeDb), { headers });
        }
        if (path === '/api/spending/breakdown' || path === '/api/spending/series') {
          // Spending drill (mirrored). A bad param is a 400 { error }, never a 500.
          const result = path === '/api/spending/breakdown'
            ? await apiSpendingBreakdown(activeDb, url.searchParams)
            : await apiSpendingSeries(activeDb, url.searchParams);
          if (isBadRequest(result)) {
            return Response.json({ error: result.error }, { status: 400, headers });
          }
          return Response.json(result, { headers });
        }
        if (path === '/api/skills') {
          // Chat "/" menu source. Name/description/tier/source only — never the SKILL.md path.
          return Response.json(apiSkills(), { headers });
        }
        if (path === '/api/merchants') {
          // Chat "@" menu source: distinct merchants with txn counts (read-only aggregate).
          return Response.json(
            apiMerchants(activeDb, url.searchParams.get('q'), url.searchParams.get('limit')),
            { headers },
          );
        }
        if (path === '/api/savings') {
          return Response.json(apiSavings(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/cashflow/monthly') {
          return Response.json(apiCashflowMonthly(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/alerts') {
          return Response.json(apiAlerts(activeDb), { headers });
        }
        if (path === '/api/daily-spending') {
          return Response.json(apiDailySpending(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/streak') {
          return Response.json(apiStreak(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/weekly-summary') {
          return Response.json(apiWeeklySummary(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/budget-countdown') {
          return Response.json(apiBudgetCountdown(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/transactions') {
          // Mirrored: a numeric param past 2^53 is the same 400 { error } the mirror returns (#197).
          const outOfRange = checkTransactionListParams(url.searchParams);
          if (outOfRange) return Response.json({ error: outOfRange.error }, { status: 400, headers });
          return Response.json(apiTransactions(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/transactions/search') {
          return Response.json(await apiSemanticSearch(activeDb, url.searchParams), { headers });
        }

        // Transaction edit/delete (RBAC: admin only)
        const txnMatch = path.match(/^\/api\/transactions\/(\d+)$/);
        if (txnMatch) {
          const id = parseInt(txnMatch[1], 10);
          if (req.method === 'PATCH') {
            if (authEnabled && currentUser && !canWrite(currentUser.role)) {
              return Response.json({ error: 'Forbidden' }, { status: 403, headers });
            }
            const result = await apiUpdateTransaction(activeDb, id, await jsonBody(req));
            return Response.json(result, { status: result.success ? 200 : result.status, headers });
          }
          if (req.method === 'DELETE') {
            if (authEnabled && currentUser && !canWrite(currentUser.role)) {
              return Response.json({ error: 'Forbidden' }, { status: 403, headers });
            }
            const result = apiDeleteTransaction(activeDb, id);
            return Response.json(result, { status: result.success ? 200 : result.status, headers });
          }
        }

        // ── Categorization review queue ─────────────────────────────
        // Reads are open to any authenticated user (viewers see the queue
        // read-only); mutations follow the standard admin-only canWrite guard.

        if (path === '/api/reviews') {
          // A limit past 2^53 is refused as LIMIT by SQLite: a 400, not a 500 (#197).
          const outOfRange = outOfRangeInt(url.searchParams, 'limit');
          if (outOfRange) return Response.json({ error: outOfRange.error }, { status: 400, headers });
          return Response.json(apiReviewQueue(activeDb, url.searchParams), { headers });
        }

        if (path === '/api/reviews/status') {
          return Response.json(apiReviewQueueStatus(activeDb), { headers });
        }

        const reviewMatch = path.match(/^\/api\/reviews\/(\d+)\/(confirm|correct)$/);
        if (reviewMatch && req.method === 'POST') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const id = parseInt(reviewMatch[1], 10);
          const result = reviewMatch[2] === 'confirm'
            ? apiConfirmReview(activeDb, id)
            : apiCorrectReview(activeDb, id, await jsonBody<{ category?: string }>(req));
          auditRestWrite(`/api/reviews/:id/${reviewMatch[2]}`, result.success);
          return Response.json(result, { status: result.success ? 200 : result.status, headers });
        }

        // ── open-jev pre-labeler (own origin gate, specs/open-jev-labeler.md §9.0) ──
        const pre = await handlePrelabelRoute(req, url, { db: activeDb, headers, authEnabled, currentUser, canWrite, port: actualPort, profile: getCurrentProfileName(), peerAddress: server.requestIP(req)?.address }); if (pre) return pre;

        // ── Goals ──────────────────────────────────────────────────

        if (path === '/api/goals') {
          return Response.json(apiGoals(activeDb, url.searchParams), { headers });
        }
        // Edit a goal's target amount, date or status (admin only). The Goals tab's edit form; an agent reaches
        // the same change through the `update_goal` tool and its confirmation card, never through this route.
        const goalPatchMatch = path.match(/^\/api\/goals\/(\d+)$/);
        if (goalPatchMatch && req.method === 'PATCH') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = await readJsonBody(req);
          const result = apiUpdateGoal(activeDb, parseInt(goalPatchMatch[1], 10), body);
          auditRestWrite('/api/goals/:id', result.success);
          return Response.json(result, { status: result.success ? 200 : result.status, headers });
        }
        const goalSnapshotMatch = path.match(/^\/api\/goals\/(\d+)\/snapshots$/);
        if (goalSnapshotMatch) {
          const goalId = parseInt(goalSnapshotMatch[1], 10);
          return Response.json(apiGoalSnapshots(activeDb, goalId, url.searchParams), { headers });
        }

        // ── Entities ─────────────────────────────────────────────────

        if (path === '/api/entities' && req.method === 'GET') {
          return Response.json(apiEntities(activeDb), { headers });
        }
        if (path === '/api/entities' && req.method === 'POST') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = await jsonBody<Record<string, unknown>>(req);
          return Response.json(apiCreateEntity(activeDb, body as { name?: string; description?: string; color?: string }), { headers });
        }
        const entityMatch = path.match(/^\/api\/entities\/(\d+)$/);
        if (entityMatch) {
          const id = parseInt(entityMatch[1], 10);
          if (req.method === 'PUT') {
            if (authEnabled && currentUser && !canWrite(currentUser.role)) {
              return Response.json({ error: 'Forbidden' }, { status: 403, headers });
            }
            const body = await jsonBody<Record<string, unknown>>(req);
            return Response.json(apiUpdateEntity(activeDb, id, body as { name?: string; description?: string; color?: string }), { headers });
          }
          if (req.method === 'DELETE') {
            if (authEnabled && currentUser && !canWrite(currentUser.role)) {
              return Response.json({ error: 'Forbidden' }, { status: 403, headers });
            }
            return Response.json(apiDeleteEntity(activeDb, id), { headers });
          }
        }

        // ── Import ──────────────────────────────────────────────────

        if (path === '/api/import' && req.method === 'POST') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = await jsonBody<ImportRequestBody>(req);
          const result = await apiImport(activeDb, body);
          return Response.json(result, { status: result.status === 'failed' ? 400 : 200, headers });
        }

        // ── Demo: statement agent trace ─────────────────────────────
        // One endpoint for all four chain steps; `import` is the only write
        // and mirrors /api/import's canWrite RBAC exactly.

        if (path === '/api/demo/trace/step' && req.method === 'POST') {
          const body = await jsonBody<{ step?: unknown }>(req);
          if (body?.step === 'import' && authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const result = await apiDemoTraceStep(activeDb, body, traceEmbed ? { embed: traceEmbed } : undefined);
          return Response.json(result, { status: result.status === 'error' ? 400 : 200, headers });
        }

        // ── Demo: auto-book candidate resolution ────────────────────
        // Which freshly imported rows match the predicted description —
        // server truth so the confirmation card names the exact transaction.
        // Read-only: the booking write happens only inside the WebMCP
        // substrate's commit, after the human approves the confirmation card.

        if (path === '/api/demo/autobook/candidates' && req.method === 'POST') {
          const body = await jsonValue(req);
          const result = apiDemoAutoBookCandidates(activeDb, body);
          if (!result.ok) return Response.json({ error: result.error }, { status: 400, headers });
          return Response.json({ candidates: result.candidates }, { headers });
        }

        // ── Memories ─────────────────────────────────────────────────

        if (path === '/api/memories' && req.method === 'GET') {
          return Response.json(apiMemories(activeDb), { headers });
        }
        if (path === '/api/memories' && req.method === 'POST') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = await jsonBody<Record<string, unknown>>(req);
          return Response.json(apiAddMemory(activeDb, body as { memoryType?: string; content?: string; category?: string }), { headers });
        }
        const memoryDeleteMatch = path.match(/^\/api\/memories\/(\d+)$/);
        if (memoryDeleteMatch && req.method === 'DELETE') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const id = parseInt(memoryDeleteMatch[1], 10);
          return Response.json(apiDeactivateMemory(activeDb, id), { headers });
        }

        // ── Settings ────────────────────────────────────────────────

        if (path === '/api/settings/custom-prompt' && req.method === 'GET') {
          return Response.json(apiGetCustomPrompt(activeDb), { headers });
        }
        if (path === '/api/settings/custom-prompt' && req.method === 'PUT') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = await jsonBody<{ prompt?: string }>(req);
          return Response.json(apiSetCustomPrompt(activeDb, body), { headers });
        }

        // ── Accounts / Net Worth ────────────────────────────────────

        if (path === '/api/spending-by-institution') {
          return Response.json(apiSpendingByInstitution(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/accounts' && req.method === 'POST') {
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = await jsonBody<Record<string, unknown>>(req);
          return Response.json(apiCreateAccount(activeDb, body), { status: 201, headers });
        }
        if (path === '/api/accounts') {
          return Response.json(apiAccounts(activeDb), { headers });
        }
        if (path === '/api/net-worth') {
          return Response.json(apiNetWorth(activeDb), { headers });
        }
        if (path === '/api/net-worth/trend') {
          return Response.json(apiNetWorthTrend(activeDb, url.searchParams), { headers });
        }
        const acctTxnMatch = path.match(/^\/api\/accounts\/(\d+)\/transactions$/);
        if (acctTxnMatch) {
          const accountId = parseInt(acctTxnMatch[1], 10);
          return Response.json(apiAccountTransactions(activeDb, accountId, url.searchParams), { headers });
        }

        // ── Export ──────────────────────────────────────────────────

        if (path === '/api/export/csv') {
          const csv = apiExportCsv(activeDb, url.searchParams);
          return new Response(csv, {
            headers: {
              ...headers,
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': 'attachment; filename="transactions.csv"',
            },
          });
        }
        if (path === '/api/export/xlsx') {
          try {
            const buf = await apiExportXlsx(activeDb, url.searchParams);
            return new Response(new Uint8Array(buf), {
              headers: {
                ...headers,
                'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'Content-Disposition': 'attachment; filename="transactions.xlsx"',
              },
            });
          } catch {
            return Response.json(
              { error: 'XLSX export failed.' },
              { status: 500, headers }
            );
          }
        }
        if (path === '/api/export/pnl') {
          const csv = apiExportPnlCsv(activeDb, url.searchParams);
          return new Response(csv, {
            headers: {
              ...headers,
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': 'attachment; filename="pnl.csv"',
            },
          });
        }
        if (path === '/api/export/net-worth') {
          const csv = apiExportNetWorthCsv(activeDb);
          return new Response(csv, {
            headers: {
              ...headers,
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': 'attachment; filename="net-worth.csv"',
            },
          });
        }
        if (path === '/api/export/tax') {
          // Schedule C export of flagged deductions — Pro, like tax_flag itself.
          if (!hasLicense('pro')) {
            return Response.json(
              { error: 'Tax export is a Pro feature.', upgradeUrl: getCheckoutUrl('annual') },
              { status: 402, headers },
            );
          }
          const yearParam = url.searchParams.get('year');
          const year = yearParam ? Number(yearParam) : new Date().getFullYear();
          const format = url.searchParams.get('format') ?? 'xlsx';
          if (!Number.isInteger(year) || year < 1900 || year > 9999 || (format !== 'csv' && format !== 'xlsx')) {
            return Response.json({ error: 'year must be a 4-digit year and format csv or xlsx' }, { status: 400, headers });
          }
          const report = buildScheduleC(activeDb, year);
          const filename = `schedule-c-${year}.${format}`;
          if (format === 'csv') {
            return new Response(scheduleCToCsv(report), {
              headers: {
                ...headers,
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': `attachment; filename="${filename}"`,
              },
            });
          }
          return new Response(new Uint8Array(await scheduleCToXlsxBuffer(report)), {
            headers: {
              ...headers,
              'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              'Content-Disposition': `attachment; filename="${filename}"`,
            },
          });
        }

        // ── Logs & Traces ───────────────────────────────────────────

        if (path === '/api/logs') {
          return Response.json(apiLogs(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/traces') {
          return Response.json(apiTraces(activeDb, url.searchParams), { headers });
        }
        if (path === '/api/traces/stats') {
          return Response.json(apiTraceStats(activeDb), { headers });
        }

        // ── Chat ────────────────────────────────────────────────────

        // With auth on a chat session is its starter's alone (auth.ts mayUseChatSession): read and append
        // only your own, so nobody can put words, or a forged assistant answer, into another user's history.
        const chatUser = authEnabled && currentUser ? currentUser : null;
        if (path === '/api/chat/history') {
          return Response.json(apiChatHistory(activeDb, chatUser), { headers });
        }
        if (path === '/api/chat/access') {
          // Whether Wilson's own Chat may use the user's data (the Agent access switch, all profiles). Holds no data,
          // so every signed-in role may read it: the Chat tab shows its notice before anything is sent.
          return Response.json({ agentAccess: isAgentAccessEnabled() }, { headers: { ...headers, 'Cache-Control': 'no-store' } });
        }
        if (path === '/api/chat/progress') {
          return Response.json({ progress: getCategorizeProgress() }, { headers });
        }
        if (path === '/api/chat/sessions') {
          return Response.json(apiChatSessions(activeDb, chatUser), { headers });
        }
        const sessionMatch = path.match(/^\/api\/chat\/sessions\/(.+)$/);
        if (sessionMatch) {
          if (chatUser && !mayUseChatSession(activeDb, sessionMatch[1], chatUser)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          return Response.json(apiChatSessionHistory(activeDb, sessionMatch[1]), { headers });
        }

        if (path === '/api/chat' && req.method === 'POST') {
          const body = await jsonBody<{ query?: string; sessionId?: string; newSession?: boolean; mentions?: unknown; localHandoff?: unknown }>(req);
          // The body was read and auth re-checked centrally (readBodyThenRecheck).
          if (!body.query) {
            return Response.json({ error: 'query is required' }, { status: 400, headers });
          }
          checkBody(ChatSessionBody, body);
          if (body.sessionId && chatUser && (typeof body.sessionId !== 'string' || !mayUseChatSession(activeDb, body.sessionId, chatUser))) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          // Recorded verbatim in the interaction store and later normalised by training/judge reads: bound it here.
          if (typeof body.query !== 'string' || body.query.length > MAX_CHAT_QUERY_CHARS) {
            return Response.json({ error: `query must be a string of at most ${MAX_CHAT_QUERY_CHARS} characters` }, { status: 400, headers });
          }
          // "@" mentions: shape-checked here, then every entity is re-read from
          // the DB (client labels are never trusted) into a context block.
          const mentions = validateMentions(body.mentions);
          if (!mentions.ok) {
            return Response.json({ error: mentions.error }, { status: 400, headers });
          }
          // Agent access off: nothing is read for the turn (no mention rows, no handoff steps re-run); handleChatMessage
          // answers it with the access-off reply, or runs a local help command.
          const accessOn = isAgentAccessEnabled();
          const contextBlock = accessOn ? resolveMentionContext(activeDb, mentions.mentions) : '';
          // On-device subagent handoff (advisory): validated, its steps re-run
          // on this DB, rendered as a framed untrusted block after the mention
          // block. Invalid or oversized payloads render '' and never fail the chat.
          // Honoured only while subagent.enabled is on: with the flag off the field
          // is not even parsed, so a forged handoff cannot inject a block or make the
          // server run tools on a path the feature does not expose.
          const handoffBlock = accessOn && apiLocalChatConfig().subagent.enabled
            ? await buildHandoffContext(body.localHandoff, { exec: serverReadExecutor(activeDb), db: activeDb })
            : '';
          // The handoff build awaited: ask the whole question again (same profile, same live login, auth
          // not switched on under a login-less request) before a run starts on the shared runner.
          const stale = recheck();
          if (stale) return refusal(stale);
          // The run belongs to this user: its approval cards are theirs alone,
          // and a user who cannot write gets every write denied (#156). `db` is the profile this request
          // was authenticated against; the chat session refuses to run for any other.
          const result = await handleChatMessage(body.query, body.sessionId, (contextBlock + handoffBlock) || undefined, {
            user: authEnabled && currentUser ? { id: currentUser.id, role: currentUser.role } : null,
            db: activeDb,
            newSession: body.newSession === true,
          });
          if (result.stale) return profileChanged();
          // One chat run at a time (chat.ts activeChatRun): a concurrent
          // message is refused, never queued behind another run's approval.
          if (result.busy) {
            return Response.json({ error: result.answer, sessionId: result.sessionId }, { status: 409, headers });
          }
          // serverModelLocal + serverProvider: the browser's provenance badge claims
          // local processing only when the server agent's model is local (#167).
          return Response.json({ ...result, ...serverChatModelInfo() }, { headers });
        }

        // ── Hybrid (local-first WebGPU) chat ────────────────────────

        if (path === '/api/config/local-chat') {
          // serverModelLocal: while the in-tab model downloads, the browser lets the server answer only when the
          // model its next turn would use runs on this machine; otherwise the turn waits for the in-tab model.
          // serverModel: named in the Chat opt-in ("until then, questions go to <model>").
          // agentAccess: the in-tab model reads the user's data too, so with the Agent access switch off it does not run.
          return Response.json(
            {
              ...apiLocalChatConfig(),
              serverModelLocal: nextChatModelInfo().serverModelLocal,
              serverModel: nextChatModelId(),
              agentAccess: isAgentAccessEnabled(),
            },
            { headers },
          );
        }

        // ── Models panel (Settings) ─────────────────────────────────

        if (path === '/api/models' && req.method === 'POST') {
          // Same posture as every other settings write: admin-only when auth
          // is on, allowed in single-user local mode (auth disabled).
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const body = await jsonBody<SetTaskModelBody>(req);
          const result = apiSetTaskModel(body);
          if ('error' in result) {
            return Response.json(result, { status: 400, headers });
          }
          return Response.json(result, { headers });
        }

        if (path === '/api/models') {
          return Response.json(await apiModels(), { headers });
        }

        if (path === '/api/chat/local' && req.method === 'POST') {
          const body = await jsonBody<{ query?: string; answer?: string; sessionId?: string }>(req);
          // An in-tab answer is Wilson's Chat using the user's data: with Agent access off it is not accepted, so the
          // browser drops it and the turn gets the server's access-off reply instead.
          if (!isAgentAccessEnabled()) {
            return Response.json({ error: CHAT_AGENT_ACCESS_OFF_ANSWER, code: 'kill_switch' }, { status: 403, headers });
          }
          const result = apiRecordLocalChatMessage(activeDb, body, chatUser);
          if ('error' in result) {
            return Response.json({ error: result.error }, { status: result.forbidden ? 403 : 400, headers });
          }
          return Response.json(result, { headers });
        }

        // ── Demo: Speed Showdown (issue #92) ────────────────────────

        if (path === '/api/demo/showdown/samples') {
          return Response.json(apiDemoShowdownSamples(), { headers });
        }

        if (path === '/api/demo/showdown/cloud' && req.method === 'POST') {
          const body = await jsonBody<Record<string, unknown>>(req);
          try {
            const result = await apiDemoShowdownCloud(body);
            return Response.json(result, { headers });
          } catch (err) {
            // Bad input only (missing/unknown slug). Arm failures resolve
            // above as { ok:false, error } with HTTP 200 so the demo degrades
            // inline instead of showing a broken panel.
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400, headers },
            );
          }
        }

        if (path === '/api/demo/showdown/local' && req.method === 'POST') {
          const body = await jsonBody<Record<string, unknown>>(req);
          try {
            const result = await apiDemoShowdownLocal(body);
            return Response.json(result, { headers });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400, headers },
            );
          }
        }

        if (path === '/api/demo/showdown/browser-trace' && req.method === 'POST') {
          const body = await jsonBody<Record<string, unknown>>(req);
          try {
            const result = apiDemoShowdownBrowserTrace(body);
            return Response.json(result, { headers });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400, headers },
            );
          }
        }

        // ── Demo: Privacy Validator (issue #95) ─────────────────────

        if (path === '/api/demo/privacy/start' && req.method === 'POST') {
          return Response.json(apiDemoPrivacyStart(activeDb), { headers });
        }

        if (path === '/api/demo/privacy/ledger') {
          try {
            return Response.json(apiDemoPrivacyLedger(activeDb, url.searchParams), { headers });
          } catch (err) {
            // Unknown/null run id (e.g. the server restarted and wiped run
            // state) — the panel re-arms. Writes no DB rows, so no canWrite
            // gate, exactly like the browser-trace recorder above.
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400, headers },
            );
          }
        }

        if (path === '/api/demo/privacy/exhibit') {
          try {
            return Response.json(apiDemoPrivacyExhibit(url.searchParams), { headers });
          } catch (err) {
            // Unknown slug → 400 (fixture slugs only, same guard as the arms).
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400, headers },
            );
          }
        }

        // ── Interactions (Training Data) ─────────────────────────────

        // Recorded Chat prompts and replies belong to whoever chatted (chat sessions are per user), and the training
        // exports and judge queue are built from them: with auth on, only an admin reads any of it.
        if (authEnabled && (!currentUser || currentUser.role !== 'admin') && isTrainingDataPath(path)) {
          return Response.json({ error: 'Forbidden: training data is admin-only' }, { status: 403, headers });
        }

        if (path === '/api/interactions') {
          return Response.json(apiInteractions(activeDb, url.searchParams), { headers });
        }

        const interactionMatch = path.match(/^\/api\/interactions\/(\d+)$/);
        if (interactionMatch) {
          const id = parseInt(interactionMatch[1], 10);
          if (req.method === 'GET') {
            const detail = apiInteractionDetail(activeDb, id);
            if (!detail) return Response.json({ error: 'Not found' }, { status: 404, headers });
            return Response.json(detail, { headers });
          }
        }

        const annotateMatch = path.match(/^\/api\/interactions\/(\d+)\/annotate$/);
        if (annotateMatch && req.method === 'POST') {
          // A label is a human's act, and it feeds the training export: it needs the dashboard page's browser proof,
          // exactly like the judge queue (a token-bearing script or a cross-origin page must not be able to write one).
          const proof = requireBrowserProof(req, actualPort);
          if (proof) {
            for (const [k, v] of Object.entries(headers)) proof.headers.set(k, v);
            return proof;
          }
          if (authEnabled && currentUser && !canWrite(currentUser.role)) {
            return Response.json({ error: 'Forbidden' }, { status: 403, headers });
          }
          const id = parseInt(annotateMatch[1], 10);
          let body: unknown;
          try {
            body = await req.json();
          } catch {
            return Response.json({ error: { code: 'invalid_args', message: 'Request body must be valid JSON' } }, { status: 400, headers });
          }
          // Whether an agent had live access is computed here from server state (a header could be left out): a label
          // written then stays out of the default training export.
          const annotateUserId = authEnabled && currentUser ? currentUser.id : null;
          const agentPresent = annotateAgentPresent(activeDb, annotateUserId, getCurrentProfileName());
          const result = apiAnnotateInteraction(activeDb, id, body, { agentPresent });
          // The audit row records the same flag the stored label got (window rule), not a fresh live-only check.
          auditRestWrite('/api/interactions/:id/annotate', result.ok, agentPresent);
          if (!result.ok) return Response.json({ error: result.error }, { status: result.status, headers });
          return Response.json({ annotation: result.annotation }, { headers });
        }

        // ── Judge queue: a person accepts, rejects or revokes what an agent proposed ─────────────────
        if (path === '/api/judgements' || path.startsWith('/api/judgements/')) {
          const judgementResponse = await handleJudgementRoute(req, url, path, {
            activeDb,
            currentUser,
            authEnabled,
            port: actualPort,
            headers,
            profile: getCurrentProfileName(),
          });
          if (judgementResponse) return judgementResponse;
        }

        const runMatch = path.match(/^\/api\/runs\/(.+)$/);
        if (runMatch) {
          return Response.json(apiRunInteractions(activeDb, runMatch[1]), { headers });
        }

        if (path === '/api/annotations/stats') {
          return Response.json(apiAnnotationStats(activeDb), { headers });
        }

        // ── Training Export ──────────────────────────────────────────

        // Each of these is a separate, explicit per-export opt-in; anything but the literal "true" is off. The default
        // export is human labels only. The provenance header says what the file may contain.
        const exportFlags = (): ExportQualifyOptions => trainingExportFlags(url);

        if (path === '/api/export/training/sft') {
          const minRating = parseInt(url.searchParams.get('minRating') ?? '4', 10);
          const callTypesParam = url.searchParams.get('callTypes');
          const callTypes = callTypesParam ? callTypesParam.split(',') : ['agent'];
          const model = url.searchParams.get('model') ?? undefined;
          const flags = exportFlags();
          const jsonl = exportSftJsonl(activeDb, { minRating, callTypes, model, ...flags });
          return new Response(jsonl, {
            headers: {
              ...headers,
              'Content-Type': 'application/x-ndjson',
              'Content-Disposition': `attachment; filename="${flags.includeJudge ? 'wilson-sft-with-judge.jsonl' : 'wilson-sft.jsonl'}"`,
              'X-Wilson-Export-Provenance': exportProvenance(flags),
            },
          });
        }

        if (path === '/api/export/training/dpo') {
          const flags = exportFlags();
          const jsonl = exportDpoJsonl(activeDb, flags);
          return new Response(jsonl, {
            headers: {
              ...headers,
              'Content-Type': 'application/x-ndjson',
              'Content-Disposition': `attachment; filename="${flags.includeJudge ? 'wilson-dpo-with-judge.jsonl' : 'wilson-dpo.jsonl'}"`,
              'X-Wilson-Export-Provenance': exportProvenance(flags),
            },
          });
        }

        if (path === '/api/export/training/stats') {
          return Response.json(getTrainingStats(activeDb, exportFlags()), { headers });
        }

        return new Response('Not Found', { status: 404, headers });
      } catch (err) {
        if (err instanceof HttpError) {
          return Response.json({ error: err.message }, { status: err.status, headers });
        }
        console.error(`[dashboard] ${req.method} ${path} failed:`, err);
        return Response.json({ error: 'Internal server error' }, { status: 500, headers });
      }
  };

  const server = Bun.serve({
    hostname,
    port,
    idleTimeout: DASHBOARD_IDLE_TIMEOUT_S,
    // Never Bun's development error page: it prints source and absolute paths.
    development: false,
    error() {
      return new Response('Internal Server Error', { status: 500, headers: { 'Content-Type': 'text/plain', ...ANTI_FRAMING_HEADERS } });
    },
    async fetch(req, bunServer) {
      return withAntiFraming(await handleRequest(req, bunServer));
    },
  });

  const maintenanceTimer = setInterval(() => {
    try {
      getActiveDb(); // make sure the active profile is open and so included
      runMcpMaintenanceAll(getOpenDbs(), getCurrentProfileName());
    } catch (err) {
      console.error('[mcp-maintenance] sweep failed:', err);
    }
  }, MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref?.();
  maintenanceTimers.set(server, maintenanceTimer);

  return { server, url: `http://localhost:${port}` };
}

/**
 * Stop the dashboard server.
 */
export function stopDashboardServer(server: ReturnType<typeof Bun.serve>): void {
  const timer = maintenanceTimers.get(server);
  if (timer) {
    clearInterval(timer);
    maintenanceTimers.delete(server);
  }
  server.stop();
}
