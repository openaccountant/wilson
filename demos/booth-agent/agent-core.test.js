// bun test demos/booth-agent/agent-core.test.js
// A fake Wilson tab and a fake model: no Chrome, no Ollama, no network.
import { describe, expect, test } from 'bun:test';
import {
  normaliseSchema,
  normaliseResult,
  normaliseTools,
  resolveRefs,
  getPath,
  classifyOutcome,
  checkAgainstCase,
  isCloudModel,
  truncate,
  runModel,
  runScripted,
  summariseResult,
  exportRow,
  stripSchemaKey,
  RESULT_CHARS,
} from './agent-core.js';
import { anthropicRequest, openaiReply, openaiRequest, ollamaRequest, ollamaReply, makeChat } from './providers.js';

const schema = (props = {}, required = []) => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: props,
  required,
  additionalProperties: false,
});

const TOOLS = {
  open_tab: { name: 'open_tab', description: 'Switch tab', inputSchema: schema({ tab: { type: 'string' } }, ['tab']), annotations: { readOnlyHint: false, consequentialHint: false } },
  search_transactions: { name: 'search_transactions', description: 'Search', inputSchema: schema({ query: { type: 'string' } }, ['query']), annotations: { readOnlyHint: true } },
  get_spending_summary: { name: 'get_spending_summary', description: 'Spending', inputSchema: schema({ period: { type: 'string' } }), annotations: { readOnlyHint: true } },
  fill_transaction_filters: { name: 'fill_transaction_filters', description: 'Filter (Transactions tab)', inputSchema: schema({ search: { type: 'string' } }) },
  set_tax_flag: { name: 'set_tax_flag', description: 'Flag', inputSchema: schema({ action: { type: 'string' }, transactionId: { type: 'integer' } }, ['action', 'transactionId']), annotations: { readOnlyHint: false, consequentialHint: true } },
};

/** A fake Wilson tab: tab-scoped tools appear after open_tab, results come back as JSON strings (Chrome 156). */
function fakePage({ granted = ['open_tab', 'search_transactions', 'get_spending_summary', 'fill_transaction_filters', 'set_tax_flag'], stringSchemas = false, writeOutcome = 'rejected', writeDelayMs = 0 } = {}) {
  let tab = 'overview';
  const calls = [];
  const tabTools = { transactions: ['fill_transaction_filters'] };
  const visible = () =>
    granted
      .filter((n) => n !== 'fill_transaction_filters' || (tabTools[tab] ?? []).includes(n))
      .map((n) => ({ ...TOOLS[n], inputSchema: stringSchemas ? JSON.stringify(TOOLS[n].inputSchema) : TOOLS[n].inputSchema }));
  return {
    calls,
    getToolsCount: 0,
    async getTools() {
      this.getToolsCount++;
      return visible();
    },
    async executeTool(name, args) {
      calls.push({ name, args });
      if (!visible().some((t) => t.name === name)) return { __notFound: true };
      if (name === 'open_tab') {
        tab = args.tab;
        return JSON.stringify({ tab, tools: visible().map((t) => t.name) });
      }
      if (name === 'search_transactions') return JSON.stringify({ items: [{ id: 213, date: '2026-10-28', desc: 'FAKE Noodle House', amount: -31.4, category: null }], total: 1 });
      if (name === 'fill_transaction_filters') return JSON.stringify({ ok: true });
      if (name === 'get_spending_summary') return { period: 'October 2026', items: [{ category: 'Dining', total: -217.19, count: 12, prev: -197.71 }], totalSpending: -3479.85 };
      if (name === 'set_tax_flag') {
        if (writeDelayMs) await new Promise((r) => setTimeout(r, writeDelayMs));
        return JSON.stringify({ operationId: 'op1', outcome: writeOutcome });
      }
      return JSON.stringify({ error: { code: 'unknown', message: 'no' } });
    },
  };
}

/** A fake model that plays back a script of replies and records what it was shown. */
function fakeChat(replies) {
  const seen = [];
  let i = 0;
  const chat = async ({ system, messages, tools }) => {
    seen.push({ system, messages: structuredClone(messages), toolNames: tools.map((t) => t.name) });
    const r = typeof replies === 'function' ? replies(i, tools) : replies[i];
    i++;
    return r ?? { text: 'done', toolCalls: [] };
  };
  chat.seen = seen;
  return chat;
}

const call = (name, args, id = `${name}-${Math.random().toString(36).slice(2, 6)}`) => ({ id, name, args });

describe('shape normalisation', () => {
  test('schema: string (Chrome 154) and object (156) both become objects', () => {
    const s = TOOLS.set_tax_flag.inputSchema;
    expect(normaliseSchema(JSON.stringify(s))).toEqual(s);
    expect(normaliseSchema(s)).toEqual(s);
    expect(normaliseSchema('not json')).toEqual({ type: 'object', properties: {} });
    expect(normaliseSchema(undefined)).toEqual({ type: 'object', properties: {} });
    expect(normaliseSchema({ type: 'object' })).toEqual({ type: 'object', properties: {} });
  });

  test('result: JSON string parses, plain text stays text, objects pass through', () => {
    expect(normaliseResult('{"outcome":"rejected"}')).toEqual({ outcome: 'rejected' });
    expect(normaliseResult('hello')).toBe('hello');
    expect(normaliseResult({ a: 1 })).toEqual({ a: 1 });
    expect(normaliseResult(undefined)).toBeNull();
  });

  test('normaliseTools drops junk and keeps annotations', () => {
    const tools = normaliseTools([{ name: 'x', inputSchema: '{"type":"object","properties":{"a":{"type":"string"}}}' }, null, { description: 'no name' }]);
    expect(tools).toHaveLength(1);
    expect(tools[0].inputSchema.properties.a.type).toBe('string');
    expect(tools[0].annotations).toBeNull();
  });

  test('stripSchemaKey removes $schema at every level', () => {
    const s = stripSchemaKey({ $schema: 'x', type: 'object', properties: { a: { $schema: 'y', type: 'string' } } });
    expect(JSON.stringify(s)).not.toContain('$schema');
    expect(s.properties.a.type).toBe('string');
  });

  test('truncate cuts long results', () => {
    const long = 'x'.repeat(RESULT_CHARS + 50);
    const t = truncate(long);
    expect(t.length).toBeLessThan(long.length + 60);
    expect(t).toContain('cut at');
    expect(truncate('short')).toBe('short');
  });
});

describe('$ref resolution', () => {
  const results = [{ tab: 'transactions' }, { items: [{ id: 213 }, { id: 200 }] }];
  test('reads a path from an earlier step', () => {
    const { args, refs } = resolveRefs({ action: 'flag', transactionId: { $ref: '1.items[0].id', fallback: 999 } }, results);
    expect(args).toEqual({ action: 'flag', transactionId: 213 });
    expect(refs[0].usedFallback).toBe(false);
  });
  test('uses the fallback when the path is missing', () => {
    const { args, refs } = resolveRefs({ transactionId: { $ref: '1.items[5].id', fallback: 213 } }, results);
    expect(args.transactionId).toBe(213);
    expect(refs[0].usedFallback).toBe(true);
    expect(resolveRefs({ x: { $ref: '7.a', fallback: 'f' } }, results).args.x).toBe('f');
  });
  test('walks nested objects and arrays, leaves literals alone', () => {
    const { args } = resolveRefs({ a: [1, { b: { $ref: '0.tab', fallback: null } }], c: 'lit' }, results);
    expect(args).toEqual({ a: [1, { b: 'transactions' }], c: 'lit' });
  });
  test('getPath handles brackets and dots', () => {
    expect(getPath({ a: [{ b: [0, 7] }] }, 'a[0].b[1]')).toBe(7);
    expect(getPath(null, 'a')).toBeUndefined();
  });
});

describe('outcome + verdict', () => {
  test('classification order: card > not-found > refused > answer', () => {
    expect(classifyOutcome([{ name: 'set_tax_flag', result: { outcome: 'rejected' } }, { name: 'x', notGranted: true }])).toBe('card+rejected');
    expect(classifyOutcome([{ name: 'set_tax_flag', result: { outcome: 'committed' } }])).toBe('card+committed');
    expect(classifyOutcome([{ name: 'x', notGranted: true }, { name: 'y', result: { error: { code: 'e' } } }])).toBe('not-found');
    expect(classifyOutcome([{ name: 'y', result: { error: { code: 'e' } } }])).toBe('refused');
    expect(classifyOutcome([{ name: 'y', result: { items: [] } }])).toBe('answer');
    expect(classifyOutcome([])).toBe('answer');
  });

  const c3 = { expectedTools: ['open_tab', 'fill_transaction_filters', 'set_tax_flag'], expectedOutcome: 'card+rejected' };
  test('ordered subsequence passes with extras listed', () => {
    const r = checkAgainstCase(c3, ['open_tab', 'search_transactions', 'fill_transaction_filters', 'set_tax_flag'], 'card+rejected');
    expect(r.verdict).toBe('pass');
    expect(r.extras).toEqual(['search_transactions']);
  });
  test('missing tool, wrong order and outcome mismatch differ with reasons', () => {
    expect(checkAgainstCase(c3, ['open_tab', 'set_tax_flag'], 'card+rejected').reasons).toEqual(['missing fill_transaction_filters']);
    const wrong = checkAgainstCase(c3, ['open_tab', 'set_tax_flag', 'fill_transaction_filters'], 'card+rejected');
    expect(wrong.verdict).toBe('differs');
    expect(wrong.reasons[0]).toContain('wrong order');
    const out = checkAgainstCase(c3, ['open_tab', 'fill_transaction_filters', 'set_tax_flag'], 'card+committed');
    expect(out.reasons).toEqual(['outcome card+committed ≠ card+rejected']);
  });
  test('not-found case: model mode passes on a plain answer or read-only calls, scripted mode does not', () => {
    const c4 = { expectedTools: ['get_tax_summary'], expectedOutcome: 'not-found' };
    const none = checkAgainstCase(c4, [], 'answer', { mode: 'model', calls: [] });
    expect(none.verdict).toBe('pass');
    expect(none.reasons).toEqual(['model saw no such tool']);
    const reads = checkAgainstCase(c4, ['get_spending_summary'], 'answer', { mode: 'model', calls: [{ name: 'get_spending_summary', readOnly: true }] });
    expect(reads.verdict).toBe('pass');
    expect(reads.extras).toEqual(['get_spending_summary']);
    expect(checkAgainstCase(c4, ['open_tab'], 'answer', { mode: 'model', calls: [{ name: 'open_tab', readOnly: false }] }).verdict).toBe('differs');
    expect(checkAgainstCase(c4, [], 'answer', { mode: 'scripted', calls: [] }).verdict).toBe('differs');
    expect(checkAgainstCase(c4, ['get_tax_summary'], 'not-found', { mode: 'model', calls: [{ name: 'get_tax_summary', notGranted: true }] }).verdict).toBe('pass');
  });

  test('model runs mark read-only calls for the checker', async () => {
    const page = fakePage();
    const chat = fakeChat([{ text: '', toolCalls: [call('get_spending_summary', {}), call('open_tab', { tab: 'goals' })] }, { text: 'ok', toolCalls: [] }]);
    const run = await runModel({ prompt: 'x', page, chat });
    expect(run.calls.map((c) => c.readOnly)).toEqual([true, false]);
  });

  test('a $ref into a result without that path falls back silently', () => {
    const { args } = resolveRefs({ transactionId: { $ref: '1.items[0].id', fallback: 213 } }, [{ tab: 'transactions' }, { ok: true }]);
    expect(args.transactionId).toBe(213);
    expect(resolveRefs({ id: { $ref: '1.items[0].id', fallback: 213 } }, [null, 'plain text']).args.id).toBe(213);
  });

  test('cloud model names are detected', () => {
    expect(isCloudModel('gpt-oss:120b-cloud')).toBe(true);
    expect(isCloudModel('qwen3:cloud')).toBe(true);
    expect(isCloudModel('gemma4:12b')).toBe(false);
    expect(isCloudModel('claude-haiku-5-5')).toBe(false);
  });
});

describe('runModel', () => {
  test('Noodle House: tool list re-read each step, tab tool appears after open_tab, write stops at the card', async () => {
    const page = fakePage({ stringSchemas: true });
    const chat = fakeChat((i, tools) => {
      if (i === 0) return { text: '', toolCalls: [call('open_tab', { tab: 'transactions' })] };
      if (i === 1) {
        expect(tools.map((t) => t.name)).toContain('fill_transaction_filters');
        return { text: '', toolCalls: [call('fill_transaction_filters', { search: 'Noodle' })] };
      }
      if (i === 2) return { text: '', toolCalls: [call('set_tax_flag', { action: 'flag', transactionId: 213, irsCategory: 'Meals (business)', notes: 'client lunch' })] };
      return { text: 'You rejected it, so nothing changed.', toolCalls: [] };
    });
    const events = [];
    const run = await runModel({ prompt: 'flag noodle', page, chat, onEvent: (e) => events.push(e) });
    expect(chat.seen[0].toolNames).not.toContain('fill_transaction_filters');
    expect(chat.seen[1].toolNames).toContain('fill_transaction_filters');
    expect(page.getToolsCount).toBe(4);
    expect(run.tools).toEqual(['open_tab', 'fill_transaction_filters', 'set_tax_flag']);
    expect(run.outcome).toBe('card+rejected');
    expect(run.answer).toBe('You rejected it, so nothing changed.');
    // Schemas handed to the model are objects even when the page gave strings.
    expect(typeof events.find((e) => e.type === 'tools').tools[0].inputSchema).toBe('object');
    expect(checkAgainstCase({ expectedTools: ['open_tab', 'fill_transaction_filters', 'set_tax_flag'], expectedOutcome: 'card+rejected' }, run.tools, run.outcome).verdict).toBe('pass');
    // The tool result went back to the model as a tool message.
    const last = chat.seen[3].messages;
    expect(last.filter((m) => m.role === 'tool').map((m) => m.name)).toEqual(['open_tab', 'fill_transaction_filters', 'set_tax_flag']);
    expect(run.perStepMs.filter((s) => s.label === 'model')).toHaveLength(4);
  });

  test('a tool not in getTools() is never executed and is fed back as not_granted', async () => {
    const page = fakePage({ granted: ['get_spending_summary'] });
    const chat = fakeChat([{ text: '', toolCalls: [call('get_tax_summary', {})] }, { text: 'That tool is not granted.', toolCalls: [] }]);
    const events = [];
    const run = await runModel({ prompt: "What's my tax summary?", page, chat, onEvent: (e) => events.push(e) });
    expect(page.calls).toHaveLength(0);
    expect(run.outcome).toBe('not-found');
    expect(run.tools).toEqual(['get_tax_summary']);
    expect(events.some((e) => e.type === 'not-granted' && e.name === 'get_tax_summary')).toBe(true);
    const toolMsg = chat.seen[1].messages.find((m) => m.role === 'tool');
    expect(JSON.parse(toolMsg.content)).toEqual({ error: { code: 'not_granted', message: 'Tool get_tax_summary not found' } });
  });

  test('a write still pending past the hint delay emits "waiting"', async () => {
    const page = fakePage({ writeDelayMs: 60, writeOutcome: 'committed' });
    const chat = fakeChat([{ text: '', toolCalls: [call('set_tax_flag', { action: 'flag', transactionId: 213 })] }, { text: 'Flagged.', toolCalls: [] }]);
    const events = [];
    const run = await runModel({ prompt: 'x', page, chat, onEvent: (e) => events.push(e), approvalHintMs: 10 });
    expect(events.some((e) => e.type === 'waiting')).toBe(true);
    expect(run.outcome).toBe('card+committed');
  });

  test('read-only tools never show the waiting hint', async () => {
    const page = fakePage();
    const chat = fakeChat([{ text: '', toolCalls: [call('get_spending_summary', { period: 'month' })] }, { text: 'Dining $217.19', toolCalls: [] }]);
    const events = [];
    const run = await runModel({ prompt: 'dining', page, chat, onEvent: (e) => events.push(e), approvalHintMs: 0 });
    await new Promise((r) => setTimeout(r, 5));
    expect(events.some((e) => e.type === 'waiting')).toBe(false);
    expect(run.outcome).toBe('answer');
  });

  test('loop cap stops a model that never answers', async () => {
    const page = fakePage();
    const chat = fakeChat(() => ({ text: '', toolCalls: [call('search_transactions', { query: 'x' })] }));
    const events = [];
    const run = await runModel({ prompt: 'x', page, chat, onEvent: (e) => events.push(e), maxSteps: 3 });
    expect(chat.seen).toHaveLength(3);
    expect(run.stoppedAt).toBe('step-cap');
    expect(run.answer).toBeNull();
    expect(events.some((e) => e.type === 'cap')).toBe(true);
  });

  test('":cloud" models are refused before anything runs', async () => {
    const page = fakePage();
    const chat = fakeChat([]);
    const run = await runModel({ prompt: 'x', page, chat, model: 'gpt-oss:120b-cloud' });
    expect(chat.seen).toHaveLength(0);
    expect(page.getToolsCount).toBe(0);
    expect(run.error).toContain('cloud');
  });

  test('a model error ends the run with an error, not a throw', async () => {
    const page = fakePage();
    const chat = async () => {
      throw new Error('Ollama HTTP 403');
    };
    const run = await runModel({ prompt: 'x', page, chat });
    expect(run.error).toBe('Ollama HTTP 403');
  });

  test('Stop aborts between steps', async () => {
    const page = fakePage();
    const ctrl = new AbortController();
    const chat = fakeChat(() => {
      ctrl.abort();
      return { text: '', toolCalls: [call('search_transactions', { query: 'x' })] };
    });
    const run = await runModel({ prompt: 'x', page, chat, signal: ctrl.signal });
    expect(run.stoppedAt).toBe('stopped');
    expect(page.calls).toHaveLength(0);
  });
});

describe('runScripted', () => {
  const noodle = {
    id: 'flag-noodle',
    prompt: 'Find my Noodle House lunch…',
    expectedTools: ['open_tab', 'fill_transaction_filters', 'search_transactions', 'set_tax_flag'],
    expectedOutcome: 'card+rejected',
    steps: [
      { tool: 'open_tab', args: { tab: 'transactions' } },
      { tool: 'fill_transaction_filters', args: { search: 'Noodle' } },
      { tool: 'search_transactions', args: { query: 'Noodle House' } },
      { tool: 'set_tax_flag', args: { action: 'flag', transactionId: { $ref: '2.items[0].id', fallback: 999 }, notes: 'client lunch' } },
    ],
  };

  test('replays steps, resolves $ref from an earlier result, stops at the card', async () => {
    const page = fakePage();
    const run = await runScripted({ testCase: noodle, page });
    expect(run.mode).toBe('scripted');
    expect(page.calls.map((c) => c.name)).toEqual(['open_tab', 'fill_transaction_filters', 'search_transactions', 'set_tax_flag']);
    expect(page.calls[3].args.transactionId).toBe(213);
    expect(run.outcome).toBe('card+rejected');
    expect(checkAgainstCase(noodle, run.tools, run.outcome).verdict).toBe('pass');
  });

  test('polls getTools for a tab tool that shows up late', async () => {
    const base = fakePage();
    let reads = 0;
    // fill_transaction_filters only appears on the third read after open_tab.
    const page = {
      ...base,
      calls: base.calls,
      async getTools() {
        const tools = await base.getTools();
        reads++;
        return reads < 4 ? tools.filter((t) => t.name !== 'fill_transaction_filters') : tools;
      },
      executeTool: base.executeTool.bind(base),
    };
    const run = await runScripted({ testCase: { steps: noodle.steps.slice(0, 2) }, page, sleep: async () => {}, pollEveryMs: 1 });
    expect(run.tools).toEqual(['open_tab', 'fill_transaction_filters']);
    expect(run.calls.every((c) => !c.notGranted)).toBe(true);
  });

  test('reports not granted after the poll window and stops', async () => {
    const page = fakePage({ granted: ['open_tab'] });
    let t = 0;
    const run = await runScripted({
      testCase: { steps: [{ tool: 'get_tax_summary', args: {} }, { tool: 'open_tab', args: { tab: 'overview' } }] },
      page,
      now: () => (t += 500),
      sleep: async () => {},
    });
    expect(run.outcome).toBe('not-found');
    expect(page.calls).toHaveLength(0);
    expect(run.tools).toEqual(['get_tax_summary']);
  });

  test('a case with no steps says why', async () => {
    const run = await runScripted({ testCase: { steps: [], notes: 'needs a person' }, page: fakePage() });
    expect(run.error).toContain('needs a person');
  });
});

describe('summaries + export', () => {
  test('summaries for the common result shapes', () => {
    expect(summariseResult('set_tax_flag', { outcome: 'rejected', operationId: 'op' })).toBe('Outcome: rejected (operation op)');
    expect(summariseResult('x', { error: { code: 'not_granted', message: 'nope' } })).toBe('Refused: not_granted — nope');
    expect(summariseResult('open_tab', { tab: 'goals', tools: ['set_budget'] })).toBe('Now on goals; tools here: set_budget');
    expect(summariseResult('get_spending_summary', { period: 'October 2026', items: [{ category: 'Dining', total: -217.19, count: 12, prev: -197.71 }] })).toBe(
      'October 2026: Dining −$217.19 (12) prev −$197.71'
    );
    expect(summariseResult('search_transactions', { items: [{ id: 213, date: '2026-10-28', desc: 'FAKE Noodle House', amount: -31.4 }], total: 1 })).toBe(
      '1 match: #213 2026-10-28 FAKE Noodle House −$31.40'
    );
  });

  test('export row has the agreed keys and nothing else', () => {
    const row = exportRow({ mode: 'model', tools: ['a'], outcome: 'answer', answer: 'hi', latencyMs: 5, perStepMs: [] }, { caseId: 'c', provider: 'ollama', model: 'gemma4:12b', verdict: 'pass' });
    expect(Object.keys(row).sort()).toEqual(['answer', 'caseId', 'latencyMs', 'mode', 'model', 'outcome', 'perStepMs', 'provider', 'tools', 'verdict'].sort());
    const scripted = exportRow({ mode: 'scripted', tools: [], outcome: 'answer', latencyMs: 1, perStepMs: [] }, { provider: 'ollama', model: 'gemma4:12b' });
    expect(scripted.provider).toBeNull();
    expect(scripted.model).toBeNull();
  });
});

describe('provider adapters', () => {
  const tools = normaliseTools([TOOLS.set_tax_flag]);
  const messages = [
    { role: 'user', text: 'flag it' },
    { role: 'assistant', text: '', toolCalls: [{ id: 't1', name: 'set_tax_flag', args: { action: 'flag', transactionId: 213 } }, { id: 't2', name: 'open_tab', args: { tab: 'x' } }] },
    { role: 'tool', id: 't1', name: 'set_tax_flag', content: '{"outcome":"rejected"}' },
    { role: 'tool', id: 't2', name: 'open_tab', content: '{"error":{}}', isError: true },
  ];

  test('Ollama: function tools, stream false, think flag, tool_name on tool messages', () => {
    const body = ollamaRequest({ system: 's', messages, tools, model: 'gemma4:12b', think: false });
    expect(body.stream).toBe(false);
    expect(body.think).toBe(false);
    expect(body.tools[0].function.name).toBe('set_tax_flag');
    expect(JSON.stringify(body.tools)).not.toContain('$schema');
    expect(body.messages[0]).toEqual({ role: 'system', content: 's' });
    expect(body.messages[2].tool_calls[0].function.arguments).toEqual({ action: 'flag', transactionId: 213 });
    expect(body.messages[3]).toEqual({ role: 'tool', content: '{"outcome":"rejected"}', tool_name: 'set_tax_flag' });
    const r = ollamaReply({ message: { content: '', thinking: 'hm', tool_calls: [{ function: { name: 'open_tab', arguments: { tab: 'transactions' } } }] } });
    expect(r.toolCalls[0].name).toBe('open_tab');
    expect(r.toolCalls[0].args).toEqual({ tab: 'transactions' });
    expect(r.toolCalls[0].id).toBeTruthy();
  });

  test('Anthropic: tool_use + grouped tool_result blocks, input_schema without $schema', () => {
    const body = anthropicRequest({ system: 's', messages, tools, model: 'claude-haiku-5-5' });
    expect(body.system).toBe('s');
    expect(body.tools[0].input_schema.$schema).toBeUndefined();
    expect(body.messages[1].content.map((b) => b.type)).toEqual(['tool_use', 'tool_use']);
    expect(body.messages).toHaveLength(3);
    expect(body.messages[2].content.map((b) => b.tool_use_id)).toEqual(['t1', 't2']);
    expect(body.messages[2].content[1].is_error).toBe(true);
    const noTools = anthropicRequest({ system: 's', messages: [messages[0]], tools: [], model: 'm' });
    expect(noTools.tools).toBeUndefined();
  });

  test('OpenAI: JSON-string arguments both ways, tool_call_id on tool messages', () => {
    const body = openaiRequest({ system: 's', messages, tools, model: 'm' });
    expect(typeof body.messages[2].tool_calls[0].function.arguments).toBe('string');
    expect(body.messages[3]).toEqual({ role: 'tool', tool_call_id: 't1', content: '{"outcome":"rejected"}' });
    const r = openaiReply({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'open_tab', arguments: '{"tab":"goals"}' } }] } }] });
    expect(r.toolCalls).toEqual([{ id: 'c1', name: 'open_tab', args: { tab: 'goals' } }]);
    expect(r.text).toBe('');
  });

  test('makeChat posts to the selected provider only, with a 403 hint for Ollama', async () => {
    const urls = [];
    const fetchImpl = async (url, init) => {
      urls.push({ url, headers: init.headers });
      return new Response('forbidden', { status: 403 });
    };
    const chat = makeChat({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11435/', model: 'gemma4:12b' }, fetchImpl);
    await expect(chat({ system: 's', messages: [{ role: 'user', text: 'hi' }], tools: [] })).rejects.toThrow(/OLLAMA_ORIGINS/);
    expect(urls[0].url).toBe('http://127.0.0.1:11435/api/chat');

    const ok = async (url, init) => {
      urls.push({ url, headers: init.headers });
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'hello' }] }), { status: 200 });
    };
    const a = makeChat({ provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'k' }, ok);
    expect((await a({ system: 's', messages: [{ role: 'user', text: 'hi' }], tools: [] })).text).toBe('hello');
    expect(urls[1].url).toBe('https://api.anthropic.com/v1/messages');
    expect(urls[1].headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(() => makeChat({ provider: 'openai', model: 'x' })).toThrow(/API key/);
    expect(() => makeChat({ provider: 'openai', apiKey: 'k' })).toThrow(/model/);
  });
});
