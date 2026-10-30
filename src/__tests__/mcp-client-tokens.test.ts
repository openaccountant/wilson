// @invariant NN-04
import { describe, expect, test, afterEach } from 'bun:test';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTestDb, seedTestData } from './helpers.js';
import { bfetch, count, firstTxnId, grantProfileTools, grantTools, makeUser, mintTestToken, testScope } from './mcp-helpers.js';
import { startDashboardServer, stopDashboardServer } from '../dashboard/server.js';
import { setInitialProfile, closeAll } from '../dashboard/db-manager.js';
import { disableAuth, enableAuth, verifyLogin } from '../dashboard/auth.js';
import { callTool, approveWebMcpOperation, exposedTools, grantLocalAccess, revokeAllForProfile } from '../mcp/engine.js';
import {
  clientUsableGrants,
  listClientTokens,
  mintClientToken,
  resolveClientToken,
  rotateClientToken,
  revokeClientToken,
} from '../mcp/client-tokens.js';
import { visibleToolDefs } from '../mcp/http-server.js';
import { setLimiterFor, RateLimiter } from '../mcp/rate-limit.js';
import { MCP_TOOL_CATALOG, getToolDef, schemaDigest } from '../mcp/tool-catalog.js';
import type { Database } from '../db/compat-sqlite.js';

/**
 * Dedicated `/mcp` client tokens (threat model T06, T07): shown once, stored as
 * sha256, revocable and rotatable, scoped from live state on every request, and
 * never offered a write tool while dashboard auth is off. A token carries no tools
 * of its own: it uses the profile's grants (its owner's, with auth on), the same
 * list every browser tab uses.
 */

const NO_AUTH_ADMIN = { userId: null, role: 'admin' as const };

let db: Database;
const servers: Awaited<ReturnType<typeof startDashboardServer>>['server'][] = [];

afterEach(() => {
  for (const s of servers) {
    try { stopDashboardServer(s); } catch { /* */ }
  }
  servers.length = 0;
  closeAll();
});

async function start() {
  db = createTestDb();
  seedTestData(db);
  setInitialProfile('test', db);
  const result = await startDashboardServer(db, 0);
  servers.push(result.server);
  return { db, base: `http://localhost:${result.server.port}` };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function connect(base: string, token: string): Promise<Client> {
  const client = new Client({ name: 'token-client', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

/** A bare JSON-RPC initialize, to read the HTTP status and error body the SDK client would hide. */
function rawInit(base: string, bearer?: string) {
  return fetch(base + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }),
  });
}

async function mintViaRoute(base: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await bfetch(base + '/api/mcp/client-tokens', { method: 'POST', headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}

describe('mint', () => {
  test('the plaintext is returned once and the database holds only its sha256', async () => {
    const { base, db: sdb } = await start();
    const minted = await mintViaRoute(base, { name: 'Hronaut laptop', tools: ['search_transactions'], expiresInDays: 7 });
    expect(minted.status).toBe(200);
    const token: string = minted.body.token;
    expect(token.startsWith('wmcp_')).toBe(true);
    expect(token.length).toBeGreaterThanOrEqual(5 + 43); // 32 bytes as base64url is 43 characters

    const row = sdb.prepare('SELECT * FROM mcp_client_tokens').get() as any;
    expect(row.token_hash).toBe(sha256(token));
    expect(row.token_prefix).toBe(token.slice(0, 12));
    expect(JSON.stringify(row)).not.toContain(token);
    expect(row.name).toBe('Hronaut laptop');
    expect(row.user_id).toBeNull();
    // The expiry honours expiresInDays (7 days, give or take a minute).
    expect(new Date(row.expires_at).getTime() - Date.now()).toBeGreaterThan(7 * 86_400_000 - 60_000);
    expect(new Date(row.expires_at).getTime() - Date.now()).toBeLessThan(7 * 86_400_000 + 60_000);

    // A token has no tools of its own: the `tools` it was sent are ignored and no grant row is written for it.
    expect(count(sdb, 'mcp_grants')).toBe(0);
    expect(minted.body.meta.id).toBe(row.id);
    expect(minted.body.meta.tools).toEqual([]);
    // What Agent access grants, it can use.
    grantProfileTools(sdb, NO_AUTH_ADMIN, ['search_transactions']);
    expect(listClientTokens(sdb, { ...NO_AUTH_ADMIN, authEnabled: false }, 'test')[0].tools).toEqual(['search_transactions']);
  });

  test('defaults to a 30 day expiry; an expiry outside 1/7/30/90 is a 400', async () => {
    const { base, db: sdb } = await start();
    const ok = await mintViaRoute(base, { name: 'default', tools: ['get_cash_forecast'] });
    expect(ok.status).toBe(200);
    const row = sdb.prepare('SELECT expires_at FROM mcp_client_tokens').get() as { expires_at: string };
    expect(new Date(row.expires_at).getTime() - Date.now()).toBeGreaterThan(30 * 86_400_000 - 60_000);
    for (const bad of [0, 2, 365]) {
      expect((await mintViaRoute(base, { name: 'bad', tools: ['get_cash_forecast'], expiresInDays: bad })).status).toBe(400);
    }
  });

  test('GET never returns the plaintext or the hash', async () => {
    const { base } = await start();
    const minted = await mintViaRoute(base, { name: 'a' });
    expect(minted.status).toBe(200);
    grantProfileTools(db, NO_AUTH_ADMIN, ['search_transactions', 'get_cash_forecast']);
    const res = await bfetch(base + '/api/mcp/client-tokens');
    const text = await res.text();
    expect(text).not.toContain(minted.body.token);
    expect(text).not.toContain('token_hash');
    expect(text).not.toContain(sha256(minted.body.token));
    const list = JSON.parse(text).tokens;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: minted.body.meta.id, name: 'a', token_prefix: minted.body.token.slice(0, 12), revoked_at: null });
    expect(list[0].tools).toEqual(['get_cash_forecast', 'search_transactions']);
  });

  test('with auth off a granted write tool is not offered to a client; the mint ignores the tools it was sent', async () => {
    const { base, db: sdb } = await start();
    const res = await mintViaRoute(base, { name: 'writer', tools: ['categorize_transaction'] });
    expect(res.status).toBe(200);
    expect(count(sdb, 'mcp_grants')).toBe(0);
    grantProfileTools(sdb, NO_AUTH_ADMIN, ['categorize_transaction', 'search_transactions']);
    expect(listClientTokens(sdb, { ...NO_AUTH_ADMIN, authEnabled: false }, 'test')[0].tools).toEqual(['search_transactions']);
    const client = await connect(base, res.body.token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['search_transactions']);
    await client.close();
  });

  test('a client is offered only tools that run over /mcp: a tab-only grant never reaches it', () => {
    const sdb = createTestDb();
    seedTestData(sdb);
    // A page tool and a declarative form are granted in Agent access (they are the tab's), next to a read.
    grantProfileTools(sdb, NO_AUTH_ADMIN, ['search_transactions', 'open_tab', 'fill_transaction_filters']);
    expect(exposedTools(sdb, testScope()).map((t) => t.name).sort()).toEqual(['fill_transaction_filters', 'open_tab', 'search_transactions']);
    expect(clientUsableGrants(sdb, NO_AUTH_ADMIN, 'test').map((g) => g.tool_name)).toEqual(['search_transactions']);
    expect(exposedTools(sdb, testScope(), 'http-mcp').map((t) => t.name)).toEqual(['search_transactions']);
  });

  test('a viewer cannot grant a write tool, so a viewer\'s token never gets one; an admin with auth on can', async () => {
    const { base, db: sdb } = await start();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    const viewer = await makeUser(sdb, 'viewer1', 'viewer');
    enableAuth(sdb);
    const viewerToken = (await verifyLogin(sdb, 'viewer1', 'password123'))!.token;
    const adminToken = (await verifyLogin(sdb, 'admin1', 'password123'))!.token;

    const refused = await bfetch(base + '/api/mcp/grants', {
      method: 'POST',
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${viewerToken}`, 'X-Wilson-Agent-Session': crypto.randomUUID() },
      body: JSON.stringify({ tools: ['categorize_transaction'] }),
    });
    expect(refused.status).toBe(403);
    const viewerMint = await mintViaRoute(base, { name: 'v', tools: ['categorize_transaction'] }, { Authorization: `Bearer ${viewerToken}` });
    expect(viewerMint.status).toBe(200);
    grantProfileTools(sdb, { userId: viewer.id, role: 'viewer' }, ['search_transactions']);
    const vc = await connect(base, viewerMint.body.token);
    expect((await vc.listTools()).tools.map((t) => t.name)).toEqual(['search_transactions']);
    await vc.close();

    const adminMint = await mintViaRoute(base, { name: 'a' }, { Authorization: `Bearer ${adminToken}` });
    expect(adminMint.status).toBe(200);
    expect((sdb.prepare('SELECT user_id FROM mcp_client_tokens WHERE id = @id').get({ id: adminMint.body.meta.id }) as any).user_id).toBe(admin.id);
    grantProfileTools(sdb, { userId: admin.id, role: 'admin' }, ['categorize_transaction']);
    const ac = await connect(base, adminMint.body.token);
    // A write tool brings get_operation_result along, so the client can read back the outcome later.
    expect((await ac.listTools()).tools.map((t) => t.name).sort()).toEqual(['categorize_transaction', 'get_operation_result']);
    await ac.close();
  });

  test('the client-token routes need browser proof (no Origin → 403 origin_required)', async () => {
    const { base, db: sdb } = await start();
    const minted = await mintViaRoute(base, { name: 'a', tools: ['get_cash_forecast'] });
    const id = minted.body.meta.id;
    const noProof = (path: string, method: string, body?: unknown) =>
      fetch(base + path, { method, headers: JSON_HEADERS, body: body ? JSON.stringify(body) : undefined });

    for (const [path, method, body] of [
      ['/api/mcp/client-tokens', 'POST', { name: 'x', tools: ['get_cash_forecast'] }],
      [`/api/mcp/client-tokens/${id}`, 'DELETE', undefined],
      [`/api/mcp/client-tokens/${id}/rotate`, 'POST', undefined],
    ] as const) {
      const res = await noProof(path, method, body);
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).error.code).toBe('origin_required');
    }
    expect(count(sdb, 'mcp_client_tokens')).toBe(1);
    expect(count(sdb, 'mcp_client_tokens', 'revoked_at IS NOT NULL')).toBe(0);
  });

  test('minting is limited to 5 per hour per user', async () => {
    const { base, db: sdb } = await start();
    setLimiterFor(sdb, new RateLimiter());
    for (let i = 0; i < 5; i++) expect((await mintViaRoute(base, { name: `t${i}`, tools: ['get_cash_forecast'] })).status).toBe(200);
    const sixth = await bfetch(base + '/api/mcp/client-tokens', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ name: 't6', tools: ['get_cash_forecast'] }) });
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get('Retry-After')).not.toBeNull();
  });
});

describe('/mcp authentication', () => {
  test('a minted token lists exactly its granted, http-mcp capable tools and can call a read tool', async () => {
    const { base, db: sdb } = await start();
    const { token } = mintTestToken(sdb, ['search_transactions', 'get_cash_forecast']);
    const client = await connect(base, token);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(['get_cash_forecast', 'search_transactions']);
    const result = await client.callTool({ name: 'search_transactions', arguments: { query: 'groceries' } });
    expect(JSON.parse((result.content as any)[0].text).total).toBe(2);
    await client.close();
  });

  test('a tab sessionGeneration as the bearer → 401 with the migration hint', async () => {
    const { base } = await start();
    const res = await rawInit(base, '10000000-0000-4000-8000-000000000099');
    expect(res.status).toBe(401);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toContain('no longer accepts the tab session id');
    expect(body.error.message).toContain('Settings → Agent access → External MCP clients');
    expect(res.headers.get('WWW-Authenticate')).toContain('Bearer');
  });

  test('no bearer, and a wmcp_ token nobody minted, are 401 too', async () => {
    const { base } = await start();
    expect((await rawInit(base)).status).toBe(401);
    expect((await rawInit(base, 'wmcp_' + 'A'.repeat(43))).status).toBe(401);
  });

  test('revoked → zero tools and 401; the profile\'s grants stay for the other agents', async () => {
    const { base, db: sdb } = await start();
    const minted = await mintViaRoute(base, { name: 'a' });
    grantProfileTools(sdb, NO_AUTH_ADMIN, ['search_transactions']);
    const token: string = minted.body.token;
    expect((await rawInit(base, token)).status).toBe(200);

    const res = await bfetch(`${base}/api/mcp/client-tokens/${minted.body.meta.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).revoked).toBe(true);

    expect((await rawInit(base, token)).status).toBe(401);
    const listed = listClientTokens(sdb, { userId: null, role: 'admin', authEnabled: false }, 'test');
    expect(listed[0].tools).toEqual([]);
    expect(listed[0].revoked_at).not.toBeNull();
    expect(count(sdb, 'mcp_grants', 'revoked_at IS NULL')).toBe(1);
    // Revoking a token that is already revoked, or does not exist, is a 404.
    const again = await bfetch(`${base}/api/mcp/client-tokens/${minted.body.meta.id}`, { method: 'DELETE' });
    expect(again.status).toBe(404);
  });

  test('rotate: the old token is 401 at once, the new one works with the same tools', async () => {
    const { base, db: sdb } = await start();
    const minted = await mintViaRoute(base, { name: 'laptop', expiresInDays: 90 });
    grantProfileTools(sdb, NO_AUTH_ADMIN, ['search_transactions', 'get_cash_forecast']);
    const oldToken: string = minted.body.token;

    const res = await bfetch(`${base}/api/mcp/client-tokens/${minted.body.meta.id}/rotate`, { method: 'POST' });
    expect(res.status).toBe(200);
    const rotated = (await res.json()) as any;
    expect(rotated.token).not.toBe(oldToken);
    expect(rotated.token.startsWith('wmcp_')).toBe(true);
    expect(rotated.meta.name).toBe('laptop');
    expect(rotated.meta.tools).toEqual(['get_cash_forecast', 'search_transactions']);

    expect((await rawInit(base, oldToken)).status).toBe(401);
    const client = await connect(base, rotated.token);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['get_cash_forecast', 'search_transactions']);
    await client.close();

    const newRow = sdb.prepare('SELECT rotated_from FROM mcp_client_tokens WHERE id = @id').get({ id: rotated.meta.id }) as { rotated_from: string };
    expect(newRow.rotated_from).toBe(minted.body.meta.id);
    expect((sdb.prepare('SELECT revoked_at FROM mcp_client_tokens WHERE id = @id').get({ id: minted.body.meta.id }) as any).revoked_at).not.toBeNull();
  });

  test('rotate after auth was turned off: the new token works, and is offered no write tool', async () => {
    const { base, db: sdb } = await start();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    enableAuth(sdb);
    const minted = mintTestToken(sdb, ['update_transaction', 'search_transactions'], { userId: admin.id, authEnabled: true });
    disableAuth(sdb);
    const out = rotateClientToken(sdb, minted.id, { userId: admin.id, role: 'admin', authEnabled: false }, 'test');
    expect(out && out.ok).toBe(true);
    const client = await connect(base, (out as any).token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['search_transactions', 'get_operation_result']);
    await client.close();
  });

  test('D3: an http-mcp operation raised while auth was on is stale (auth_disabled) if auth is turned off before it is approved', async () => {
    const { db: sdb } = await start();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    enableAuth(sdb);
    const { token } = mintTestToken(sdb, ['update_transaction'], { userId: admin.id, authEnabled: true });
    const resolved = resolveClientToken(sdb, token, 'test')!;
    const txnId = firstTxnId(sdb);
    const before = (sdb.prepare('SELECT notes FROM transactions WHERE id = @id').get({ id: txnId }) as { notes: string | null }).notes;
    const created = await callTool(sdb, resolved.scope, resolved.grantByTool.get('update_transaction')!, 'update_transaction', { id: txnId, notes: 'sneaky' }, 'http-mcp');
    expect(created.ok && created.kind === 'operation').toBe(true);
    const operationId = (created as any).operation.id as string;

    disableAuth(sdb);
    const outcome = approveWebMcpOperation(sdb, operationId, 'test');
    expect(outcome).toEqual({ outcome: 'stale', reason: 'auth_disabled' });
    const row = sdb.prepare('SELECT status FROM mcp_operations WHERE id = @id').get({ id: operationId }) as { status: string };
    expect(row.status).toBe('stale');
    expect((sdb.prepare('SELECT notes FROM transactions WHERE id = @id').get({ id: txnId }) as { notes: string | null }).notes).toBe(before);
  });

  test('D5: rotate is owner-only: an admin cannot mint a credential attributed to another user, but can still revoke', async () => {
    const { db: sdb } = await start();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    const other = await makeUser(sdb, 'admin2', 'admin');
    enableAuth(sdb);
    const mine = mintTestToken(sdb, ['get_cash_forecast'], { userId: other.id, authEnabled: true, name: 'theirs' });
    const asAdmin = { userId: admin.id, role: 'admin' as const, authEnabled: true };
    expect(rotateClientToken(sdb, mine.id, asAdmin, 'test')).toBeNull();
    expect(count(sdb, 'mcp_client_tokens')).toBe(1);
    expect((sdb.prepare('SELECT revoked_at FROM mcp_client_tokens WHERE id = @id').get({ id: mine.id }) as any).revoked_at).toBeNull();
    // The owner can.
    const rotated = rotateClientToken(sdb, mine.id, { userId: other.id, role: 'admin', authEnabled: true }, 'test');
    expect(rotated && rotated.ok).toBe(true);
    // An admin can still revoke somebody else's token.
    const another = mintTestToken(sdb, ['get_cash_forecast'], { userId: other.id, authEnabled: true, name: 'again' });
    expect(revokeClientToken(sdb, another.id, asAdmin)).toBe(true);
  });

  test('D5: the rotate route answers 404 for an admin rotating another user\'s token', async () => {
    const { base, db: sdb } = await start();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    const other = await makeUser(sdb, 'admin2', 'admin');
    enableAuth(sdb);
    const human = (await verifyLogin(sdb, 'admin1', 'password123'))!.token;
    const theirs = mintTestToken(sdb, ['get_cash_forecast'], { userId: other.id, authEnabled: true });
    const res = await bfetch(`${base}/api/mcp/client-tokens/${theirs.id}/rotate`, { method: 'POST', headers: { Authorization: `Bearer ${human}` } });
    expect(res.status).toBe(404);
    expect(admin.id).not.toBe(other.id);
  });

  test('expired → 401', async () => {
    const { base, db: sdb } = await start();
    const { token } = mintTestToken(sdb, ['search_transactions']);
    expect((await rawInit(base, token)).status).toBe(200);
    sdb.prepare("UPDATE mcp_client_tokens SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    expect((await rawInit(base, token)).status).toBe(401);
  });

  test('a profile switch → 401: the token lives in the other profile database', async () => {
    const { base, db: sdb } = await start();
    const { token } = mintTestToken(sdb, ['search_transactions']);
    expect((await rawInit(base, token)).status).toBe(200);
    setInitialProfile('other-profile', createTestDb()); // the active profile (and its database) changes
    expect((await rawInit(base, token)).status).toBe(401);
  });

  test('a deactivated user → 401', async () => {
    const { base, db: sdb } = await start();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    enableAuth(sdb);
    const { token } = mintTestToken(sdb, ['search_transactions'], { userId: admin.id, authEnabled: true });
    expect((await rawInit(base, token)).status).toBe(200);
    sdb.prepare('UPDATE dashboard_users SET is_active = 0 WHERE id = @id').run({ id: admin.id });
    expect((await rawInit(base, token)).status).toBe(401);
  });

  test('an ownerless token (minted with auth off) stops working once auth is enabled', async () => {
    const { base, db: sdb } = await start();
    const { token } = mintTestToken(sdb, ['search_transactions']);
    expect((await rawInit(base, token)).status).toBe(200);
    await makeUser(sdb, 'admin1', 'admin');
    enableAuth(sdb);
    expect((await rawInit(base, token)).status).toBe(401);
  });

  test('a demoted user loses the grants made as admin, everywhere; a write call is 403; re-granted reads come back', async () => {
    const { base, db: sdb } = await start();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    enableAuth(sdb);
    const { token, id } = mintTestToken(sdb, ['search_transactions', 'update_transaction'], { userId: admin.id, authEnabled: true });

    let client = await connect(base, token);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['get_operation_result', 'search_transactions', 'update_transaction']);
    await client.close();

    const grantId = resolveClientToken(sdb, token, 'test')!.grantByTool.get('update_transaction')!;
    sdb.prepare("UPDATE dashboard_users SET role = 'viewer' WHERE id = @id").run({ id: admin.id });
    // Grants are made under a role: the ones made as admin no longer match, for a tab or a client alike.
    client = await connect(base, token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([]);
    await client.close();
    grantProfileTools(sdb, { userId: admin.id, role: 'viewer' }, ['search_transactions']);
    client = await connect(base, token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['search_transactions']);
    const read = await client.callTool({ name: 'search_transactions', arguments: { query: 'groceries' } });
    expect(JSON.parse((read.content as any)[0].text).total).toBe(2);
    await client.close();

    // The engine refuses the write on its own, under the old grant.
    const resolved = resolveClientToken(sdb, token, 'test')!;
    expect(resolved.id).toBe(id);
    const refused = await callTool(sdb, resolved.scope, grantId, 'update_transaction', { id: firstTxnId(sdb), notes: 'x' }, 'http-mcp');
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.status).toBe(403);
    expect(count(sdb, 'mcp_operations')).toBe(0);
  });

  test('auth disabled after mint hides the write tools from tools/list and refuses them at call time', async () => {
    const { base, db: sdb } = await start();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    enableAuth(sdb);
    const { token } = mintTestToken(sdb, ['search_transactions', 'update_transaction'], { userId: admin.id, authEnabled: true });
    disableAuth(sdb);

    const client = await connect(base, token);
    // get_operation_result (granted with the write tool while auth was on) only reads back this client's own outcomes.
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['search_transactions', 'get_operation_result']);
    await client.close();

    const resolved = resolveClientToken(sdb, token, 'test')!;
    const refused = await callTool(sdb, resolved.scope, resolved.grantByTool.get('update_transaction')!, 'update_transaction', { id: firstTxnId(sdb), notes: 'x' }, 'http-mcp');
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.status).toBe(403);
    expect(count(sdb, 'mcp_operations')).toBe(0);
  });

  test('tools/list excludes a tool without http-mcp in its transports, a stale digest, and admin tools for a viewer', () => {
    const mk = (name: string, over: Record<string, unknown>) => ({ name, classification: 'read', minRole: 'viewer', transports: ['webmcp', 'http-mcp'], ...over }) as any;
    const catalog = [
      mk('both', {}),
      mk('tab_only', { transports: ['webmcp'] }),
      mk('stale', {}),
      mk('writer', { classification: 'mutating', minRole: 'admin' }),
      mk('admin_read', { minRole: 'admin' }),
    ];
    const grants = ['both', 'tab_only', 'stale', 'writer', 'admin_read'].map((tool_name) => ({ tool_name, schema_digest: tool_name === 'stale' ? 'old' : 'ok' })) as any;
    const names = (ctx: { authEnabled: boolean; liveRole: 'admin' | 'viewer' }) => visibleToolDefs(catalog, grants, ctx, () => 'ok').map((d) => d.name);

    expect(names({ authEnabled: true, liveRole: 'admin' })).toEqual(['both', 'writer', 'admin_read']);
    expect(names({ authEnabled: false, liveRole: 'admin' })).toEqual(['both', 'admin_read']);
    expect(names({ authEnabled: true, liveRole: 'viewer' })).toEqual(['both']);
  });

  test('a valid token still works while the invalid-bearer bucket is exhausted', async () => {
    const { base, db: sdb } = await start();
    setLimiterFor(sdb, new RateLimiter());
    const { token } = mintTestToken(sdb, ['search_transactions']);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await rawInit(base, `wmcp_${'B'.repeat(42)}${i % 10}`)).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);

    const client = await connect(base, token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['search_transactions']);
    await client.close();
  });

  test('a token touches last_used_at at most once per 60 seconds', async () => {
    const { db: sdb } = await start();
    const { token, id } = mintTestToken(sdb, ['search_transactions']);
    const last = () => (sdb.prepare('SELECT last_used_at FROM mcp_client_tokens WHERE id = @id').get({ id }) as { last_used_at: string | null }).last_used_at;
    expect(last()).toBeNull();
    resolveClientToken(sdb, token, 'test');
    const first = last();
    expect(first).not.toBeNull();
    sdb.prepare('UPDATE mcp_client_tokens SET last_used_at = @v WHERE id = @id').run({ id, v: '2000-01-01T00:00:00.000Z' });
    // Within a minute of the recorded use: untouched.
    sdb.prepare('UPDATE mcp_client_tokens SET last_used_at = @v WHERE id = @id').run({ id, v: new Date(Date.now() - 5_000).toISOString() });
    const recent = last();
    resolveClientToken(sdb, token, 'test');
    expect(last()).toBe(recent);
    // Older than a minute: refreshed.
    sdb.prepare('UPDATE mcp_client_tokens SET last_used_at = @v WHERE id = @id').run({ id, v: new Date(Date.now() - 120_000).toISOString() });
    resolveClientToken(sdb, token, 'test');
    expect(new Date(last()!).getTime()).toBeGreaterThan(Date.now() - 5_000);
  });
});

describe('get_operation_result', () => {
  function setup() {
    const sdb = createTestDb();
    seedTestData(sdb);
    return sdb;
  }

  test('is a read tool offered on /mcp only', () => {
    const def = getToolDef('get_operation_result')!;
    expect(def.classification).toBe('read');
    expect([...def.transports]).toEqual(['http-mcp']);
    expect(MCP_TOOL_CATALOG.filter((d) => !d.transports.includes('webmcp')).map((d) => d.name)).toEqual(['get_operation_result']);
    expect(schemaDigest('get_operation_result')).not.toBe('');
  });

  test('returns the outcome of an operation this token created, and 404 for anyone else', async () => {
    const sdb = setup();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    enableAuth(sdb);
    const a = mintTestToken(sdb, ['update_transaction', 'get_operation_result'], { userId: admin.id, authEnabled: true, name: 'A' });
    const b = mintTestToken(sdb, ['update_transaction', 'get_operation_result'], { userId: admin.id, authEnabled: true, name: 'B' });
    const ra = resolveClientToken(sdb, a.token, 'test')!;
    const rb = resolveClientToken(sdb, b.token, 'test')!;

    const txnId = firstTxnId(sdb);
    const created = await callTool(sdb, ra.scope, ra.grantByTool.get('update_transaction')!, 'update_transaction', { id: txnId, notes: 'from A' }, 'http-mcp');
    expect(created.ok && created.kind === 'operation').toBe(true);
    const operationId = (created as any).operation.id as string;

    const fetchResult = (r: typeof ra, id: string) =>
      callTool(sdb, r.scope, r.grantByTool.get('get_operation_result')!, 'get_operation_result', { operationId: id }, 'http-mcp');

    const pending = await fetchResult(ra, operationId);
    expect(pending.ok && pending.kind === 'read' && (pending.data as any).outcome).toBe('pending');

    const other = await fetchResult(rb, operationId);
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.status).toBe(404);
    const missing = await fetchResult(ra, '00000000-0000-4000-8000-000000000000');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.status).toBe(404);

    expect(approveWebMcpOperation(sdb, operationId, 'test').outcome).toBe('committed');
    const done = await fetchResult(ra, operationId);
    expect(done.ok && done.kind === 'read').toBe(true);
    const data = (done as any).data;
    expect(data.outcome).toBe('committed');
    expect(data.operationId).toBe(operationId);
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(1500);
  });

  test('is not reachable from a browser tab (/api/mcp/call is the webmcp transport)', async () => {
    const sdb = setup();
    const result = await callTool(sdb, { role: 'admin', userId: null, profile: 'test', origin: 'http://localhost:3141', sessionGeneration: crypto.randomUUID() }, 'x', 'get_operation_result', { operationId: crypto.randomUUID() }, 'imperative');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(404);
  });
});

describe('token audit and operation labels', () => {
  test('a /mcp read is audited as principal_kind client_token with the token id, never the secret', async () => {
    const { base, db: sdb } = await start();
    const { token, id } = mintTestToken(sdb, ['search_transactions']);
    const client = await connect(base, token);
    await client.callTool({ name: 'search_transactions', arguments: { query: 'groceries' } });
    await client.close();
    const row = sdb.prepare("SELECT principal_kind, principal_id, transport FROM mcp_audit_log WHERE decision = 'allowed'").get() as any;
    expect(row).toEqual({ principal_kind: 'client_token', principal_id: id, transport: 'http-mcp' });
    expect(JSON.stringify(sdb.prepare('SELECT * FROM mcp_audit_log').all())).not.toContain(token);
  });

  test('an operation raised by a token is labelled with the token name for the human', async () => {
    const { base, db: sdb } = await start();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    enableAuth(sdb);
    const humanToken = (await verifyLogin(sdb, 'admin1', 'password123'))!.token;
    const { token } = mintTestToken(sdb, ['update_transaction'], { userId: admin.id, authEnabled: true, name: 'Hronaut laptop' });
    const resolved = resolveClientToken(sdb, token, 'test')!;
    await callTool(sdb, resolved.scope, resolved.grantByTool.get('update_transaction')!, 'update_transaction', { id: firstTxnId(sdb), notes: 'x' }, 'http-mcp');

    const res = await bfetch(base + '/api/mcp/operations', { headers: { Authorization: `Bearer ${humanToken}`, 'X-Wilson-Agent-Session': crypto.randomUUID() } });
    const ops = ((await res.json()) as any).operations;
    expect(ops).toHaveLength(1);
    expect(ops[0].requestedBy.kind).toBe('external_client');
    expect(ops[0].requestedBy.label).toContain('Hronaut laptop');
    expect(JSON.stringify(ops)).not.toContain('tok:');
  });
});

describe('mint rules in the module', () => {
  test('mintClientToken needs no tools and refuses a hidden-character name', () => {
    const sdb = createTestDb();
    const owner = { userId: null, role: 'admin' as const, profile: 'test', authEnabled: false };
    expect(mintClientToken(sdb, owner, { name: 'x' })).toMatchObject({ ok: true });
    expect(mintClientToken(sdb, owner, { name: 'x', tools: [] })).toMatchObject({ ok: true });
    expect(mintClientToken(sdb, owner, { name: 'bad‮name', tools: ['get_cash_forecast'] })).toMatchObject({ ok: false, status: 400 });
    expect(mintClientToken(sdb, owner, { name: '   ', tools: ['get_cash_forecast'] })).toMatchObject({ ok: false, status: 400 });
  });

  test('a viewer lists and revokes only their own tokens; an admin sees all', async () => {
    const sdb = createTestDb();
    const admin = await makeUser(sdb, 'admin1', 'admin');
    const viewer = await makeUser(sdb, 'viewer1', 'viewer');
    enableAuth(sdb);
    const a = mintTestToken(sdb, ['get_cash_forecast'], { userId: admin.id, authEnabled: true, name: 'admin token' });
    mintTestToken(sdb, ['get_cash_forecast'], { userId: viewer.id, role: 'viewer', authEnabled: true, name: 'viewer token' });

    const asViewer = { userId: viewer.id, role: 'viewer' as const, authEnabled: true };
    const asAdmin = { userId: admin.id, role: 'admin' as const, authEnabled: true };
    expect(listClientTokens(sdb, asViewer, 'test').map((t) => t.name)).toEqual(['viewer token']);
    expect(listClientTokens(sdb, asAdmin, 'test').map((t) => t.name).sort()).toEqual(['admin token', 'viewer token']);
    expect(revokeClientToken(sdb, a.id, asViewer)).toBe(false);
    expect(revokeClientToken(sdb, a.id, asAdmin)).toBe(true);
  });
});

describe('a token follows Agent access live', () => {
  const asNoAuth = { ...NO_AUTH_ADMIN, authEnabled: false };
  const tokenTools = (d: Database) => listClientTokens(d, asNoAuth, 'test')[0].tools;

  test('a grant made from one session is visible to another session and to a client token; revoke-all clears both', async () => {
    const { base, db: sdb } = await start();
    const { token } = mintTestToken(sdb, []);
    const tabA = testScope();
    const tabB = testScope(); // another browser: a different agent session id
    grantTools(sdb, tabA, ['get_spending_summary', 'search_transactions']);
    expect(exposedTools(sdb, tabB).map((t) => t.name).sort()).toEqual(['get_spending_summary', 'search_transactions']);
    const client = await connect(base, token);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['get_spending_summary', 'search_transactions']);
    const result = await client.callTool({ name: 'get_spending_summary', arguments: {} });
    expect(result.isError).toBeFalsy();
    await client.close();

    expect(revokeAllForProfile(sdb, tabB)).toBe(2);
    expect(exposedTools(sdb, tabA)).toEqual([]);
    expect(tokenTools(sdb)).toEqual([]);
    const after = await connect(base, token);
    expect((await after.listTools()).tools).toEqual([]);
    await after.close();
  });

  test('the grant lifetime ends it for every surface', async () => {
    const sdb = createTestDb();
    seedTestData(sdb);
    mintTestToken(sdb, ['search_transactions']);
    expect(tokenTools(sdb)).toEqual(['search_transactions']);
    sdb.prepare("UPDATE mcp_grants SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    expect(tokenTools(sdb)).toEqual([]);
    expect(exposedTools(sdb, testScope())).toEqual([]);
  });

  test('with auth on, one user\'s grants are not another\'s, in a tab or a client', async () => {
    const sdb = createTestDb();
    seedTestData(sdb);
    const a = await makeUser(sdb, 'alice', 'admin');
    const b = await makeUser(sdb, 'bob', 'admin');
    enableAuth(sdb);
    grantTools(sdb, testScope({ userId: a.id }), ['search_transactions']);
    const tokenA = mintTestToken(sdb, [], { userId: a.id, authEnabled: true });
    const tokenB = mintTestToken(sdb, [], { userId: b.id, authEnabled: true });
    expect(resolveClientToken(sdb, tokenA.token, 'test')!.grants.map((g) => g.tool_name)).toEqual(['search_transactions']);
    expect(resolveClientToken(sdb, tokenB.token, 'test')!.grants).toEqual([]);
    expect(exposedTools(sdb, testScope({ userId: b.id }))).toEqual([]);
    // Bob's revoke-all leaves Alice's grant alone.
    expect(revokeAllForProfile(sdb, testScope({ userId: b.id }))).toBe(0);
    expect(exposedTools(sdb, testScope({ userId: a.id })).map((t) => t.name)).toEqual(['search_transactions']);
  });

  test('a viewer still cannot be granted a write tool, from any surface', async () => {
    const sdb = createTestDb();
    const viewer = await makeUser(sdb, 'viewer1', 'viewer');
    enableAuth(sdb);
    const out = grantLocalAccess(sdb, testScope({ userId: viewer.id, role: 'viewer' }), ['update_transaction']);
    expect(out).toMatchObject({ ok: false, status: 403, code: 'role_forbidden' });
  });

  test('with auth off a client\'s write call is refused even under a live grant', async () => {
    const sdb = createTestDb();
    seedTestData(sdb);
    const { token } = mintTestToken(sdb, ['update_transaction']);
    const resolved = resolveClientToken(sdb, token, 'test')!;
    const grantId = listClientGrantId(sdb, 'update_transaction');
    const refused = await callTool(sdb, resolved.scope, grantId, 'update_transaction', { id: firstTxnId(sdb), notes: 'x' }, 'http-mcp');
    expect(refused).toMatchObject({ ok: false, status: 403 });
    expect(count(sdb, 'mcp_operations')).toBe(0);
  });

  test('a tab-only tool is refused over /mcp even with its grant id', async () => {
    const sdb = createTestDb();
    seedTestData(sdb);
    const { token } = mintTestToken(sdb, ['open_tab']);
    const resolved = resolveClientToken(sdb, token, 'test')!;
    expect(resolved.grantByTool.has('open_tab')).toBe(false);
    const refused = await callTool(sdb, resolved.scope, listClientGrantId(sdb, 'open_tab'), 'open_tab', { tab: 'transactions' }, 'http-mcp');
    expect(refused).toMatchObject({ ok: false, status: 404, code: 'unknown_tool' });
  });

  test('a tool turned Off is not offered to a client, granted or not', async () => {
    const { setPolicy } = await import('../mcp/policies.js');
    const sdb = createTestDb();
    mintTestToken(sdb, ['get_cash_forecast', 'search_transactions']);
    setPolicy(sdb, asNoAuth, 'get_cash_forecast', 'off');
    expect(tokenTools(sdb)).toEqual(['search_transactions']);
  });

  test('a legacy token grant row (from a token\'s own tool list) gives nothing', () => {
    const sdb = createTestDb();
    const { id, token } = mintTestToken(sdb, []);
    sdb.prepare(`INSERT INTO mcp_grants (id, batch_id, tool_name, schema_digest, user_id, role, profile, origin, session_generation, created_at, expires_at)
      VALUES ('legacy', 'b', 'search_transactions', @digest, NULL, 'admin', 'test', 'http-mcp-client', @session, @now, @exp)`).run({
      digest: schemaDigest('search_transactions'), session: `tok:${id}`, now: new Date().toISOString(), exp: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(resolveClientToken(sdb, token, 'test')!.grants).toEqual([]);
    expect(exposedTools(sdb, testScope())).toEqual([]);
  });

  test('PUT /api/mcp/client-tokens/:id/tools is gone (a token has no tool list to edit)', async () => {
    const { base, db: sdb } = await start();
    const { id } = mintTestToken(sdb, []);
    const res = await bfetch(`${base}/api/mcp/client-tokens/${id}/tools`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ tools: ['get_cash_forecast'] }) });
    expect(res.status).toBe(404);
  });
});

/** The live grant id for `tool` in the auth-off profile list (what a tab would hold). */
function listClientGrantId(d: Database, tool: string): string {
  return (d.prepare("SELECT id FROM mcp_grants WHERE tool_name = @tool AND revoked_at IS NULL").get({ tool }) as { id: string }).id;
}
