// The booth panel: picks the Wilson tab, shows its granted tools live, runs a prompt through agent-core (model or
// scripted) and draws each step as a timeline. It never revokes grants and never opens Wilson's Settings: the staffer
// does "Revoke all in this browser" in Wilson by hand.
import { runModel, runScripted, checkAgainstCase, exportRow, isCloudModel, mayNeedApproval, MAX_STEPS } from './agent-core.js';
import { PROVIDERS, makeChat, originPattern } from './providers.js';
import { findWilsonTab, makePage } from './page-bridge.js';

const IDLE_REFRESH_MS = 2000;
const CHIP_FLASH_MS = 2500;
const GONE_CHIP_MS = 3500;

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

const fmtMs = (ms) => (ms >= 10_000 ? `${(ms / 1000).toFixed(0)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

// --- state -----------------------------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
  provider: 'ollama',
  think: false,
  maxSteps: MAX_STEPS,
  perProvider: Object.fromEntries(Object.entries(PROVIDERS).map(([k, p]) => [k, { baseUrl: p.baseUrl, model: p.model }])),
};

const state = {
  settings: structuredClone(DEFAULT_SETTINGS),
  mode: 'model',
  cases: [],
  runs: [],
  busy: false,
  controller: null,
  tab: null,
  prevTools: null, // Map name -> tool, from the last refresh
  goneUntil: new Map(), // name -> timestamp
  flashUntil: new Map(), // name -> timestamp
  lastTools: [],
};

const storage = {
  async get(keys) {
    try {
      return await chrome.storage.local.get(keys);
    } catch {
      return {};
    }
  },
  async set(obj) {
    try {
      await chrome.storage.local.set(obj);
    } catch {}
  },
};

const keyName = (provider) => `apiKey.${provider}`;

function providerSettings() {
  const s = state.settings;
  const p = s.perProvider[s.provider] ?? { baseUrl: PROVIDERS[s.provider].baseUrl, model: PROVIDERS[s.provider].model };
  return { provider: s.provider, baseUrl: p.baseUrl || PROVIDERS[s.provider].baseUrl, model: p.model, think: s.think, maxSteps: s.maxSteps };
}

async function saveSettings() {
  await storage.set({ boothSettings: state.settings, boothMode: state.mode });
}

// --- target tab + chips ------------------------------------------------------------------------------------

function renderTarget(tab, errorText) {
  const t = $('target');
  t.replaceChildren();
  t.classList.toggle('none', !tab);
  if (!tab) {
    t.textContent = 'No Wilson tab found on localhost. Open the sandbox in this window.';
    return;
  }
  t.append('Target tab: ', el('b', null, tab.title || 'Wilson'), ` — ${tab.url}`);
  if (errorText) t.append(el('div', 'warn small', errorText));
}

function renderChips(tools) {
  const now = Date.now();
  const names = new Set(tools.map((t) => t.name));
  if (state.prevTools) {
    for (const t of tools) if (!state.prevTools.has(t.name)) state.flashUntil.set(t.name, now + CHIP_FLASH_MS);
    for (const name of state.prevTools.keys()) if (!names.has(name)) state.goneUntil.set(name, now + GONE_CHIP_MS);
  }
  for (const name of names) state.goneUntil.delete(name);
  state.prevTools = new Map(tools.map((t) => [t.name, t]));
  state.lastTools = tools;

  const box = $('chips');
  box.replaceChildren();
  for (const t of tools) {
    const c = el('span', 'chip', t.name);
    if (mayNeedApproval(t)) {
      c.classList.add('write');
      c.title = 'May need approval in Wilson';
    }
    if ((state.flashUntil.get(t.name) ?? 0) > now) c.classList.add('appeared');
    box.append(c);
  }
  for (const [name, until] of state.goneUntil) {
    if (until > now) box.append(el('span', 'chip gone', name));
    else state.goneUntil.delete(name);
  }
  if (!tools.length && !box.childElementCount) box.append(el('span', 'chip none', 'Nothing yet: grant tools in Wilson (step 1)'));
  renderSteps();
  $('chipsNote').textContent = tools.length ? `(${tools.length})` : '';
}

/** Tool list diff for the timeline while a run is going. */
function toolDiff(tools) {
  if (!state.prevTools) return { added: [], removed: [] };
  const names = new Set(tools.map((t) => t.name));
  return {
    added: tools.filter((t) => !state.prevTools.has(t.name)).map((t) => t.name),
    removed: [...state.prevTools.keys()].filter((n) => !names.has(n)),
  };
}

async function refreshIdle() {
  if (state.busy) return;
  let tab = null;
  try {
    tab = await findWilsonTab();
  } catch {}
  if (state.busy) return;
  if (!tab) {
    state.tab = null;
    renderTarget(null);
    state.prevTools = null;
    renderChips([]);
    return;
  }
  if (state.tab?.id !== tab.id) state.prevTools = null;
  state.tab = tab;
  try {
    const tools = await makePage(tab.id).getTools();
    if (state.busy) return;
    renderTarget(tab);
    renderChips(tools);
  } catch (err) {
    if (state.busy) return;
    renderTarget(tab, `Can't read tools: ${err instanceof Error ? err.message : String(err)}`);
    state.prevTools = null;
    renderChips([]);
  }
}

// --- timeline ----------------------------------------------------------------------------------------------

const tl = {
  thinkingRow: null,
  thinkingStart: 0,
  waitingRows: new Map(), // step:name -> row
  ticker: null,
};

function addRow(cls, text) {
  $('empty').hidden = true;
  const row = el('div', `ev ${cls}`, text);
  $('timeline').append(row);
  row.scrollIntoView({ block: 'end' });
  return row;
}

function addMs(row, ms) {
  let m = row.querySelector('.ms');
  if (!m) {
    m = el('span', 'ms');
    row.prepend(m);
  }
  m.textContent = fmtMs(ms);
}

function clearTimeline() {
  for (const n of [...$('timeline').querySelectorAll('.ev, .verdict')]) n.remove();
  $('empty').hidden = false;
  $('scriptedBanner').hidden = true;
  $('status').textContent = '';
}

function onEvent(ev, ctx) {
  switch (ev.type) {
    case 'request': {
      const row = addRow('request');
      const tag = ev.mode === 'scripted' ? `SCRIPTED (no model)${ctx.testCase ? ` · case ${ctx.testCase.button ?? ''} ${ctx.testCase.id}` : ''}` : `Visitor asked · ${ctx.providerLabel}`;
      row.append(el('span', 'tag', tag), ev.prompt || '(no prompt)');
      break;
    }
    case 'tools': {
      if (ctx.page.tabId === state.tab?.id) {
        const { added, removed } = toolDiff(ev.tools);
        if (!ev.polling || added.length || removed.length) {
          if (added.length) addRow('note', `New in this tab: ${added.join(', ')}`);
          if (removed.length) addRow('note', `No longer in this tab: ${removed.join(', ')}`);
        }
        renderChips(ev.tools);
      }
      break;
    }
    case 'thinking': {
      tl.thinkingRow = addRow('thinking', `Model is working… (step ${ev.step})`);
      tl.thinkingStart = Date.now();
      break;
    }
    case 'model': {
      if (tl.thinkingRow) {
        tl.thinkingRow.textContent = ev.toolCalls.length
          ? `Model step ${ev.step}: ${ev.toolCalls.length} tool call${ev.toolCalls.length === 1 ? '' : 's'}`
          : `Model step ${ev.step}: answering`;
        addMs(tl.thinkingRow, ev.ms);
        if (ev.toolCalls.length && ev.text?.trim()) tl.thinkingRow.append(el('div', 'sub', ev.text.trim()));
        tl.thinkingRow = null;
      }
      break;
    }
    case 'call': {
      const row = addRow('call');
      row.append(el('span', 'name', `→ ${ev.name}`), el('div', 'code', JSON.stringify(ev.args)));
      if (ev.expect) row.append(el('div', 'sub', `Expect: ${ev.expect}`));
      break;
    }
    case 'waiting': {
      const row = addRow('waiting', '⏸ Waiting for you: look at the card in Wilson, then hold Approve or click Reject');
      tl.waitingRows.set(`${ev.step}:${ev.name}`, row);
      renderSteps();
      break;
    }
    case 'result': {
      const w = tl.waitingRows.get(`${ev.step}:${ev.name}`);
      if (w) {
        w.classList.add('done');
        tl.waitingRows.delete(`${ev.step}:${ev.name}`);
        renderSteps();
      }
      const r = ev.result;
      const outcome = r && typeof r === 'object' && typeof r.outcome === 'string' ? r.outcome : null;
      let row;
      if (outcome === 'committed') row = addRow('committed', `✓ Committed in Wilson: ${ev.name}`);
      else if (outcome) row = addRow('rejected', `✗ ${outcome[0].toUpperCase()}${outcome.slice(1)} in Wilson: nothing changed`);
      else if (r && typeof r === 'object' && r.error) row = addRow('refused', `✗ ${ev.summary}`);
      else row = addRow('result', `← ${ev.summary}`);
      addMs(row, ev.ms);
      break;
    }
    case 'not-granted': {
      addRow('not-granted', `✗ Tool ${ev.name} not granted in this tab`);
      break;
    }
    case 'answer': {
      const row = addRow('answer');
      row.append(el('span', 'tag', `Model answer · ${ctx.providerLabel}`), ev.text || '(empty answer)');
      break;
    }
    case 'cap':
      addRow('error', ev.text);
      break;
    case 'stopped':
      addRow('note', 'Stopped. A card already showing in Wilson stays until someone decides it or it expires.');
      break;
    case 'error':
      addRow('error', ev.text);
      break;
    case 'done':
      break;
  }
}

function renderVerdict(check, run) {
  const v = el('div', `verdict ${check.verdict}`, check.verdict === 'pass' ? `PASS (${run.mode})` : `DIFFERS (${run.mode})`);
  if (check.reasons.length) v.append(el('div', 'sub', check.reasons.join(' · ')));
  if (check.extras.length) v.append(el('div', 'sub', `Extra calls: ${check.extras.join(', ')}`));
  v.append(el('div', 'sub', `Outcome ${run.outcome} · ${fmtMs(run.latencyMs)} total`));
  $('timeline').append(v);
  v.scrollIntoView({ block: 'end' });
}

// --- running -----------------------------------------------------------------------------------------------

/** The three-step guide at the top: done, current (lit) or upcoming. */
function renderSteps() {
  const granted = state.lastTools.length > 0;
  const waiting = tl.waitingRows.size > 0;
  const current = !granted ? 1 : waiting ? 3 : 2;
  for (const n of [1, 2, 3]) {
    const li = $(`step${n}`);
    li.classList.toggle('done', n < current || (n === 1 && granted));
    li.classList.toggle('current', n === current);
    li.classList.toggle('busy', n === 2 && state.busy && !waiting);
  }
}

function setBusy(busy) {
  state.busy = busy;
  queueMicrotask(renderSteps);
  $('stopBtn').disabled = !busy;
  $('runBtn').disabled = busy;
  $('clearBtn').disabled = busy;
  for (const b of document.querySelectorAll('.case-btn, .mode-btn')) b.disabled = busy;
  if (busy) {
    const t0 = Date.now();
    tl.ticker = setInterval(() => {
      $('status').textContent = `Running… ${fmtMs(Date.now() - t0)}`;
      if (tl.thinkingRow) addMs(tl.thinkingRow, Date.now() - tl.thinkingStart);
    }, 500);
  } else {
    clearInterval(tl.ticker);
    tl.ticker = null;
  }
}

async function start({ prompt, testCase = null }) {
  if (state.busy) return;
  const mode = state.mode;
  const ps = providerSettings();
  const meta = PROVIDERS[ps.provider];

  // Ask for the cloud host first, while the click still counts as a user gesture.
  if (mode === 'model' && meta.cloud) {
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: [originPattern(ps.baseUrl)] });
    } catch {}
    if (!granted) {
      addRow('error', `No permission to reach ${ps.baseUrl}. Allow it, or switch the provider back to Ollama.`);
      return;
    }
  }

  if (mode === 'scripted' && !testCase) {
    addRow('error', 'Scripted mode replays the numbered test cases only. Press 1–5, or switch to Model for free text.');
    return;
  }

  const tab = await findWilsonTab().catch(() => null);
  if (!tab) {
    renderTarget(null);
    addRow('error', 'No Wilson tab on localhost to work on.');
    return;
  }
  state.tab = tab;
  renderTarget(tab);

  let chat = null;
  const providerLabel = `${meta.label} · ${ps.model || '(no model set)'}`;
  if (mode === 'model') {
    try {
      const apiKey = meta.cloud ? (await storage.get(keyName(ps.provider)))[keyName(ps.provider)] : undefined;
      chat = makeChat({ ...ps, apiKey });
    } catch (err) {
      addRow('error', err instanceof Error ? err.message : String(err));
      return;
    }
  }

  const controller = new AbortController();
  state.controller = controller;
  const page = makePage(tab.id);
  const ctx = { page, testCase, providerLabel };
  if (mode === 'scripted') $('scriptedBanner').hidden = false;
  else $('scriptedBanner').hidden = true;

  setBusy(true);
  let run;
  try {
    const common = { page, onEvent: (ev) => onEvent(ev, ctx), signal: controller.signal };
    run =
      mode === 'scripted'
        ? await runScripted({ testCase, ...common })
        : await runModel({ prompt: testCase ? testCase.prompt : prompt, chat, model: ps.model, maxSteps: Number(ps.maxSteps) || MAX_STEPS, ...common });
  } finally {
    setBusy(false);
    state.controller = null;
  }

  if (mode === 'scripted') {
    const row = addRow('note', 'Scripted run: no model answer.');
    if (testCase?.expectedAnswer) row.append(el('div', 'sub', `The case expects: ${testCase.expectedAnswer}`));
  }

  let verdict = null;
  if (testCase) {
    const check = checkAgainstCase(testCase, run.tools, run.outcome, { mode: run.mode, calls: run.calls });
    renderVerdict(check, run);
    verdict = check.verdict === 'pass' ? 'pass' : `differs: ${[...check.reasons, ...(check.extras.length ? [`extra ${check.extras.join(', ')}`] : [])].join('; ')}`;
  } else {
    addRow('note', `Outcome ${run.outcome} · ${fmtMs(run.latencyMs)} total`);
  }
  $('status').textContent = `Done in ${fmtMs(run.latencyMs)}`;

  state.runs.push(exportRow(run, { caseId: testCase?.id ?? null, provider: ps.provider, model: ps.model, verdict }));
  await storage.set({ boothRuns: state.runs });
  updateCopyLabel();
}

// --- test cases --------------------------------------------------------------------------------------------

async function loadCases() {
  const box = $('caseButtons');
  try {
    const res = await fetch(chrome.runtime.getURL('test-cases.json'));
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    state.cases = [...(data.cases ?? []), ...(data.extras ?? [])];
  } catch {
    state.cases = [];
  }
  box.replaceChildren();
  const numbered = state.cases.filter((c) => Number.isInteger(c.button)).sort((a, b) => a.button - b.button);
  if (!numbered.length) {
    box.append(el('div', 'muted small', 'test-cases.json not found: numbered prompts are off. Free text still works in Model mode.'));
    return;
  }
  for (const c of numbered) {
    const b = el('button', 'case-btn');
    b.type = 'button';
    b.append(el('span', 'num', String(c.button)), el('span', null, c.prompt));
    b.addEventListener('click', () => start({ testCase: c }));
    box.append(b);
  }
}

function caseForKey(key) {
  const n = Number(key);
  return state.cases.find((c) => c.button === n) ?? null;
}

// --- settings UI -------------------------------------------------------------------------------------------

function renderMode() {
  for (const b of document.querySelectorAll('.mode-btn')) b.setAttribute('aria-checked', String(b.dataset.mode === state.mode));
  const ps = providerSettings();
  $('modelLine').textContent = state.mode === 'scripted' ? 'no model: replays test-case steps' : `${PROVIDERS[ps.provider].label} · ${ps.model || '(set a model)'}`;
}

function renderSettings() {
  const ps = providerSettings();
  const meta = PROVIDERS[ps.provider];
  $('sProvider').value = ps.provider;
  $('sBaseUrl').value = ps.baseUrl;
  $('sModel').value = ps.model;
  $('sModel').placeholder = ps.provider === 'openai' ? 'type a model name' : '';
  $('sThink').checked = Boolean(state.settings.think);
  $('sThinkRow').hidden = ps.provider !== 'ollama';
  $('sKeyRow').hidden = !meta.cloud;
  $('sKeyNote').hidden = !meta.cloud;
  $('sPermBtn').hidden = !meta.cloud;
  $('sMaxSteps').value = String(state.settings.maxSteps);
  const banner = $('cloudBanner');
  banner.hidden = !meta.cloud;
  banner.textContent = meta.cloud ? `Cloud model: Wilson page data is sent to ${meta.label}.` : '';
  const warn = $('sModelWarn');
  warn.hidden = !isCloudModel(ps.model);
  warn.textContent = 'Cloud model tags (":cloud") are refused. Use a local model.';
  renderMode();
  if (meta.cloud) {
    storage.get(keyName(ps.provider)).then((r) => {
      $('sKey').value = r[keyName(ps.provider)] ?? '';
    });
  } else {
    $('sKey').value = '';
  }
}

function updateCopyLabel() {
  $('copyBtn').textContent = state.runs.length ? `Copy results (${state.runs.length})` : 'Copy results';
}

async function copyResults() {
  const text = JSON.stringify(state.runs, null, 2);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = el('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  $('status').textContent = `Copied ${state.runs.length} run${state.runs.length === 1 ? '' : 's'}`;
}

function wire() {
  for (const b of document.querySelectorAll('.mode-btn')) {
    b.addEventListener('click', () => {
      state.mode = b.dataset.mode;
      renderMode();
      saveSettings();
    });
  }
  $('settingsBtn').addEventListener('click', () => {
    const d = $('drawer');
    d.hidden = !d.hidden;
    $('settingsBtn').setAttribute('aria-expanded', String(!d.hidden));
  });
  $('sProvider').addEventListener('change', (e) => {
    state.settings.provider = e.target.value;
    renderSettings();
    saveSettings();
  });
  const perProv = () => (state.settings.perProvider[state.settings.provider] ??= { baseUrl: '', model: '' });
  $('sBaseUrl').addEventListener('change', (e) => {
    perProv().baseUrl = e.target.value.trim();
    saveSettings();
  });
  $('sModel').addEventListener('input', (e) => {
    perProv().model = e.target.value.trim();
    $('sModelWarn').hidden = !isCloudModel(perProv().model);
    renderMode();
    saveSettings();
  });
  $('sThink').addEventListener('change', (e) => {
    state.settings.think = e.target.checked;
    saveSettings();
  });
  $('sMaxSteps').addEventListener('change', (e) => {
    const n = Math.max(1, Math.min(20, Math.round(Number(e.target.value) || MAX_STEPS)));
    state.settings.maxSteps = n;
    e.target.value = String(n);
    saveSettings();
  });
  $('sKey').addEventListener('change', (e) => {
    const p = state.settings.provider;
    if (PROVIDERS[p].cloud) storage.set({ [keyName(p)]: e.target.value.trim() });
  });
  $('sPermBtn').addEventListener('click', async () => {
    const ps = providerSettings();
    let ok = false;
    try {
      ok = await chrome.permissions.request({ origins: [originPattern(ps.baseUrl)] });
    } catch {}
    $('status').textContent = ok ? `Allowed ${new URL(ps.baseUrl).hostname}` : 'Permission not granted';
  });
  $('resetResultsBtn').addEventListener('click', async () => {
    state.runs = [];
    await storage.set({ boothRuns: [] });
    updateCopyLabel();
  });

  $('askForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const prompt = $('askInput').value.trim();
    if (prompt) start({ prompt });
  });
  $('stopBtn').addEventListener('click', () => state.controller?.abort());
  $('clearBtn').addEventListener('click', clearTimeline);
  $('copyBtn').addEventListener('click', copyResults);

  document.addEventListener('keydown', (e) => {
    if (state.busy || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.closest('input, textarea, select') || t.isContentEditable)) return;
    if (!/^[1-5]$/.test(e.key)) return;
    const c = caseForKey(e.key);
    if (!c) return;
    e.preventDefault();
    start({ testCase: c });
  });
}

async function init() {
  const saved = await storage.get(['boothSettings', 'boothMode', 'boothRuns']);
  if (saved.boothSettings) {
    state.settings = { ...structuredClone(DEFAULT_SETTINGS), ...saved.boothSettings };
    state.settings.perProvider = { ...structuredClone(DEFAULT_SETTINGS.perProvider), ...(saved.boothSettings.perProvider ?? {}) };
    if (!(state.settings.provider in PROVIDERS)) state.settings.provider = 'ollama';
  }
  if (saved.boothMode === 'scripted' || saved.boothMode === 'model') state.mode = saved.boothMode;
  if (Array.isArray(saved.boothRuns)) state.runs = saved.boothRuns;
  wire();
  renderSettings();
  updateCopyLabel();
  await loadCases();
  await refreshIdle();
  setInterval(refreshIdle, IDLE_REFRESH_MS);
}

init();
