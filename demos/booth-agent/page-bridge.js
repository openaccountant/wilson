// The only way the booth agent touches Wilson: two functions injected into the Wilson tab with
// chrome.scripting.executeScript. One lists document.modelContext.getTools(), the other calls executeTool().
// There is nothing here that clicks, types, navigates, reads the DOM or takes a screenshot.

export const WORLD = 'MAIN'; // ISOLATED works the same on Chrome 156; keep it one constant.
export const TOOL_TIMEOUT_MS = 6 * 60 * 1000; // a write waits for a person on the card (an unanswered card expired as rejected after ~3.5 min on Oct 30)

const LOCAL_TAB_URLS = ['http://localhost/*', 'http://127.0.0.1/*'];

/** The Wilson tab: the active tab in this window if it is on localhost, else the most recently used localhost tab. */
export async function findWilsonTab({ excludePorts = ['11434', '11435'] } = {}) {
  const ok = (t) => {
    try {
      const u = new URL(t.url ?? '');
      return !excludePorts.includes(u.port);
    } catch {
      return false;
    }
  };
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true, url: LOCAL_TAB_URLS });
  if (active && ok(active)) return active;
  const tabs = (await chrome.tabs.query({ url: LOCAL_TAB_URLS })).filter(ok);
  tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  return tabs[0] ?? null;
}

// Runs in the page. Must be self-contained (it is serialised). Entries carry a non-serialisable `window`,
// so hand back plain objects only.
async function pageGetTools() {
  const mc = document.modelContext;
  if (!mc || typeof mc.getTools !== 'function') return { unavailable: 'document.modelContext is missing (is WebMCP enabled?)' };
  const tools = await mc.getTools();
  return {
    tools: tools
      .filter((t) => !t.window || t.window === window)
      .map((t) => {
        let annotations = null;
        try {
          annotations = t.annotations ? JSON.parse(JSON.stringify(t.annotations)) : null;
        } catch {}
        let inputSchema = t.inputSchema;
        if (typeof inputSchema === 'string') {
          try {
            inputSchema = JSON.parse(inputSchema);
          } catch {
            inputSchema = {};
          }
        } else {
          try {
            inputSchema = JSON.parse(JSON.stringify(inputSchema ?? {}));
          } catch {
            inputSchema = {};
          }
        }
        return { name: t.name, description: t.description ?? '', inputSchema, annotations };
      }),
  };
}

// Runs in the page. executeTool needs the entry itself, so find it again by name.
async function pageExecuteTool(name, args) {
  try {
    const mc = document.modelContext;
    if (!mc) return { __notFound: true };
    const tools = await mc.getTools();
    const entry = tools.find((t) => t.name === name && (!t.window || t.window === window));
    if (!entry) return { __notFound: true };
    const input = typeof entry.inputSchema === 'string' ? JSON.stringify(args ?? {}) : (args ?? {});
    const res = await mc.executeTool(entry, input);
    if (typeof res === 'string' || res === undefined || res === null) return { value: res ?? null };
    return { value: JSON.parse(JSON.stringify(res)) };
  } catch (err) {
    return { __threw: err && err.message ? String(err.message) : String(err) };
  }
}

async function inject(tabId, func, args) {
  const [first] = await chrome.scripting.executeScript({ target: { tabId }, world: WORLD, func, args });
  return first?.result;
}

function raceAbort(promise, signal, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms);
    const onAbort = () => {
      clearTimeout(timer);
      const e = new Error('Stopped');
      e.name = 'AbortError';
      reject(e);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

/** The `page` object agent-core expects, bound to one tab. */
export function makePage(tabId) {
  return {
    tabId,
    async getTools() {
      const r = await inject(tabId, pageGetTools, []);
      if (!r || r.unavailable) {
        const e = new Error(r?.unavailable ?? 'Could not read tools from the tab');
        e.code = 'unavailable';
        throw e;
      }
      return r.tools;
    },
    // Stop rejects here, but a card already on screen in Wilson stays until someone decides it or it expires.
    async executeTool(name, args, { signal } = {}) {
      const r = await raceAbort(inject(tabId, pageExecuteTool, [name, args ?? {}]), signal, TOOL_TIMEOUT_MS, name);
      if (r?.__notFound) return { __notFound: true };
      if (r?.__threw) throw new Error(r.__threw);
      return r?.value ?? null;
    },
  };
}
