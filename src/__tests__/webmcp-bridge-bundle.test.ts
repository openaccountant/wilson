import { describe, expect, test, afterEach } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { createTestDb, seedTestData } from './helpers.js';
import { bfetch, count } from './mcp-helpers.js';
import { startDashboardServer, stopDashboardServer } from '../dashboard/server.js';
import { setInitialProfile, closeAll } from '../dashboard/db-manager.js';
import { TOOL_SYNC_LIVE_MS, TOOL_SYNC_LATE_REGISTRATION_MS, TOOL_SYNC_LATE_ATTEMPTS } from '../dashboard/webmcp-polling.js';
import { WILSON_AGENT_CHANNEL, WILSON_MCP_SESSION_KEY, WILSON_GRANTS_CHANGED_EVENT, WILSON_AGENT_STATE_CHANGED_EVENT } from '../dashboard/webmcp-session.js';
import { SESSION_HEADER } from '../dashboard/webmcp-bridge-core.js';
import { KILL_SWITCH_MESSAGE } from '../mcp/global-state.js';

/**
 * Runs the real bundle the server serves at /webmcp-bridge.js against a stub
 * DOM and `document.modelContext`, with the real dashboard server behind it.
 * Proves the bridge actually registers the granted tools and routes every
 * `execute` through the single /api/mcp/call endpoint.
 */

const servers: Awaited<ReturnType<typeof startDashboardServer>>['server'][] = [];
afterEach(() => {
  for (const s of servers) {
    try { stopDashboardServer(s); } catch { /* */ }
  }
  servers.length = 0;
  closeAll();
});

interface RegisteredTool {
  name: string;
  description: string;
  annotations: Record<string, boolean>;
  execute: (args: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<unknown>;
}

function stubElement(): any {
  const el: any = {
    style: {}, hidden: false, textContent: '', children: [],
    append() {}, appendChild() {}, replaceChildren() {}, remove() {}, addEventListener() {}, insertRow: () => stubElement(),
  };
  return el;
}

/** A minimal in-memory BroadcastChannel: same-name channels in other objects hear a post, the poster does not. */
class FakeChannel {
  static all: FakeChannel[] = [];
  onmessage: ((event: unknown) => void) | null = null;
  closed = false;
  constructor(readonly name: string) {
    FakeChannel.all.push(this);
  }
  postMessage(message: unknown): void {
    for (const other of FakeChannel.all) {
      if (other !== this && other.name === this.name && !other.closed) other.onmessage?.({ data: message });
    }
  }
  close(): void {
    this.closed = true;
  }
}

interface BootOptions {
  tools?: string[];
  expectRegistered?: number;
  broadcastChannel?: typeof FakeChannel;
  /** Boot with the tab hidden (document.hidden / visibilityState). */
  hidden?: boolean;
  /** A browser without WebMCP: no document.modelContext. */
  noModelContext?: boolean;
}

/**
 * Takes over only the tool-resync timer (the two delays webmcp-polling.ts hands out: TOOL_SYNC_LIVE_MS and
 * TOOL_SYNC_LATE_REGISTRATION_MS) so a test can see which timer exists and fire it on demand. Every other timer
 * (the 50 ms reconcile debounce, the confirmation poll's 1.5/5/15 s, registerTool's guard) stays real.
 */
function syncTimerHarness() {
  let nextId = 1_000_000;
  const entries = new Map<number, { fn: () => void; delay: number }>();
  const isSyncDelay = (ms: unknown) => ms === TOOL_SYNC_LIVE_MS || ms === TOOL_SYNC_LATE_REGISTRATION_MS;
  return {
    setTimeout: (fn: () => void, ms?: number) => {
      if (!isSyncDelay(ms)) return setTimeout(fn, ms);
      const id = nextId++;
      entries.set(id, { fn, delay: ms as number });
      return id;
    },
    clearTimeout: (id: unknown) => {
      if (typeof id === 'number' && entries.delete(id)) return;
      clearTimeout(id as ReturnType<typeof setTimeout>);
    },
    /** Delays of the sync timers currently waiting. */
    pending: () => [...entries.values()].map((e) => e.delay),
    /** Fire the (single) waiting sync timer and let the sync it starts finish. */
    fire: async () => {
      const [id, entry] = [...entries.entries()][0] ?? [];
      if (id === undefined || !entry) throw new Error('no sync timer is waiting');
      entries.delete(id);
      entry.fn();
      await new Promise((r) => setTimeout(r, 120));
    },
  };
}

async function bootBridge(options: BootOptions = {}) {
  const db = createTestDb();
  seedTestData(db);
  setInitialProfile('test', db);
  const { server } = await startDashboardServer(db, 0);
  servers.push(server);
  const base = `http://localhost:${server.port}`;
  const session = crypto.randomUUID();
  const seen: Array<{ url: string; method: string; headers: Record<string, string> }> = [];

  const post = (path: string, body: unknown) =>
    bfetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', [SESSION_HEADER]: session }, body: JSON.stringify(body) });
  const toolNames = options.tools ?? ['search_transactions', 'update_transaction'];
  const granted = await (await post('/api/mcp/grants', { tools: toolNames })).json() as any;
  expect(granted.grants).toHaveLength(toolNames.length);

  const script = await (await fetch(base + '/webmcp-bridge.js')).text();
  expect(script.length).toBeGreaterThan(1000);

  const registered = new Map<string, RegisteredTool>();
  /** When each registration change was observed, for the "within 100 ms" tab-switch check. */
  const changeLog: Array<{ at: number; name: string; change: 'registered' | 'unregistered' }> = [];
  const store = new Map<string, string>([[WILSON_MCP_SESSION_KEY, session]]);
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const tab = { hidden: options.hidden ?? false };
  const docListeners = new Map<string, Array<(e: unknown) => void>>();
  const modelContextListeners = new Map<string, Array<(e: unknown) => void>>();
  const sync = syncTimerHarness();
  let intervals = 0;
  const doc: any = {
    readyState: 'complete',
    get hidden() { return tab.hidden; },
    get visibilityState() { return tab.hidden ? 'hidden' : 'visible'; },
    body: stubElement(),
    createElement: () => stubElement(),
    addEventListener(type: string, fn: (e: unknown) => void) {
      docListeners.set(type, [...(docListeners.get(type) ?? []), fn]);
    },
    modelContext: options.noModelContext ? undefined : {
      addEventListener(type: string, fn: (e: unknown) => void) {
        modelContextListeners.set(type, [...(modelContextListeners.get(type) ?? []), fn]);
      },
      registerTool: async (tool: RegisteredTool, opts?: { signal?: AbortSignal }) => {
        if (registered.has(tool.name)) throw new Error(`InvalidStateError: ${tool.name} is already registered`);
        registered.set(tool.name, tool);
        changeLog.push({ at: performance.now(), name: tool.name, change: 'registered' });
        opts?.signal?.addEventListener('abort', () => {
          if (registered.get(tool.name) === tool) {
            registered.delete(tool.name);
            changeLog.push({ at: performance.now(), name: tool.name, change: 'unregistered' });
          }
        });
      },
    },
  };
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const win: Record<string, unknown> = {
    addEventListener(type: string, fn: (e: unknown) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    dispatchEvent() {},
  };
  const failTools = { status: 0 };
  const stubFetch = (url: string, init?: RequestInit) => {
    if (failTools.status && url === '/api/mcp/tools') return Promise.resolve(new Response('{"error":"nope"}', { status: failTools.status }));
    seen.push({ url, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string> });
    // The page sends its own Origin / Sec-Fetch-Site; bfetch adds the same pair for this stand-in.
    return bfetch(base + url, init);
  };
  // The bundle is our own build output (served above), run in an isolated context with only these globals.
  runInNewContext(script, {
    document: doc,
    window: win,
    sessionStorage: storage,
    localStorage: storage,
    fetch: stubFetch,
    setInterval: () => { intervals += 1; return 0; },
    setTimeout: sync.setTimeout,
    clearTimeout: sync.clearTimeout,
    CustomEvent: class {},
    performance,
    AbortController,
    crypto,
    console,
    ...(options.broadcastChannel ? { BroadcastChannel: options.broadcastChannel } : {}),
  });
  const expectRegistered = options.expectRegistered ?? 2;
  for (let i = 0; i < 100 && registered.size < expectRegistered; i++) await new Promise((r) => setTimeout(r, 20));
  const resync = async () => {
    for (const fn of listeners.get(WILSON_GRANTS_CHANGED_EVENT) ?? []) fn({ detail: { from: 'test' } });
    await new Promise((r) => setTimeout(r, 100));
  };
  /** Fire a window event (focus, ...) or a document event (visibilitychange) the bundle listens for. */
  const emit = (target: 'window' | 'document' | 'modelContext', type: string) => {
    const map = target === 'window' ? listeners : target === 'document' ? docListeners : modelContextListeners;
    for (const fn of map.get(type) ?? []) fn({});
  };
  const setHidden = (hidden: boolean) => { tab.hidden = hidden; };
  const toolsFetches = () => seen.filter((c) => c.url === '/api/mcp/tools').length;
  const stateFetches = () => seen.filter((c) => c.url === '/api/mcp/state').length;
  return { db, base, session, registered, seen, win, failTools, resync, changeLog, sync, emit, setHidden, toolsFetches, stateFetches, intervals: () => intervals };
}

describe('the served bridge bundle', () => {
  test('a sync that fails with 401 or 403 drops the live set, so forms lose their tool attributes and calls lose their grant', async () => {
    for (const status of [401, 403]) {
      const { registered, win, failTools, resync } = await bootBridge();
      const registry = (win as any).__wilsonPageTools;
      expect(registry).toBeDefined();
      const tool = registered.get('search_transactions')!;
      expect([...registry.liveTools()].length).toBeGreaterThan(0);

      failTools.status = status;
      await resync();

      expect([...registry.liveTools()]).toEqual([]);
      // A refusal is a RESULT (Chrome 154 hides the text of a thrown error from the agent).
      const out = (await tool.execute({ query: 'groceries' }, { signal: new AbortController().signal })) as { error: { code: string; message: string } };
      expect(out.error.code).toBe('grant_invalid');
      expect(out.error.message).toContain('revoked');
    }
  });

  test('a message from another tab on the agent channel makes the bridge resync (it refetches the live set)', async () => {
    FakeChannel.all = [];
    const { seen, registered } = await bootBridge({ broadcastChannel: FakeChannel });
    const bridgeChannel = FakeChannel.all.find((c) => c.name === WILSON_AGENT_CHANNEL && c.onmessage);
    expect(bridgeChannel).toBeDefined(); // the bridge opened the channel and listens on it
    const toolsFetches = () => seen.filter((c) => c.url === '/api/mcp/tools').length;
    const stateFetches = () => seen.filter((c) => c.url === '/api/mcp/state').length;
    const before = { tools: toolsFetches(), state: stateFetches() };

    // Another tab (a different channel object, same name) announces a kill-switch / policy / grant change.
    new FakeChannel(WILSON_AGENT_CHANNEL).postMessage({ type: 'state-changed' });
    for (let i = 0; i < 50 && toolsFetches() === before.tools; i++) await new Promise((r) => setTimeout(r, 20));

    expect(toolsFetches()).toBeGreaterThan(before.tools);
    expect(stateFetches()).toBeGreaterThan(before.state);
    expect([...registered.keys()].sort()).toEqual(['search_transactions', 'update_transaction']); // nothing lost by the resync

    // A message on some other channel is ignored.
    const quiet = toolsFetches();
    new FakeChannel('unrelated').postMessage({ type: 'state-changed' });
    await new Promise((r) => setTimeout(r, 150));
    expect(toolsFetches()).toBe(quiet);
  });

  test('registers exactly the granted tools, with the spec annotations and the session in a header', async () => {
    const { registered, seen, session } = await bootBridge();
    expect([...registered.keys()].sort()).toEqual(['search_transactions', 'update_transaction']);
    expect(registered.get('search_transactions')!.annotations).toEqual({ readOnlyHint: true, consequentialHint: false, untrustedContentHint: true });
    expect(registered.get('update_transaction')!.annotations).toEqual({ readOnlyHint: false, consequentialHint: true, untrustedContentHint: false });
    const toolsCall = seen.find((c) => c.url === '/api/mcp/tools');
    expect(toolsCall).toBeDefined();
    expect(toolsCall!.headers[SESSION_HEADER]).toBe(session);
    expect(seen.some((c) => c.url.includes(session))).toBe(false); // never in a URL
  });

  test('a read tool goes through /api/mcp/call and returns data', async () => {
    const { registered, seen } = await bootBridge();
    const out = (await registered.get('search_transactions')!.execute({ query: 'groceries' }, { signal: new AbortController().signal })) as any;
    expect(out.total).toBe(2);
    expect(seen.filter((c) => c.url === '/api/mcp/call')).toHaveLength(1);
    // The two retired wrapper routes are never called (spelled in pieces so this file stays out of the source grep).
    expect(seen.some((c) => c.url === ['/api/mcp/', 'read'].join('') || c.url === ['/api/mcp/', 'prepare'].join(''))).toBe(false);
  });

  test('a change waits for the approval card, then returns the committed outcome', async () => {
    const { db, base, registered } = await bootBridge();
    const txn = db.prepare('SELECT id FROM transactions LIMIT 1').get() as { id: number };
    const pending = registered.get('update_transaction')!.execute({ id: txn.id, notes: 'from the bundle' }, { signal: new AbortController().signal });

    let opId: string | undefined;
    for (let i = 0; i < 100 && !opId; i++) {
      const list = (await (await fetch(base + '/api/mcp/operations')).json()) as any;
      opId = list.operations[0]?.id;
      if (!opId) await new Promise((r) => setTimeout(r, 20));
    }
    expect(opId).toBeDefined();
    expect((db.prepare('SELECT notes FROM transactions WHERE id=@id').get({ id: txn.id }) as any).notes).toBeNull();
    await bfetch(`${base}/api/mcp/operations/${opId}/approve`, { method: 'POST' });

    const out = (await pending) as any;
    expect(out.outcome).toBe('committed');
    expect(out.operationId).toBe(opId);
    expect(out.result).toMatchObject({ id: txn.id });
    expect((db.prepare('SELECT notes FROM transactions WHERE id=@id').get({ id: txn.id }) as any).notes).toBe('from the bundle');
  });

  test('aborting execute withdraws the pending operation', async () => {
    const { db, base, registered } = await bootBridge();
    const txn = db.prepare('SELECT id FROM transactions LIMIT 1').get() as { id: number };
    const controller = new AbortController();
    const pending = registered.get('update_transaction')!.execute({ id: txn.id, notes: 'abandoned' }, { signal: controller.signal });
    pending.catch(() => {});

    let opId: string | undefined;
    for (let i = 0; i < 100 && !opId; i++) {
      const list = (await (await fetch(base + '/api/mcp/operations')).json()) as any;
      opId = list.operations[0]?.id;
      if (!opId) await new Promise((r) => setTimeout(r, 20));
    }
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    const row = db.prepare('SELECT status, outcome_json FROM mcp_operations WHERE id=@id').get({ id: opId }) as any;
    expect(row.status).toBe('rejected');
    expect(JSON.parse(row.outcome_json)).toEqual({ reason: 'cancelled_by_agent' });
    expect((db.prepare('SELECT notes FROM transactions WHERE id=@id').get({ id: txn.id }) as any).notes).toBeNull();
  });

  test('a validation failure comes back as an {error:{code,message}} RESULT with the actionable message (Chrome hides a thrown one)', async () => {
    const { registered } = await bootBridge();
    const out = (await registered.get('update_transaction')!.execute({ id: 1, amount: '12abc' }, { signal: new AbortController().signal })) as { error: { code: string; message: string } };
    expect(out.error.code).toBe('invalid_args');
    expect(out.error.message).toContain('amount must be a number');
  });
});

/** What React does on mount: a handler under an AbortController, in the page registry the bundle publishes on window. */
function mountHandler(registry: any, name: string, tab: string, handler: (args: any, ctx: any) => Promise<unknown>) {
  const controller = new AbortController();
  registry.registerHandler(name, tab, handler, controller.signal);
  return controller;
}

async function until(predicate: () => boolean, ms = 1000) {
  const start = performance.now();
  while (!predicate() && performance.now() - start < ms) await new Promise((r) => setTimeout(r, 5));
}

describe('page tools through the served bridge bundle', () => {
  const GRANT = ['open_tab', 'open_transaction', 'list_review_items', 'search_transactions'];

  test('every granted tool is registered on every tab, a tab tool included; a global page tool needs just its handler', async () => {
    const { registered, win } = await bootBridge({ tools: GRANT, expectRegistered: 3 });
    const registry = (win as any).__wilsonPageTools;
    // The server reads and the tab page tool are registered at once, whatever shows. open_tab waits for React's handler.
    expect([...registered.keys()].sort()).toEqual(['list_review_items', 'open_transaction', 'search_transactions']);

    registry.setActiveTab('overview');
    mountHandler(registry, 'open_tab', 'global', async () => ({ tab: 'x' }));
    await until(() => registered.has('open_tab'));
    expect([...registered.keys()].sort()).toEqual(['list_review_items', 'open_tab', 'open_transaction', 'search_transactions']);

    for (const tab of ['transactions', 'review', 'llm']) {
      registry.setActiveTab(tab);
      await registry.whenSettled();
      expect([...registered.keys()].sort()).toEqual(['list_review_items', 'open_tab', 'open_transaction', 'search_transactions']);
    }
  });

  // Chrome 156.0.8078.74 calls execute(args) with no options object: open_tab failed with
  // "Cannot read properties of undefined (reading 'signal')".
  test('a tool runs when Chrome passes no options to execute', async () => {
    const { registered, win } = await bootBridge({ tools: GRANT, expectRegistered: 3 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('overview');
    mountHandler(registry, 'open_tab', 'global', async (args) => ({ tab: args.tab }));
    await until(() => registered.has('open_tab'));
    expect(await (registered.get('open_tab')!.execute as any)({ tab: 'transactions' })).toEqual({ tab: 'transactions' });
    const search = (await (registered.get('search_transactions')!.execute as any)({ query: 'groceries' })) as any;
    expect(search?.error).toBeUndefined();
  });

  test('switching tabs registers and unregisters nothing (clients that cached the list stay right)', async () => {
    const { registered, win, changeLog } = await bootBridge({ tools: GRANT, expectRegistered: 3 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('transactions');
    const mount = mountHandler(registry, 'open_transaction', 'transactions', async () => ({}));
    await registry.whenSettled();
    const started = performance.now();
    mount.abort();
    registry.setActiveTab('review');
    await new Promise((r) => setTimeout(r, 120));
    await registry.whenSettled();
    expect(changeLog.filter((c) => c.at >= started)).toEqual([]);
    expect(registered.has('open_transaction')).toBe(true);
    expect(registered.has('list_review_items')).toBe(true);
  });

  test('executing a page tool authorizes on the server (audited as page), then runs the handler with the server row', async () => {
    const { db, registered, win } = await bootBridge({ tools: GRANT, expectRegistered: 1 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('transactions');
    const txn = db.prepare('SELECT id, description FROM transactions LIMIT 1').get() as { id: number; description: string };
    let seen: any;
    mountHandler(registry, 'open_transaction', 'transactions', async (args, ctx) => {
      seen = { args, pageData: ctx.pageData };
      return { ...ctx.pageData, highlighted: true };
    });
    await until(() => registered.has('open_transaction'));
    const tool = registered.get('open_transaction')!;
    expect(tool.annotations).toEqual({ readOnlyHint: false, consequentialHint: false, untrustedContentHint: true });

    const out = (await tool.execute({ id: txn.id }, { signal: new AbortController().signal })) as any;
    expect(out).toMatchObject({ id: txn.id, desc: txn.description, highlighted: true });
    expect(seen.args).toEqual({ id: txn.id });
    const row = db.prepare("SELECT transport, decision, classification FROM mcp_audit_log WHERE tool_name = 'open_transaction'").get() as any;
    expect(row).toEqual({ transport: 'page', decision: 'allowed', classification: 'page' });
  });

  test('a bad id is the server 404 text, and the handler never runs', async () => {
    const { registered, win } = await bootBridge({ tools: GRANT, expectRegistered: 1 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('transactions');
    let ran = false;
    mountHandler(registry, 'open_transaction', 'transactions', async () => { ran = true; return {}; });
    await until(() => registered.has('open_transaction'));
    const out = (await registered.get('open_transaction')!.execute({ id: 987654 }, { signal: new AbortController().signal })) as { error: { code: string; message: string } };
    expect(out.error.code).toBe('not_found'); // the REST status stays 404; the agent is handed the result
    expect(out.error.message).toContain('not found — use search_transactions');
    expect(ran).toBe(false);
  });

  test('a tab tool called from another tab opens its tab through React (as open_tab does), then answers from its handler there', async () => {
    const { db, registered, win } = await bootBridge({ tools: GRANT, expectRegistered: 3 });
    const registry = (win as any).__wilsonPageTools;
    const txn = db.prepare('SELECT id FROM transactions LIMIT 1').get() as { id: number };
    registry.setActiveTab('llm');
    const opened: string[] = [];
    // What WebMcpProvider wires: navigate moves the tab, React then mounts the tab's handlers.
    registry.navigateRefusal = () => undefined;
    registry.navigate = async (tab: string) => {
      opened.push(tab);
      registry.setActiveTab(tab);
      setTimeout(() => mountHandler(registry, 'open_transaction', 'transactions', async (_args, ctx) => ({ ...ctx.pageData, highlighted: true })), 10);
      return undefined;
    };
    const out = (await registered.get('open_transaction')!.execute({ id: txn.id }, { signal: new AbortController().signal })) as any;
    expect(opened).toEqual(['transactions']);
    expect(registry.activeTab()).toBe('transactions');
    expect(out).toMatchObject({ id: txn.id, highlighted: true });
    expect(out.stale).toBeUndefined();
  });

  test('from Settings a tab tool answers the existing refusal result, makes no server call and moves nothing', async () => {
    const { db, registered, win } = await bootBridge({ tools: GRANT, expectRegistered: 3 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('settings');
    let navigated = 0;
    registry.navigateRefusal = (tab: string) =>
      registry.activeTab() === 'settings' ? { error: { code: 'user_in_settings', message: 'The user is in Settings. Ask them to leave it first.' } } : tab === 'settings' ? { error: { code: 'settings_refused', message: 'no' } } : undefined;
    registry.navigate = async () => { navigated++; return undefined; };
    const before = count(db, 'mcp_audit_log', "tool_name = 'open_transaction'");
    const out = await registered.get('open_transaction')!.execute({ id: 1 }, { signal: new AbortController().signal });
    expect(out).toEqual({ error: { code: 'user_in_settings', message: 'The user is in Settings. Ask them to leave it first.' } });
    expect(navigated).toBe(0);
    expect(registry.activeTab()).toBe('settings');
    expect(count(db, 'mcp_audit_log', "tool_name = 'open_transaction'")).toBe(before);
  });

  test("a server-backed read of another tab (list_review_items) just runs: it never moves the user's screen", async () => {
    const { registered, win } = await bootBridge({ tools: GRANT, expectRegistered: 3 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('overview');
    let navigated = 0;
    registry.navigateRefusal = () => undefined;
    registry.navigate = async () => { navigated++; return undefined; };
    const out = (await registered.get('list_review_items')!.execute({}, { signal: new AbortController().signal })) as any;
    expect(out.error).toBeUndefined();
    expect(navigated).toBe(0);
    expect(registry.activeTab()).toBe('overview');
  });

  test('L3: a resync that changes nothing registers and unregisters nothing, and keeps the live info objects (no mid-call cancellation)', async () => {
    const { registered, win, resync, changeLog } = await bootBridge({ tools: GRANT, expectRegistered: 1 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('transactions');
    mountHandler(registry, 'open_transaction', 'transactions', async () => ({}));
    await until(() => registered.has('open_transaction'));
    const infoBefore = registry.toolInfo('search_transactions');
    expect(infoBefore).toBeDefined();
    expect(['allow', 'ask']).toContain(infoBefore.policy); // the policy rides on the live info
    let notified = 0;
    registry.subscribe(() => { notified += 1; });
    const changes = changeLog.length;
    for (let i = 0; i < 3; i++) await resync();
    expect(changeLog.length).toBe(changes);
    expect(registry.toolInfo('search_transactions')).toBe(infoBefore);
    expect(notified).toBe(0);
  });

  test("L3: a form's stand-in is not unregistered while its call is in flight (the call opened the form's tab); it is once the call settles, and only then may the form advertise", async () => {
    const { registered, win } = await bootBridge({ tools: ['fill_transaction_filters', 'search_transactions'], expectRegistered: 2 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('llm');
    await registry.whenSettled();
    expect(registered.has('fill_transaction_filters')).toBe(true); // the stand-in, off its tab
    expect(registry.isStandIn('fill_transaction_filters')).toBe(true); // the form must not advertise the name too
    let release: (v: unknown) => void = () => {};
    let ctxSeen: any;
    registry.navigateRefusal = () => undefined;
    registry.navigate = async (tab: string) => {
      registry.setActiveTab(tab);
      // The form mounts and registers its runner: an agent's declarative submit, through the stand-in's server call.
      mountHandler(registry, 'fill_transaction_filters', 'transactions', async (args, ctx) => {
        ctxSeen = ctx;
        const server = await ctx.callServer(args);
        await new Promise((resolve) => { release = resolve; });
        return server;
      });
      return undefined;
    };
    const tool = registered.get('fill_transaction_filters')!;
    const run = tool.execute({ search: 'grocer' }, { signal: new AbortController().signal });
    await until(() => ctxSeen !== undefined);
    await new Promise((r) => setTimeout(r, 150));
    await registry.whenSettled();
    expect(registered.get('fill_transaction_filters')).toBe(tool); // Chrome would cancel the running call if this were unregistered
    release(undefined);
    const out = (await run) as any;
    expect(out.error).toBeUndefined();
    expect(out.total).toBe(2); // the filtered rows the form answers on its own tab
    await until(() => !registered.has('fill_transaction_filters'));
    expect(registered.has('fill_transaction_filters')).toBe(false); // deferred, not forgotten: the form shows now
    expect(registry.isStandIn('fill_transaction_filters')).toBe(false); // so the form may carry its tool attributes
  });

  test('a write stand-in called from Overview opens Goals and creates the pending operation (the card); rejecting it answers rejected', async () => {
    const { db, base, registered, win } = await bootBridge({ tools: ['set_budget', 'search_transactions'], expectRegistered: 2 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('overview');
    const category = db.prepare('SELECT id FROM categories LIMIT 1').get() as { id: number };
    registry.navigateRefusal = () => undefined;
    registry.navigate = async (tab: string) => {
      registry.setActiveTab(tab);
      mountHandler(registry, 'set_budget', 'goals', async (args, ctx) => ctx.callServer(args));
      return undefined;
    };
    const pending = registered.get('set_budget')!.execute({ category_id: category.id, monthly_limit: 123 }, { signal: new AbortController().signal });
    let opId: string | undefined;
    for (let i = 0; i < 100 && !opId; i++) {
      const list = (await (await fetch(base + '/api/mcp/operations')).json()) as any;
      opId = list.operations.find((o: any) => o.tool_name === 'set_budget' || o.tool === 'set_budget')?.id ?? list.operations[0]?.id;
      if (!opId) await new Promise((r) => setTimeout(r, 20));
    }
    expect(opId).toBeDefined();
    expect(registry.activeTab()).toBe('goals');
    await bfetch(`${base}/api/mcp/operations/${opId}/reject`, { method: 'POST' });
    const out = (await pending) as any;
    expect(out.operationId).toBe(opId);
    expect(out.outcome).toBe('rejected');
  });

  test('the kill switch unregisters every tool, page tools included, on the next sync', async () => {
    const { db, registered, win, resync } = await bootBridge({ tools: GRANT, expectRegistered: 1 });
    const registry = (win as any).__wilsonPageTools;
    registry.setActiveTab('transactions');
    mountHandler(registry, 'open_transaction', 'transactions', async () => ({}));
    mountHandler(registry, 'open_tab', 'global', async () => ({}));
    await until(() => registered.size === 3);
    expect(registered.size).toBe(3);
    const { setKillSwitch } = await import('../mcp/engine.js');
    setKillSwitch(db, false);
    try {
      await resync();
      await until(() => registered.size === 0);
      expect(registered.size).toBe(0);
      expect([...registry.liveTools()]).toEqual([]);
    } finally {
      setKillSwitch(db, true);
    }
  });
});

/**
 * The kill switch unexposes every tool (an agent then gets webmcp_tool_not_found from the browser). A call that still
 * reaches the bridge after the flip, racing the unregistration or already waiting on a card, is refused by the server in
 * the kill switch's words and leaves a `denied_kill_switch` row.
 */
describe('kill switch: calls that outlive their tool', () => {
  const killRows = (db: any, tool: string) => count(db, 'mcp_audit_log', `decision = 'denied_kill_switch' AND tool_name = '${tool}'`);

  test('a call racing the unregistration is refused with the kill switch message and audited; the tool stays unexposed', async () => {
    const { db, registered, win, resync } = await bootBridge();
    const registry = (win as any).__wilsonPageTools;
    const tool = registered.get('search_transactions')!;
    const { setKillSwitch } = await import('../mcp/engine.js');
    setKillSwitch(db, false);
    try {
      await resync();
      await until(() => registered.size === 0);
      // Unexposed: nothing is registered and no form carries a tool.
      expect(registered.size).toBe(0);
      expect([...registry.liveTools()]).toEqual([]);
      // Chrome still runs the execute it had started: the server answers it, not the page.
      const out = (await tool.execute({ query: 'groceries' }, { signal: new AbortController().signal })) as { error: { code: string; message: string } };
      expect(out.error).toEqual({ code: 'kill_switch', message: KILL_SWITCH_MESSAGE });
      expect(killRows(db, 'search_transactions')).toBe(1);
      // A declarative form's submit that raced the flip goes the same way.
      await expect(registry.callServerTool('search_transactions', { query: 'x' }, { transport: 'declarative', agentCall: true })).rejects.toMatchObject({ code: 'kill_switch', message: KILL_SWITCH_MESSAGE });
    } finally {
      setKillSwitch(db, true);
    }
  });

  test('a call waiting on its card when the switch flips ends with the kill switch message, and the call is audited as refused', async () => {
    const { db, registered, resync } = await bootBridge();
    const tool = registered.get('update_transaction')!;
    const id = (db.prepare('SELECT id FROM transactions ORDER BY id LIMIT 1').get() as { id: number }).id;
    const run = tool.execute({ id, notes: 'in flight' }, { signal: new AbortController().signal }) as Promise<{ error?: { code: string; message: string } }>;
    await until(() => count(db, 'mcp_operations', "status = 'pending'") === 1, 2000);
    const op = db.prepare("SELECT id FROM mcp_operations WHERE status = 'pending'").get() as { id: string };
    const { setKillSwitch } = await import('../mcp/engine.js');
    setKillSwitch(db, false);
    try {
      await resync();
      const out = await run;
      expect(out.error).toEqual({ code: 'kill_switch', message: KILL_SWITCH_MESSAGE });
      expect(count(db, 'mcp_audit_log', `decision = 'denied_kill_switch' AND operation_id = '${op.id}'`)).toBe(1);
      expect((db.prepare('SELECT notes FROM transactions WHERE id = @id').get({ id }) as { notes: string | null }).notes).toBeNull();
      expect(registered.size).toBe(0);
    } finally {
      setKillSwitch(db, true);
    }
  });

  test('after the switch is back on, a call under the dead grant is the page\'s "revoked" line (the server still decides)', async () => {
    const { db, registered, resync } = await bootBridge();
    const tool = registered.get('search_transactions')!;
    const { setKillSwitch } = await import('../mcp/engine.js');
    setKillSwitch(db, false);
    await resync();
    await until(() => registered.size === 0);
    setKillSwitch(db, true);
    await resync();
    const out = (await tool.execute({ query: 'groceries' }, { signal: new AbortController().signal })) as { error: { code: string; message: string } };
    expect(out.error.code).toBe('grant_invalid');
    expect(out.error.message).toContain('revoked');
    expect(count(db, 'mcp_audit_log', "decision = 'denied_grant' AND tool_name = 'search_transactions'")).toBe(1);
  });
});

/**
 * The ONE periodic driver is the release's tool-resync scheduler (nextToolSyncDelay): no fixed interval. Kill switch and
 * policy are enforced by the server on every call, so a slow background cadence cannot widen what an agent may do; the
 * events below keep a visible tab current at once.
 */
describe('the bridge sync scheduler', () => {
  test('there is no fixed setInterval', async () => {
    const { intervals } = await bootBridge();
    expect(intervals()).toBe(0);
  });

  test('registered tools are re-checked on the slow 60 s cadence, and only that timer exists', async () => {
    const { sync } = await bootBridge();
    expect(sync.pending()).toEqual([TOOL_SYNC_LIVE_MS]);
  });

  test('a hidden tab runs no timer; becoming visible syncs at once and starts the cadence; hiding stops it again', async () => {
    const { sync, emit, setHidden, toolsFetches, stateFetches } = await bootBridge({ hidden: true });
    expect(sync.pending()).toEqual([]);

    const before = { tools: toolsFetches(), state: stateFetches() };
    setHidden(false);
    emit('document', 'visibilitychange');
    for (let i = 0; i < 50 && toolsFetches() === before.tools; i++) await new Promise((r) => setTimeout(r, 20));
    expect(toolsFetches()).toBeGreaterThan(before.tools);
    expect(stateFetches()).toBeGreaterThan(before.state);
    await new Promise((r) => setTimeout(r, 100));
    expect(sync.pending()).toEqual([TOOL_SYNC_LIVE_MS]);

    setHidden(true);
    emit('document', 'visibilitychange');
    expect(sync.pending()).toEqual([]);
  });

  test('a timer firing while the tab is hidden does not keep the chain alive', async () => {
    const { sync, setHidden } = await bootBridge();
    expect(sync.pending()).toEqual([TOOL_SYNC_LIVE_MS]);
    setHidden(true);
    await sync.fire();
    expect(sync.pending()).toEqual([]);
  });

  test('a browser without WebMCP retries 2 s apart, at most 5 times, then stops', async () => {
    const { sync, registered } = await bootBridge({ noModelContext: true, expectRegistered: 0 });
    expect(registered.size).toBe(0);
    await until(() => sync.pending().length > 0, 2000); // the load-time sync finishes, then the first retry is scheduled
    let fired = 0;
    while (sync.pending().length > 0 && fired < 20) {
      expect(sync.pending()).toEqual([TOOL_SYNC_LATE_REGISTRATION_MS]);
      await sync.fire();
      fired += 1;
    }
    expect(fired).toBe(TOOL_SYNC_LATE_ATTEMPTS);
    expect(sync.pending()).toEqual([]);
  });

  test('window focus syncs at once', async () => {
    const { emit, toolsFetches, stateFetches } = await bootBridge();
    const before = { tools: toolsFetches(), state: stateFetches() };
    emit('window', 'focus');
    for (let i = 0; i < 50 && toolsFetches() === before.tools; i++) await new Promise((r) => setTimeout(r, 20));
    expect(toolsFetches()).toBeGreaterThan(before.tools);
    expect(stateFetches()).toBeGreaterThan(before.state);
  });

  test('a modelContext toolchange refreshes the shared state at once', async () => {
    const { emit, stateFetches } = await bootBridge();
    const before = stateFetches();
    emit('modelContext', 'toolchange');
    for (let i = 0; i < 50 && stateFetches() === before; i++) await new Promise((r) => setTimeout(r, 20));
    expect(stateFetches()).toBeGreaterThan(before);
  });

  test('a kill switch flipped in another tab removes the tools through the channel, not the 60 s cadence', async () => {
    FakeChannel.all = [];
    const { db, registered, sync } = await bootBridge({ broadcastChannel: FakeChannel });
    expect(registered.size).toBe(2);
    expect(sync.pending()).toEqual([TOOL_SYNC_LIVE_MS]); // the slow timer is still waiting: it is never fired below
    const { setKillSwitch } = await import('../mcp/engine.js');
    setKillSwitch(db, false);
    try {
      new FakeChannel(WILSON_AGENT_CHANNEL).postMessage({ type: 'state-changed' });
      await until(() => registered.size === 0, 2000);
      expect(registered.size).toBe(0);
    } finally {
      setKillSwitch(db, true);
    }
  });

  test('after the tools are gone the chain stops (WebMCP available, nothing registered: event-driven only)', async () => {
    FakeChannel.all = [];
    const { db, registered, sync } = await bootBridge({ broadcastChannel: FakeChannel });
    const { setKillSwitch } = await import('../mcp/engine.js');
    setKillSwitch(db, false);
    try {
      new FakeChannel(WILSON_AGENT_CHANNEL).postMessage({ type: 'state-changed' });
      await until(() => registered.size === 0, 2000);
      await new Promise((r) => setTimeout(r, 100));
      expect(sync.pending()).toEqual([]);
    } finally {
      setKillSwitch(db, true);
    }
  });
});

/**
 * Live finding (Chrome 154, hidden tab): after the kill switch or revoke-session, get_page_context, open_tab and
 * search_transactions stayed in getTools() although the server listed nothing. The tab had granted them twice, and
 * /api/mcp/tools lists a tool once per live grant: the bridge registered both rows, the second registerTool was refused,
 * and the first registration was left with no AbortController, so nothing could ever unregister it. Unregistration never
 * waits for visibility: every event-driven sync runs the full tool sync, hidden or not.
 */
describe('a shrinking live set unregisters at once, hidden or visible (tools granted twice)', () => {
  const GRANT = ['open_tab', 'get_page_context', 'search_transactions'];

  async function bootGrantedTwice(hidden: boolean, extra: Partial<BootOptions> = {}) {
    // Boot with nothing granted, then grant the tools twice (two live rows per tool) while the tab is in its final state.
    const boot = await bootBridge({ tools: GRANT, expectRegistered: 0, hidden, ...extra });
    const post = (path: string, body: unknown) =>
      bfetch(boot.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', [SESSION_HEADER]: boot.session }, body: JSON.stringify(body) });
    await post('/api/mcp/grants', { tools: GRANT });
    const registry = (boot.win as any).__wilsonPageTools;
    registry.setActiveTab('forecast');
    mountHandler(registry, 'open_tab', 'global', async () => ({}));
    mountHandler(registry, 'get_page_context', 'global', async () => ({}));
    await boot.resync();
    await until(() => boot.registered.size === 3);
    expect([...boot.registered.keys()].sort()).toEqual([...GRANT].sort());
    const live = (await (await bfetch(boot.base + '/api/mcp/tools', { headers: { [SESSION_HEADER]: boot.session } })).json()) as { tools: { name: string }[] };
    expect(live.tools.length).toBe(3); // one entry per tool, however often it was granted (grants are profile-wide)
    return { ...boot, post, registry };
  }

  const shrinkers: Array<[string, (b: Awaited<ReturnType<typeof bootGrantedTwice>>) => Promise<() => void>]> = [
    ['the kill switch', async (b) => {
      const { setKillSwitch } = await import('../mcp/engine.js');
      setKillSwitch(b.db, false);
      return () => setKillSwitch(b.db, true);
    }],
    ['revoke-session', async (b) => {
      expect((await b.post('/api/mcp/grants/revoke-session', {})).status).toBe(200);
      return () => {};
    }],
    ['policy Off', async (b) => {
      for (const tool of GRANT) {
        const res = await bfetch(`${b.base}/api/mcp/policies/${tool}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', [SESSION_HEADER]: b.session }, body: JSON.stringify({ policy: 'off' }) });
        expect(res.status).toBe(200);
      }
      return () => {};
    }],
    ['a 401 sync', async (b) => { b.failTools.status = 401; return () => {}; }],
    ['a 403 sync', async (b) => { b.failTools.status = 403; return () => {}; }],
  ];

  for (const hidden of [true, false]) {
    for (const [label, shrink] of shrinkers) {
      test(`${hidden ? 'hidden' : 'visible'} tab: ${label} aborts every imperative registration on the next event-driven sync`, async () => {
        const b = await bootGrantedTwice(hidden);
        const restore = await shrink(b);
        try {
          await b.resync(); // wilson:agent-grants-changed
          await until(() => b.registered.size === 0, 1500);
          expect([...b.registered.keys()]).toEqual([]);
          expect([...b.registry.liveTools()]).toEqual([]);
        } finally {
          restore();
        }
      });
    }
  }

  test('hidden tab: the kill switch flipped in another tab removes every registration through the channel', async () => {
    FakeChannel.all = [];
    const b = await bootGrantedTwice(true, { broadcastChannel: FakeChannel });
    const { setKillSwitch } = await import('../mcp/engine.js');
    setKillSwitch(b.db, false);
    try {
      new FakeChannel(WILSON_AGENT_CHANNEL).postMessage({ type: 'state-changed' });
      await until(() => b.registered.size === 0, 1500);
      expect([...b.registered.keys()]).toEqual([]);
    } finally {
      setKillSwitch(b.db, true);
    }
  });

  test('the next scheduled sync (the 60 s timer) also removes them', async () => {
    const b = await bootGrantedTwice(false);
    expect(b.sync.pending()).toEqual([TOOL_SYNC_LIVE_MS]);
    expect((await b.post('/api/mcp/grants/revoke-session', {})).status).toBe(200);
    await b.sync.fire();
    await until(() => b.registered.size === 0, 1500);
    expect([...b.registered.keys()]).toEqual([]);
  });

  test('hidden tab: a call in flight does not keep a tool the server stopped listing', async () => {
    const b = await bootGrantedTwice(true);
    let release: (v: unknown) => void = () => {};
    mountHandler(b.registry, 'get_page_context', 'global', () => new Promise((resolve) => { release = resolve; }));
    await new Promise((r) => setTimeout(r, 80)); // the remount's reconcile (same name, nothing to register)
    const run = b.registered.get('get_page_context')!.execute({}, { signal: new AbortController().signal });
    await new Promise((r) => setTimeout(r, 150)); // authorized by the server; the handler is running
    expect((await b.post('/api/mcp/grants/revoke-session', {})).status).toBe(200);
    await b.resync();
    await until(() => b.registered.size === 0, 1500);
    expect([...b.registered.keys()]).toEqual([]); // not deferred: only a still-live tool waits for its call
    release({ ok: true });
    await run;
  });
});

describe('event-driven syncs run the full tool sync while the tab is hidden', () => {
  test('a grants-changed event, a state-changed event and a channel message each refetch /api/mcp/tools in a hidden tab', async () => {
    FakeChannel.all = [];
    const b = await bootBridge({ hidden: true, broadcastChannel: FakeChannel });
    const triggers: Array<[string, () => void]> = [
      ['grants-changed', () => { void b.resync(); }],
      ['state-changed', () => b.emit('window', WILSON_AGENT_STATE_CHANGED_EVENT)],
      ['channel', () => new FakeChannel(WILSON_AGENT_CHANNEL).postMessage({ type: 'state-changed' })],
    ];
    for (const [label, fire] of triggers) {
      const before = b.toolsFetches();
      fire();
      await until(() => b.toolsFetches() > before, 1000);
      expect({ label, refetched: b.toolsFetches() > before }).toEqual({ label, refetched: true });
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(b.sync.pending()).toEqual([]); // and still no timer while hidden
  });

  test('a grant made by the raw API in a hidden tab is registered by the next event, not by a timer', async () => {
    const b = await bootBridge({ hidden: true, tools: ['update_transaction'], expectRegistered: 1 });
    expect(b.sync.pending()).toEqual([]);
    await bfetch(b.base + '/api/mcp/grants', { method: 'POST', headers: { 'Content-Type': 'application/json', [SESSION_HEADER]: b.session }, body: JSON.stringify({ tools: ['search_transactions'] }) });
    await new Promise((r) => setTimeout(r, 100));
    expect([...b.registered.keys()]).toEqual(['update_transaction']); // paused by design while hidden
    await b.resync();
    await until(() => b.registered.size === 2);
    expect([...b.registered.keys()].sort()).toEqual(['search_transactions', 'update_transaction']);
  });
});
