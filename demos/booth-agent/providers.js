// Model adapters. Each turns the loop's neutral transcript into one provider's request and back:
//
//   messages: [{role:'user', text}, {role:'assistant', text, toolCalls:[{id,name,args}]}, {role:'tool', id, name, content, isError}]
//   tools:    [{name, description, inputSchema}]  (straight from the tab's getTools())
//   reply:    {text, toolCalls:[{id, name, args}], thinking?}
//
// Page data goes to the selected provider and nowhere else. Ollama is the default and the booth setting; the cloud
// providers are opt-in, need a key typed into the panel, and need an optional host permission granted at runtime.
import { stripSchemaKey } from './agent-core.js';

export const MODEL_TIMEOUT_MS = 180_000;

export const PROVIDERS = {
  ollama: { label: 'Ollama (local)', baseUrl: 'http://127.0.0.1:11434', model: 'gemma4:12b', cloud: false },
  anthropic: { label: 'Anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-haiku-5-5', cloud: true },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com', model: '', cloud: true },
};

/** "https://api.anthropic.com/v1" -> "https://api.anthropic.com/*" (for chrome.permissions). */
export function originPattern(baseUrl) {
  const u = new URL(baseUrl);
  return `${u.protocol}//${u.hostname}/*`;
}

const trimSlash = (s) => String(s ?? '').replace(/\/+$/, '');

let idCounter = 0;
const newId = () => `call_${Date.now().toString(36)}_${(idCounter++).toString(36)}`;

function parseArgs(a) {
  if (a && typeof a === 'object') return a;
  if (typeof a === 'string' && a.trim()) {
    try {
      const v = JSON.parse(a);
      return v && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  }
  return {};
}

function withTimeout(signal, ms) {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

async function postJson(fetchImpl, url, headers, body, signal, providerLabel) {
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: withTimeout(signal, MODEL_TIMEOUT_MS),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err?.name === 'TimeoutError') throw new Error(`${providerLabel} did not answer within ${MODEL_TIMEOUT_MS / 1000} s`);
    throw new Error(`${providerLabel} unreachable at ${url}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let hint = '';
    if (providerLabel === 'Ollama' && res.status === 403) {
      hint = " Ollama refused the extension's origin: start it with OLLAMA_ORIGINS='chrome-extension://*' and point Base URL at it.";
    }
    throw new Error(`${providerLabel} HTTP ${res.status}: ${text.slice(0, 300)}${hint}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${providerLabel} sent a reply that is not JSON: ${text.slice(0, 200)}`);
  }
}

const fnTools = (tools) =>
  tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description ?? '', parameters: stripSchemaKey(t.inputSchema) },
  }));

// --- Ollama /api/chat --------------------------------------------------------------------------------------

export function ollamaRequest({ system, messages, tools, model, think }) {
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant')
      out.push({
        role: 'assistant',
        content: m.text ?? '',
        ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.args } })) } : {}),
      });
    else if (m.role === 'tool') out.push({ role: 'tool', content: m.content, tool_name: m.name });
  }
  return { model, messages: out, tools: fnTools(tools), stream: false, think: Boolean(think) };
}

export function ollamaReply(data) {
  const msg = data?.message ?? {};
  return {
    text: typeof msg.content === 'string' ? msg.content : '',
    thinking: typeof msg.thinking === 'string' ? msg.thinking : undefined,
    toolCalls: (msg.tool_calls ?? []).map((c) => ({ id: c.id ?? newId(), name: c.function?.name, args: parseArgs(c.function?.arguments) })),
  };
}

// --- Anthropic Messages --------------------------------------------------------------------------------------

export function anthropicRequest({ system, messages, tools, model }) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant') {
      const content = [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const c of m.toolCalls ?? []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
      out.push({ role: 'assistant', content });
    } else if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.id, content: m.content, ...(m.isError ? { is_error: true } : {}) };
      // All results for one assistant turn go in a single user message.
      const last = out[out.length - 1];
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.every((b) => b.type === 'tool_result')) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
    }
  }
  return {
    model,
    max_tokens: 1024,
    system,
    messages: out,
    ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description ?? '', input_schema: stripSchemaKey(t.inputSchema) })) } : {}),
  };
}

export function anthropicReply(data) {
  const blocks = Array.isArray(data?.content) ? data.content : [];
  return {
    text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
    toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: parseArgs(b.input) })),
  };
}

// --- OpenAI chat completions -----------------------------------------------------------------------------

export function openaiRequest({ system, messages, tools, model }) {
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant')
      out.push({
        role: 'assistant',
        content: m.text || null,
        ...(m.toolCalls?.length
          ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) }
          : {}),
      });
    else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.id, content: m.content });
  }
  return { model, messages: out, ...(tools.length ? { tools: fnTools(tools) } : {}) };
}

export function openaiReply(data) {
  const msg = data?.choices?.[0]?.message ?? {};
  return {
    text: typeof msg.content === 'string' ? msg.content : '',
    toolCalls: (msg.tool_calls ?? []).map((c) => ({ id: c.id ?? newId(), name: c.function?.name, args: parseArgs(c.function?.arguments) })),
  };
}

/**
 * settings: {provider, baseUrl, model, think, apiKey}
 * Returns the loop's chat function.
 */
export function makeChat(settings, fetchImpl = (...a) => fetch(...a)) {
  const provider = settings.provider in PROVIDERS ? settings.provider : 'ollama';
  const base = trimSlash(settings.baseUrl || PROVIDERS[provider].baseUrl);
  const model = settings.model || PROVIDERS[provider].model;
  if (!model) throw new Error('Set a model name in Settings.');

  if (provider === 'anthropic') {
    if (!settings.apiKey) throw new Error('Anthropic needs an API key (Settings).');
    return async ({ system, messages, tools, signal }) =>
      anthropicReply(
        await postJson(
          fetchImpl,
          `${base}/v1/messages`,
          { 'x-api-key': settings.apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
          anthropicRequest({ system, messages, tools, model }),
          signal,
          'Anthropic'
        )
      );
  }
  if (provider === 'openai') {
    if (!settings.apiKey) throw new Error('OpenAI needs an API key (Settings).');
    return async ({ system, messages, tools, signal }) =>
      openaiReply(
        await postJson(
          fetchImpl,
          `${base}/v1/chat/completions`,
          { authorization: `Bearer ${settings.apiKey}` },
          openaiRequest({ system, messages, tools, model }),
          signal,
          'OpenAI'
        )
      );
  }
  return async ({ system, messages, tools, signal }) =>
    ollamaReply(await postJson(fetchImpl, `${base}/api/chat`, {}, ollamaRequest({ system, messages, tools, model, think: settings.think }), signal, 'Ollama'));
}
