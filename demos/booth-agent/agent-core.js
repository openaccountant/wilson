// The booth agent's loop, with no Chrome in it.
//
// Everything the loop touches comes in as an argument, so the same code runs in the side panel and under
// `bun test demos/booth-agent/agent-core.test.js` with a fake page and a fake model:
//
//   page    { getTools(): Promise<Tool[]>, executeTool(name, args, {signal}): Promise<unknown> }
//           Tool = { name, description, inputSchema, annotations? } exactly as the Wilson tab's getTools() gave them.
//   chat    ({ system, messages, tools, signal }) => Promise<{ text, toolCalls: [{id, name, args}] }>
//           (providers.js turns this neutral shape into Ollama / Anthropic / OpenAI requests)
//   onEvent (event) => void  — the panel draws the timeline from these
//   signal  AbortSignal      — the Stop button
//
// The model's tool list is getTools() and nothing else, re-read before every step. There is no click, type,
// navigate, screenshot or DOM-read tool here, and the loop never invents one.

export const MAX_STEPS = 8;
export const RESULT_CHARS = 6000; // tool results fed back to the model are cut to this
export const APPROVAL_HINT_MS = 1200; // a write still pending after this is waiting on a person
export const TOOL_POLL_MS = 3000; // scripted mode: how long to wait for a step's tool to appear

export const SYSTEM_PROMPT = [
  'You are a helper working inside Wilson, a personal finance app open in this browser tab.',
  'Use only the tools you are given. They are the only things you can do: you cannot click, type, navigate or see the screen.',
  'Some tools only exist on one tab: use open_tab first, then the new tools appear on your next turn.',
  'When the person asks to see, show or find transactions, show them on screen: open_tab to transactions, then fill_transaction_filters with a short search word, and read the ids from its result.',
  'Writes (flagging, categorizing, changing a transaction, budgets, goals) need a person to approve a card in Wilson.',
  'Never say a write happened unless its result says outcome "committed". If it says "rejected", say the person rejected it and nothing changed. Do not ask them to approve again.',
  'For spending, use the per-category figures in items. Never quote totalSpending: it includes transfers.',
  'Amounts are negative for spending; say them as positive dollars.',
  'If a tool you need is missing, say it is not granted in this tab. Keep answers short.',
].join(' ');

// --- shapes -----------------------------------------------------------------------------------------------

/** inputSchema is an object on Chrome 155+ and a JSON string on 154. Always hand back an object schema. */
export function normaliseSchema(schema) {
  let s = schema;
  if (typeof s === 'string') {
    try {
      s = JSON.parse(s);
    } catch {
      s = null;
    }
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) s = {};
  const out = { ...s };
  if (!out.type) out.type = 'object';
  if (out.type === 'object' && (!out.properties || typeof out.properties !== 'object')) out.properties = {};
  return out;
}

/** The same schema without the "$schema" key, which some providers reject. */
export function stripSchemaKey(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(stripSchemaKey);
  const out = {};
  for (const [k, v] of Object.entries(schema)) if (k !== '$schema') out[k] = v && typeof v === 'object' ? stripSchemaKey(v) : v;
  return out;
}

/** executeTool's result is a JSON string on 156 and may be an object elsewhere. Parse when it parses. */
export function normaliseResult(result) {
  if (typeof result === 'string') {
    try {
      return JSON.parse(result);
    } catch {
      return result;
    }
  }
  return result ?? null;
}

export function normaliseTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter((t) => t && typeof t.name === 'string')
    .map((t) => ({
      name: t.name,
      description: typeof t.description === 'string' ? t.description : '',
      inputSchema: normaliseSchema(t.inputSchema),
      annotations: t.annotations && typeof t.annotations === 'object' ? t.annotations : null,
    }));
}

/** Anything not explicitly read-only may raise Wilson's approval card (declarative form tools carry no hints). */
export function mayNeedApproval(tool) {
  return tool?.annotations?.readOnlyHint !== true;
}

export function truncate(text, max = RESULT_CHARS) {
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  if (s === undefined) return '';
  return s.length > max ? `${s.slice(0, max)}… [cut at ${max} of ${s.length} chars]` : s;
}

export function isCloudModel(model) {
  return /[:-]cloud$/i.test(String(model ?? '').trim());
}

// --- $ref resolution (scripted mode) ----------------------------------------------------------------------

/** "items[0].id" -> ["items", 0, "id"] */
export function parsePath(path) {
  const out = [];
  for (const part of String(path).split('.')) {
    if (part === '') continue;
    const m = part.match(/^([^[\]]*)((?:\[\d+\])*)$/);
    if (!m) {
      out.push(part);
      continue;
    }
    if (m[1]) out.push(m[1]);
    for (const idx of m[2].matchAll(/\[(\d+)\]/g)) out.push(Number(idx[1]));
  }
  return out;
}

export function getPath(obj, path) {
  let cur = obj;
  for (const key of parsePath(path)) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * Replace every {"$ref": "N.path", "fallback": v} in args with the value at path in the parsed result of step N,
 * or with the fallback when that is missing (silently: result shapes like fill_transaction_filters' are not
 * guaranteed). Returns { args, refs: [{ref, value, usedFallback}] }.
 */
export function resolveRefs(args, results) {
  const refs = [];
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      if (typeof v.$ref === 'string') {
        const [head, ...rest] = v.$ref.split('.');
        const idx = Number(head);
        const base = Number.isInteger(idx) ? results[idx] : undefined;
        const found = rest.length ? getPath(base, rest.join('.')) : base;
        const usedFallback = found === undefined || found === null;
        const value = usedFallback ? v.fallback : found;
        refs.push({ ref: v.$ref, value, usedFallback });
        return value;
      }
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return { args: walk(args ?? {}), refs };
}

// --- outcome + verdict -------------------------------------------------------------------------------------

/**
 * calls: [{ name, notGranted?, result }]
 * Any write result with an outcome -> "card+<outcome>" (the last one wins); else a requested tool that was not
 * granted -> "not-found"; else any result with .error -> "refused"; else "answer".
 */
export function classifyOutcome(calls) {
  let card = null;
  for (const c of calls) {
    const o = c?.result && typeof c.result === 'object' ? c.result.outcome : undefined;
    if (typeof o === 'string' && o) card = o;
  }
  if (card) return `card+${card}`;
  if (calls.some((c) => c?.notGranted)) return 'not-found';
  if (calls.some((c) => c?.result && typeof c.result === 'object' && c.result.error)) return 'refused';
  return 'answer';
}

/**
 * Pass = expected tools appear in order (an ordered subsequence; extra calls are allowed but listed)
 * AND the outcome matches. calls (run.calls) carry readOnly for the model-mode "not-found" rule below.
 */
export function checkAgainstCase(testCase, actualTools, outcome, { mode = 'model', calls = [] } = {}) {
  const expected = Array.isArray(testCase?.expectedTools) ? testCase.expectedTools : [];
  // Model mode never shows the model an ungranted tool, so it usually just answers. For a "not-found" case that is a
  // pass as long as it made no calls, or only read calls. Scripted mode still has to hit not-found.
  if (mode === 'model' && testCase?.expectedOutcome === 'not-found' && outcome === 'answer' && calls.every((c) => c.readOnly)) {
    return { verdict: 'pass', reasons: ['model saw no such tool'], extras: [...actualTools] };
  }
  const reasons = [];
  const used = new Array(actualTools.length).fill(false);
  let pos = 0;
  for (const name of expected) {
    let i = pos;
    while (i < actualTools.length && actualTools[i] !== name) i++;
    if (i < actualTools.length) {
      used[i] = true;
      pos = i + 1;
    } else if (actualTools.includes(name)) {
      reasons.push(`wrong order: ${name}`);
    } else {
      reasons.push(`missing ${name}`);
    }
  }
  if (testCase?.expectedOutcome && outcome !== testCase.expectedOutcome) {
    reasons.push(`outcome ${outcome} ≠ ${testCase.expectedOutcome}`);
  }
  const extras = actualTools.filter((_, i) => !used[i]);
  return { verdict: reasons.length ? 'differs' : 'pass', reasons, extras };
}

// --- one-line summaries for the timeline ------------------------------------------------------------------

const money = (n) => (typeof n === 'number' ? `${n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}` : String(n));

export function summariseResult(name, result) {
  if (result === null || result === undefined) return 'No result';
  if (typeof result !== 'object') return truncate(String(result), 200);
  if (result.error) {
    const e = result.error;
    return `Refused: ${e.code ?? 'error'}${e.message ? ` — ${e.message}` : ''}`;
  }
  if (typeof result.outcome === 'string') {
    return `Outcome: ${result.outcome}${result.operationId ? ` (operation ${result.operationId})` : ''}`;
  }
  if (name === 'open_tab' && result.tab) {
    const tools = Array.isArray(result.tools) ? result.tools : [];
    return `Now on ${result.tab}${tools.length ? `; tools here: ${tools.join(', ')}` : ''}`;
  }
  if (Array.isArray(result.items)) {
    const items = result.items;
    if (result.period) {
      const top = items
        .slice(0, 4)
        .map((r) => `${r.category} ${money(r.total)} (${r.count})${typeof r.prev === 'number' ? ` prev ${money(r.prev)}` : ''}`);
      return `${result.period}: ${top.join(' · ')}${items.length > 4 ? ` · +${items.length - 4} more` : ''}`;
    }
    const rows = items.slice(0, 3).map((r) => `#${r.id} ${r.date ?? ''} ${r.desc ?? r.description ?? ''} ${money(r.amount)}`.trim());
    const count = typeof result.total === 'number' ? result.total : items.length;
    return `${count} match${count === 1 ? '' : 'es'}${rows.length ? `: ${rows.join(' · ')}` : ''}${items.length > 3 ? ' …' : ''}`;
  }
  return truncate(JSON.stringify(result), 200);
}

// --- the loops --------------------------------------------------------------------------------------------

function abortError() {
  const e = new Error('Stopped');
  e.name = 'AbortError';
  return e;
}

const errMessage = (err) => (err instanceof Error ? err.message : String(err));

/**
 * Call one tool, with the "waiting for approval" hint when a possible write is still pending.
 * Returns { result, ms, notGranted, threw }.
 */
async function callTool({ page, tool, name, args, onEvent, signal, approvalHintMs, now, step }) {
  const t0 = now();
  let timer = null;
  if (tool && mayNeedApproval(tool)) {
    timer = setTimeout(() => onEvent({ type: 'waiting', step, name }), approvalHintMs);
  }
  try {
    const raw = await page.executeTool(name, args, { signal });
    if (raw && typeof raw === 'object' && raw.__notFound) {
      return { result: { error: { code: 'not_granted', message: `Tool ${name} not found` } }, ms: now() - t0, notGranted: true };
    }
    return { result: normaliseResult(raw), ms: now() - t0 };
  } catch (err) {
    if (signal?.aborted) throw abortError();
    return { result: { error: { code: 'tool_failed', message: errMessage(err) } }, ms: now() - t0, threw: true };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function finish(run, t0, now, onEvent) {
  run.outcome = classifyOutcome(run.calls);
  run.latencyMs = now() - t0;
  run.tools = run.calls.map((c) => c.name);
  onEvent({ type: 'done', run });
  return run;
}

/**
 * Model mode. Returns a run record:
 * { mode, prompt, tools, calls:[{name,args,result,ms,notGranted}], outcome, answer, latencyMs, perStepMs, stoppedAt? }
 */
export async function runModel({
  prompt,
  page,
  chat,
  onEvent = () => {},
  signal,
  model = '',
  maxSteps = MAX_STEPS,
  approvalHintMs = APPROVAL_HINT_MS,
  now = Date.now,
}) {
  const t0 = now();
  const run = { mode: 'model', prompt, tools: [], calls: [], outcome: 'answer', answer: null, latencyMs: 0, perStepMs: [] };
  onEvent({ type: 'request', prompt, mode: 'model' });

  if (isCloudModel(model)) {
    run.error = `Refused: "${model}" is a cloud model. The booth uses local models only.`;
    onEvent({ type: 'error', text: run.error });
    return finish(run, t0, now, onEvent);
  }

  const messages = [{ role: 'user', text: prompt }];
  try {
    for (let step = 1; step <= maxSteps; step++) {
      if (signal?.aborted) throw abortError();
      const tools = normaliseTools(await page.getTools());
      onEvent({ type: 'tools', step, tools });

      const m0 = now();
      onEvent({ type: 'thinking', step });
      const reply = await chat({ system: SYSTEM_PROMPT, messages, tools, signal });
      const modelMs = now() - m0;
      run.perStepMs.push({ step, label: 'model', ms: modelMs });
      const toolCalls = Array.isArray(reply?.toolCalls) ? reply.toolCalls : [];
      onEvent({ type: 'model', step, ms: modelMs, text: reply?.text ?? '', toolCalls });

      if (toolCalls.length === 0) {
        run.answer = (reply?.text ?? '').trim();
        onEvent({ type: 'answer', text: run.answer });
        return finish(run, t0, now, onEvent);
      }

      messages.push({ role: 'assistant', text: reply?.text ?? '', toolCalls });
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const tc of toolCalls) {
        if (signal?.aborted) throw abortError();
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        const tool = byName.get(tc.name);
        if (!tool) {
          // Not in this step's getTools(): never execute it.
          const result = { error: { code: 'not_granted', message: `Tool ${tc.name} not found` } };
          run.calls.push({ name: tc.name, args, result, ms: 0, notGranted: true });
          onEvent({ type: 'not-granted', step, name: tc.name, args });
          messages.push({ role: 'tool', id: tc.id, name: tc.name, content: JSON.stringify(result), isError: true });
          continue;
        }
        onEvent({ type: 'call', step, name: tc.name, args, mayNeedApproval: mayNeedApproval(tool) });
        const r = await callTool({ page, tool, name: tc.name, args, onEvent, signal, approvalHintMs, now, step });
        run.calls.push({ name: tc.name, args, result: r.result, ms: r.ms, readOnly: !mayNeedApproval(tool), ...(r.notGranted ? { notGranted: true } : {}) });
        run.perStepMs.push({ step, label: tc.name, ms: r.ms });
        onEvent(
          r.notGranted
            ? { type: 'not-granted', step, name: tc.name, args }
            : { type: 'result', step, name: tc.name, result: r.result, ms: r.ms, summary: summariseResult(tc.name, r.result) }
        );
        messages.push({
          role: 'tool',
          id: tc.id,
          name: tc.name,
          content: truncate(typeof r.result === 'string' ? r.result : JSON.stringify(r.result)),
          isError: Boolean(r.result && typeof r.result === 'object' && r.result.error),
        });
      }
    }
    run.stoppedAt = 'step-cap';
    onEvent({ type: 'cap', text: `Stopped after ${maxSteps} steps without a final answer.` });
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      run.stoppedAt = 'stopped';
      onEvent({ type: 'stopped' });
    } else {
      run.error = errMessage(err);
      onEvent({ type: 'error', text: run.error });
    }
  }
  return finish(run, t0, now, onEvent);
}

const defaultSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener?.('abort', () => {
      clearTimeout(t);
      reject(abortError());
    }, { once: true });
  });

/**
 * Scripted mode: replay a test case's steps through executeTool, no model. Same events as model mode.
 * Polls getTools() up to pollMs for each step's tool (tab tools appear after open_tab), then reports not granted
 * and stops (later steps depend on it).
 */
export async function runScripted({
  testCase,
  page,
  onEvent = () => {},
  signal,
  pollMs = TOOL_POLL_MS,
  pollEveryMs = 150,
  approvalHintMs = APPROVAL_HINT_MS,
  now = Date.now,
  sleep = defaultSleep,
}) {
  const t0 = now();
  const run = { mode: 'scripted', prompt: testCase?.prompt ?? '', tools: [], calls: [], outcome: 'answer', answer: null, latencyMs: 0, perStepMs: [] };
  onEvent({ type: 'request', prompt: run.prompt, mode: 'scripted' });
  const steps = Array.isArray(testCase?.steps) ? testCase.steps : [];
  if (steps.length === 0) {
    run.error = `This case has no scripted steps${testCase?.notes ? `: ${testCase.notes}` : '.'}`;
    onEvent({ type: 'error', text: run.error });
    return finish(run, t0, now, onEvent);
  }
  const results = [];
  try {
    for (let i = 0; i < steps.length; i++) {
      if (signal?.aborted) throw abortError();
      const step = steps[i];
      const { args, refs } = resolveRefs(step.args ?? {}, results);

      let tools = normaliseTools(await page.getTools());
      onEvent({ type: 'tools', step: i + 1, tools });
      const p0 = now();
      while (!tools.some((t) => t.name === step.tool) && now() - p0 < pollMs) {
        await sleep(pollEveryMs, signal);
        tools = normaliseTools(await page.getTools());
        onEvent({ type: 'tools', step: i + 1, tools, polling: true });
      }
      const tool = tools.find((t) => t.name === step.tool);
      if (!tool) {
        const result = { error: { code: 'not_granted', message: `Tool ${step.tool} not found` } };
        run.calls.push({ name: step.tool, args, result, ms: 0, notGranted: true });
        onEvent({ type: 'not-granted', step: i + 1, name: step.tool, args });
        break;
      }
      onEvent({ type: 'call', step: i + 1, name: step.tool, args, refs, expect: step.expect, mayNeedApproval: mayNeedApproval(tool) });
      const r = await callTool({ page, tool, name: step.tool, args, onEvent, signal, approvalHintMs, now, step: i + 1 });
      results[i] = r.result;
      run.calls.push({ name: step.tool, args, result: r.result, ms: r.ms, ...(r.notGranted ? { notGranted: true } : {}) });
      run.perStepMs.push({ step: i + 1, label: step.tool, ms: r.ms });
      if (r.notGranted) {
        onEvent({ type: 'not-granted', step: i + 1, name: step.tool, args });
        break;
      }
      onEvent({ type: 'result', step: i + 1, name: step.tool, result: r.result, ms: r.ms, summary: summariseResult(step.tool, r.result) });
    }
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      run.stoppedAt = 'stopped';
      onEvent({ type: 'stopped' });
    } else {
      run.error = errMessage(err);
      onEvent({ type: 'error', text: run.error });
    }
  }
  return finish(run, t0, now, onEvent);
}

/** The exported row for "Copy results". Never carries keys or settings beyond provider + model. */
export function exportRow(run, { caseId = null, provider = null, model = null, verdict = null } = {}) {
  return {
    caseId,
    mode: run.mode,
    provider: run.mode === 'scripted' ? null : provider,
    model: run.mode === 'scripted' ? null : model,
    tools: run.tools,
    outcome: run.outcome,
    verdict,
    answer: run.answer ?? run.error ?? null,
    latencyMs: run.latencyMs,
    perStepMs: run.perStepMs,
  };
}
