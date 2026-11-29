/**
 * Dedicated bearer tokens for external MCP clients on `/mcp` (threat model T06, T07).
 *
 * Until now the `/mcp` bearer was the tab's own `sessionGeneration`: a value any
 * page script or extension can read, with no lifetime of its own. A client token
 * is its own credential:
 *
 *  - `wmcp_` + base64url(32 random bytes), shown ONCE at mint. Only its sha256 and
 *    a 12-character display prefix are stored. No read path returns either.
 *  - A token carries no tools of its own. It identifies the client (its name in
 *    Activity and on the approval card; revocable; expiring) and may use whatever
 *    its owner has granted in Agent access right now: the profile's one grant list
 *    (per user with auth on), shared with every browser tab. Only tools whose
 *    `transports` include `http-mcp` are offered, so tab-only tools never are.
 *  - While dashboard auth is off a client is offered read tools only: without auth
 *    the client could approve its own cards with `curl`, so the human gate would be
 *    fiction (`callTool` refuses such a write again). Viewers cannot hold write grants.
 *  - Tokens minted before grants were profile-wide carried their own tool list as
 *    grant rows under `tok:<id>`. Those rows are ignored (see store.ts) and die with
 *    the token or its expiry.
 *  - Every use re-reads the owner (`dashboard_users`) so a deactivated user's token
 *    stops working with no sweep. Tokens live in the per-profile database, so a
 *    profile switch makes them unknown (401).
 *  - Revoke and rotate take effect immediately.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Database } from '../db/compat-sqlite.js';
import { isAuthEnabled } from '../dashboard/auth.js';
import { dbTimeMs, grantOwnerAllowed, listProfileGrants, revokeGrantsForSession, type McpGrant, type Role } from './store.js';
import { KILL_SWITCH_MESSAGE, getKillSwitchEpoch, isAgentAccessEnabled } from './global-state.js';
import { getToolDef, isWriteTool, schemaDigest } from './tool-catalog.js';
import { getEffectivePolicy } from './policies.js';
import { hasHiddenChars } from './output.js';
import type { RequestScope } from './engine.js';

export const CLIENT_TOKEN_PREFIX = 'wmcp_';
/** The fixed origin bound into grants made for external clients (they have no browser Origin). */
export const HTTP_MCP_ORIGIN = 'http-mcp-client';
export const TOKEN_EXPIRY_DAYS = [1, 7, 30, 90] as const;
export const DEFAULT_TOKEN_EXPIRY_DAYS = 30;
export const MAX_TOKEN_NAME = 40;
/** `last_used_at` is refreshed at most this often, so a busy client does not write on every request. */
const TOUCH_INTERVAL_MS = 60_000;
const DAY_MS = 86_400_000;

export interface TokenOwner {
  userId: number | null;
  role: Role;
  profile: string;
  authEnabled: boolean;
}

/** Who is asking to list, revoke or rotate. With auth off every local session is the same (admin) viewer. */
export interface TokenViewer {
  userId: number | null;
  role: Role;
  authEnabled: boolean;
}

export interface ClientTokenMeta {
  id: string;
  name: string;
  token_prefix: string;
  /** What the token can call right now: its owner's live grants offered over /mcp. Empty once revoked or expired. */
  tools: string[];
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface TokenFailure {
  ok: false;
  status: number;
  code: 'invalid_args' | 'unknown_tool' | 'role_forbidden' | 'not_found' | 'kill_switch';
  error: string;
}

export type MintResult = { ok: true; token: string; meta: ClientTokenMeta } | TokenFailure;

interface TokenRow {
  id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  user_id: number | null;
  role: Role;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  rotated_from: string | null;
}

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
const tokenSession = (id: string) => `tok:${id}`;

function failure(status: number, code: TokenFailure['code'], error: string): TokenFailure {
  return { ok: false, status, code, error };
}

function normalizeName(raw: string): string | null {
  const name = raw.trim();
  if (name.length === 0 || name.length > MAX_TOKEN_NAME) return null;
  if (hasHiddenChars(name)) return null;
  return name;
}

/**
 * The grants a client token of this owner may use: the profile's live grants for the owner, made under the owner's
 * current role, for tools offered on /mcp, with the current schema. One per tool (the longest-lived).
 */
export function clientUsableGrants(db: Database, owner: { userId: number | null; role: Role }, profile: string): McpGrant[] {
  const byTool = new Map<string, McpGrant>();
  for (const g of listProfileGrants(db, profile, { userId: owner.userId, profile })) {
    const def = getToolDef(g.tool_name);
    if (!def || !def.transports.includes('http-mcp')) continue;
    if (g.schema_digest !== schemaDigest(def.name) || g.role !== owner.role || !grantOwnerAllowed(db, g)) continue;
    byTool.set(g.tool_name, g);
  }
  return [...byTool.values()];
}

/** The owner's role right now, or null when the owner is gone or deactivated. `admin` for a token with no owner. */
function liveRoleOf(db: Database, row: TokenRow): Role | null {
  if (row.user_id === null) return 'admin';
  const user = db.prepare('SELECT role, is_active FROM dashboard_users WHERE id = @id').get({ id: row.user_id }) as { role: Role; is_active: number } | undefined;
  return user && user.is_active ? user.role : null;
}

function metaOf(db: Database, row: TokenRow, profile: string): ClientTokenMeta {
  const live = !row.revoked_at && !killedBySwitch(row) && new Date(row.expires_at).getTime() > Date.now() && isAgentAccessEnabled();
  const role = live ? liveRoleOf(db, row) : null;
  const authOn = isAuthEnabled(db);
  const tools =
    role === null || (row.user_id === null && authOn)
      ? []
      : clientUsableGrants(db, { userId: row.user_id, role }, profile)
          .filter((g) => {
            const def = getToolDef(g.tool_name)!;
            if (isWriteTool(def) && !authOn) return false;
            if (def.minRole === 'admin' && role !== 'admin') return false;
            return getEffectivePolicy(db, row.user_id, def.name) !== 'off';
          })
          .map((g) => g.tool_name);
  return {
    id: row.id,
    name: row.name,
    token_prefix: row.token_prefix,
    tools,
    created_at: row.created_at,
    expires_at: row.expires_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
  };
}

/**
 * A token minted before the last kill-switch flip is dead in every profile, like a grant. The flip revokes the
 * token rows of the profile it ran in; this covers a token in a profile whose database was not open then.
 * `created_at` has one-second resolution, so a token counts as made at the END of its second: never dead by mistake.
 */
function killedBySwitch(row: TokenRow): boolean {
  return dbTimeMs(row.created_at) + 1000 <= getKillSwitchEpoch();
}

function getRow(db: Database, id: string): TokenRow | null {
  return (db.prepare('SELECT * FROM mcp_client_tokens WHERE id = @id').get({ id }) as TokenRow | undefined) ?? null;
}

function insertToken(
  db: Database,
  owner: TokenOwner,
  input: { name: string; expiresInDays: number; rotatedFrom?: string }
): MintResult {
  if (!isAgentAccessEnabled()) return failure(403, 'kill_switch', KILL_SWITCH_MESSAGE);
  const name = normalizeName(input.name);
  if (!name) return failure(400, 'invalid_args', `Token name must be 1-${MAX_TOKEN_NAME} visible characters.`);
  if (!(TOKEN_EXPIRY_DAYS as readonly number[]).includes(input.expiresInDays)) {
    return failure(400, 'invalid_args', `expiresInDays must be one of ${TOKEN_EXPIRY_DAYS.join(', ')}.`);
  }

  const id = crypto.randomUUID();
  const token = CLIENT_TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + input.expiresInDays * DAY_MS).toISOString();
  db.prepare(`
    INSERT INTO mcp_client_tokens (id, name, token_hash, token_prefix, user_id, role, expires_at, rotated_from)
    VALUES (@id, @name, @hash, @prefix, @userId, @role, @expiresAt, @rotatedFrom)
  `).run({
    id,
    name,
    hash: sha256Hex(token),
    prefix: token.slice(0, 12),
    userId: owner.userId,
    role: owner.role,
    expiresAt,
    rotatedFrom: input.rotatedFrom ?? null,
  });

  return { ok: true, token, meta: metaOf(db, getRow(db, id)!, owner.profile) };
}

/**
 * Mint a token. The plaintext is in the result and nowhere else: keep it out of logs. `tools` is accepted for
 * compatibility with older clients and ignored: a token uses whatever its owner grants in Agent access.
 */
export function mintClientToken(
  db: Database,
  owner: TokenOwner,
  input: { name: string; tools?: string[]; expiresInDays?: number }
): MintResult {
  return insertToken(db, owner, { name: input.name, expiresInDays: input.expiresInDays ?? DEFAULT_TOKEN_EXPIRY_DAYS });
}

/** A token is visible to its owner and to admins. With auth off every local session sees them all. */
function isVisible(row: TokenRow, viewer: TokenViewer): boolean {
  if (!viewer.authEnabled) return true;
  return viewer.role === 'admin' || (row.user_id !== null && row.user_id === viewer.userId);
}

export function listClientTokens(db: Database, viewer: TokenViewer, profile: string): ClientTokenMeta[] {
  const rows = db.prepare('SELECT * FROM mcp_client_tokens ORDER BY created_at DESC, rowid DESC').all() as TokenRow[];
  return rows.filter((r) => isVisible(r, viewer)).map((r) => metaOf(db, r, profile));
}

/** Revoke a token at once (and any grant rows it carried from before grants were profile-wide). False when it does not exist, is not visible, or is already revoked. */
export function revokeClientToken(db: Database, id: string, viewer: TokenViewer): boolean {
  const row = getRow(db, id);
  if (!row || row.revoked_at || !isVisible(row, viewer)) return false;
  db.transaction(() => {
    db.prepare('UPDATE mcp_client_tokens SET revoked_at = @now WHERE id = @id AND revoked_at IS NULL').run({ id, now: new Date().toISOString() });
    revokeGrantsForSession(db, tokenSession(id));
  })();
  return true;
}

/**
 * Mint a replacement with the same name, then revoke the old token, in one transaction: on a refusal the old token
 * is kept. Null when the token is not visible, revoked or expired, or when the viewer is not its owner: the
 * replacement is attributed to the owner, so an admin who could see it must not be able to obtain a working
 * credential for another user (an admin can still revoke it).
 */
export function rotateClientToken(db: Database, id: string, viewer: TokenViewer, profile: string): MintResult | null {
  const row = getRow(db, id);
  if (!row || row.revoked_at || killedBySwitch(row) || !isVisible(row, viewer) || new Date(row.expires_at).getTime() <= Date.now()) return null;
  if (row.user_id !== viewer.userId) return null;
  const role = liveRoleOf(db, row);
  if (role === null) return null;
  // The replacement lives as long as the original was minted for (nearest allowed lifetime).
  const createdMs = new Date(`${row.created_at.replace(' ', 'T')}${row.created_at.endsWith('Z') ? '' : 'Z'}`).getTime();
  const lifetimeDays = (new Date(row.expires_at).getTime() - createdMs) / DAY_MS;
  const expiresInDays = TOKEN_EXPIRY_DAYS.reduce((best, d) => (Math.abs(d - lifetimeDays) < Math.abs(best - lifetimeDays) ? d : best));

  let result: MintResult = failure(400, 'invalid_args', 'rotate failed');
  db.transaction(() => {
    result = insertToken(db, { userId: row.user_id, role, profile, authEnabled: isAuthEnabled(db) }, { name: row.name, expiresInDays, rotatedFrom: id });
    if (!result.ok) return;
    db.prepare('UPDATE mcp_client_tokens SET revoked_at = @now WHERE id = @id AND revoked_at IS NULL').run({ id, now: new Date().toISOString() });
    revokeGrantsForSession(db, tokenSession(id));
  })();
  return result;
}

export interface ResolvedClientToken {
  id: string;
  name: string;
  /** The owner's role right now (`admin` when the token has no owner). Visibility and role gates use this. */
  liveRole: Role;
  /**
   * The scope its calls run under: the owner, the owner's live role (the profile's grants only validate against
   * the role they were made with, so a demoted owner's admin grants stop working), the current profile, the fixed
   * client origin and `tok:<id>` (the audit identity; it grants nothing).
   */
  scope: RequestScope;
  /** The owner's live grants usable over /mcp, read at resolve time: a grant made or revoked in Agent access shows on the next request. */
  grants: McpGrant[];
  grantByTool: Map<string, string>;
}

/**
 * Resolve a bearer to its token, or null when it is not a live token of this
 * profile database: missing, wrong prefix, unknown, revoked, expired, or owned
 * by a user who is gone or deactivated. A token with no owner (minted while
 * auth was off) stops working once auth is enabled. A lookup by sha256 costs the
 * same whether the token exists or not. Refreshes `last_used_at` at most once a minute.
 */
export function resolveClientToken(db: Database, bearer: string | null, profile: string): ResolvedClientToken | null {
  if (!bearer || !bearer.startsWith(CLIENT_TOKEN_PREFIX)) return null;
  const row = db.prepare('SELECT * FROM mcp_client_tokens WHERE token_hash = @hash').get({ hash: sha256Hex(bearer) }) as TokenRow | undefined;
  if (!row || row.revoked_at || killedBySwitch(row)) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;
  if (row.user_id === null && isAuthEnabled(db)) return null;
  const liveRole = liveRoleOf(db, row);
  if (liveRole === null) return null;

  const now = Date.now();
  db.prepare('UPDATE mcp_client_tokens SET last_used_at = @now WHERE id = @id AND (last_used_at IS NULL OR last_used_at <= @cutoff)').run({
    id: row.id,
    now: new Date(now).toISOString(),
    cutoff: new Date(now - TOUCH_INTERVAL_MS).toISOString(),
  });

  const grants = clientUsableGrants(db, { userId: row.user_id, role: liveRole }, profile);
  return {
    id: row.id,
    name: row.name,
    liveRole,
    scope: { role: liveRole, userId: row.user_id, profile, origin: HTTP_MCP_ORIGIN, sessionGeneration: tokenSession(row.id), tokenId: row.id },
    grants,
    grantByTool: new Map(grants.map((g) => [g.tool_name, g.id])),
  };
}

/** The label of the token behind a `tok:<id>` session generation, for the approval card. Null for anything else. */
export function clientTokenName(db: Database, sessionGeneration: string): string | null {
  if (!sessionGeneration.startsWith('tok:')) return null;
  const row = db.prepare('SELECT name FROM mcp_client_tokens WHERE id = @id').get({ id: sessionGeneration.slice(4) }) as { name: string } | undefined;
  return row?.name ?? null;
}
