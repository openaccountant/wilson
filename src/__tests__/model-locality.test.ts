import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  isLoopbackHost,
  isLoopbackUrl,
  isModelLocal,
  isOllamaCloudModel,
  localProviderBaseUrl,
  modelLocality,
  recordedCallLocality,
} from '../model/locality.js';
import { isChatProviderLocal } from '../dashboard/local-handoff.js';
import { classifyProvider } from '../demo/privacy.js';
import { buildModelTaskRows } from '../model/task-models.js';
import { listOllamaModels, resetOllamaModelsForTests } from '../utils/ollama.js';
import { createTestDb } from './helpers.js';
import { startDashboardServer, stopDashboardServer } from '../dashboard/server.js';
import { setInitialProfile, closeAll } from '../dashboard/db-manager.js';
import { setSetting } from '../utils/config.js';

/**
 * The shared "does this call stay on this machine" rule behind the chat
 * provenance badge ("answered on your laptop"), the Settings execution badge
 * and the privacy ledger. Every 'ollama:' model used to count as local.
 * Env is passed explicitly: nothing here reads or changes process.env.
 */

const LOOPBACK = { OLLAMA_BASE_URL: 'http://localhost:11434' };
const LAN = { OLLAMA_BASE_URL: 'http://192.168.1.20:11434' };

describe('isLoopbackHost / isLoopbackUrl', () => {
  test('localhost, 127.0.0.0/8 and ::1 are loopback', () => {
    for (const url of [
      'http://localhost:11434',
      'http://LOCALHOST:11434',
      'http://127.0.0.1:11434',
      'http://127.8.9.10:11434',
      'http://[::1]:11434',
      'http://[0:0:0:0:0:0:0:1]:11434',
      'http://[::ffff:127.0.0.1]:11434',
      'http://127.1:11434',
    ]) {
      expect(isLoopbackUrl(url)).toBe(true);
    }
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
  });

  test('a LAN IP, a public host, IPv6 non-loopback and look-alikes are not loopback', () => {
    for (const url of [
      'http://192.168.1.20:11434',
      'http://10.0.0.5:11434',
      'http://ollama.example.com',
      'https://ollama.com',
      'http://[fe80::1]:11434',
      'http://[::2]:11434',
      'http://[::ffff:192.168.1.20]:11434',
      'http://0.0.0.0:11434',
      'http://localhost.example.com:11434',
      'http://127.0.0.1.nip.io:11434',
      'http://gpu.localhost:11434',
    ]) {
      expect(isLoopbackUrl(url)).toBe(false);
    }
  });

  test('an unparseable URL is not loopback', () => {
    expect(isLoopbackUrl('localhost:11434')).toBe(false);
    expect(isLoopbackUrl('')).toBe(false);
    expect(isLoopbackUrl('not a url')).toBe(false);
  });
});

describe('isOllamaCloudModel', () => {
  test("':cloud' and '-cloud' tags are cloud, with or without the prefix", () => {
    expect(isOllamaCloudModel('ollama:gpt-oss:120b-cloud')).toBe(true);
    expect(isOllamaCloudModel('gpt-oss:20b-cloud')).toBe(true);
    expect(isOllamaCloudModel('ollama:glm-4.6:cloud')).toBe(true);
    expect(isOllamaCloudModel('ollama:Kimi-K2:1T-CLOUD')).toBe(true);
  });

  test('ordinary local tags are not', () => {
    expect(isOllamaCloudModel('ollama:qwen3:8b')).toBe(false);
    expect(isOllamaCloudModel('ollama:gemma4:12b')).toBe(false);
    expect(isOllamaCloudModel('ollama:llama3.1')).toBe(false);
  });
});

describe('modelLocality', () => {
  test('a local Ollama model on the default base URL is local', () => {
    expect(localProviderBaseUrl('ollama', {})).toBe('http://localhost:11434');
    expect(modelLocality('ollama:qwen3:8b', {})).toMatchObject({ local: true, displayName: 'Ollama' });
    expect(isModelLocal('ollama:qwen3:8b', LOOPBACK)).toBe(true);
  });

  test('an Ollama cloud model is cloud, even through the local daemon', () => {
    expect(modelLocality('ollama:gpt-oss:120b-cloud', LOOPBACK)).toMatchObject({ local: false, displayName: 'Ollama Cloud' });
    expect(modelLocality('ollama:glm-4.6:cloud', {})).toMatchObject({ local: false, displayName: 'Ollama Cloud' });
  });

  test('OLLAMA_BASE_URL on a LAN IP is not local, and names the host', () => {
    expect(modelLocality('ollama:qwen3:8b', LAN)).toMatchObject({
      local: false,
      displayName: 'Ollama at 192.168.1.20:11434',
      remoteHost: '192.168.1.20:11434',
    });
  });

  test('only a local runtime pointed at another machine carries remoteHost; cloud models never do', () => {
    expect(modelLocality('ollama:qwen3:8b', {}).remoteHost).toBeUndefined();
    expect(modelLocality('ollama:gpt-oss:120b-cloud', LAN).remoteHost).toBeUndefined(); // ollama.com, not the LAN box
    expect(modelLocality('claude-sonnet-4-5', LAN).remoteHost).toBeUndefined();
    expect(modelLocality('gpt-5.2', LAN).remoteHost).toBeUndefined();
    expect(modelLocality('ollama:qwen3:8b', { OLLAMA_BASE_URL: 'ollama-box:11434' }).remoteHost).toBeUndefined();
  });

  test('OLLAMA_BASE_URL on a remote host is not local', () => {
    expect(modelLocality('ollama:qwen3:8b', { OLLAMA_BASE_URL: 'https://gpu.example.com' })).toMatchObject({
      local: false,
      displayName: 'Ollama at gpu.example.com',
      remoteHost: 'gpu.example.com',
    });
  });

  test('OLLAMA_BASE_URL on IPv6 loopback or another 127/8 address stays local', () => {
    expect(isModelLocal('ollama:qwen3:8b', { OLLAMA_BASE_URL: 'http://[::1]:11434' })).toBe(true);
    expect(isModelLocal('ollama:qwen3:8b', { OLLAMA_BASE_URL: 'http://127.0.0.2:11434' })).toBe(true);
  });

  test('an unparseable OLLAMA_BASE_URL is not local', () => {
    expect(modelLocality('ollama:qwen3:8b', { OLLAMA_BASE_URL: 'ollama-box:11434' })).toMatchObject({
      local: false,
      displayName: 'Ollama',
    });
  });

  test('an empty OLLAMA_BASE_URL falls back to localhost, as the provider factory does', () => {
    expect(isModelLocal('ollama:qwen3:8b', { OLLAMA_BASE_URL: '' })).toBe(true);
  });

  test('Transformers.js runs in-process: local, whatever OLLAMA_BASE_URL says', () => {
    expect(isModelLocal('transformers:onnx-community/gemma-4-E2B-it-ONNX', LAN)).toBe(true);
  });

  test('cloud providers stay cloud', () => {
    expect(modelLocality('claude-haiku-4-5', LOOPBACK)).toMatchObject({ local: false, displayName: 'Anthropic' });
    expect(modelLocality('gpt-5.2', LOOPBACK)).toMatchObject({ local: false, displayName: 'OpenAI' });
    expect(isModelLocal('litellm:some-model', LOOPBACK)).toBe(false);
  });

  test('recordedCallLocality takes a trace row (provider id + bare model); unknown providers are undefined', () => {
    expect(recordedCallLocality('ollama', 'qwen3:8b', LOOPBACK)?.local).toBe(true);
    expect(recordedCallLocality('ollama', 'gpt-oss:120b-cloud', LOOPBACK)?.local).toBe(false);
    expect(recordedCallLocality('ollama', 'qwen3:8b', LAN)?.local).toBe(false);
    expect(recordedCallLocality('acme-cloud', 'x', LOOPBACK)).toBeUndefined();
  });
});

// The consumers read process.env, so these set and restore OLLAMA_BASE_URL.
function withOllamaBaseUrl<T>(url: string | undefined, run: () => T): T {
  const saved = process.env.OLLAMA_BASE_URL;
  if (url === undefined) delete process.env.OLLAMA_BASE_URL;
  else process.env.OLLAMA_BASE_URL = url;
  try {
    return run();
  } finally {
    if (saved === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = saved;
  }
}

const realFetch = globalThis.fetch;

function fakeOllama(tags: () => Promise<Response>) {
  return spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith('/api/tags') ? tags() : realFetch(input, init)) as typeof fetch);
}

function serveTags(models: object[]) {
  return fakeOllama(async () => Response.json({ models }));
}

async function readTagsAt(url: string | undefined, models: object[] = []): Promise<void> {
  const spy = serveTags(models);
  try {
    await withOllamaBaseUrl(url, listOllamaModels);
  } finally {
    spy.mockRestore();
  }
}

describe('consumers use the shared rule', () => {
  beforeEach(resetOllamaModelsForTests);

  test('isChatProviderLocal: an Ollama cloud model or a LAN base URL is not local', async () => {
    await readTagsAt(undefined);
    withOllamaBaseUrl(undefined, () => {
      expect(isChatProviderLocal({ provider: 'ollama', model: 'ollama:qwen3:8b' })).toBe(true);
      expect(isChatProviderLocal({ provider: 'ollama', model: 'ollama:gpt-oss:120b-cloud' })).toBe(false);
    });
    withOllamaBaseUrl('http://192.168.1.20:11434', () => {
      expect(isChatProviderLocal({ provider: 'ollama', model: 'ollama:qwen3:8b' })).toBe(false);
    });
    await readTagsAt('http://[::1]:11434');
    withOllamaBaseUrl('http://[::1]:11434', () => {
      expect(isChatProviderLocal({ provider: 'ollama', model: 'ollama:qwen3:8b' })).toBe(true);
    });
  });

  test('privacy ledger: a cloud or remote Ollama row is CLOUD, not localhost', () => {
    withOllamaBaseUrl(undefined, () => {
      expect(classifyProvider('ollama', 'qwen3:8b')).toBe('local');
      expect(classifyProvider('ollama', 'gpt-oss:120b-cloud')).toBe('cloud');
    });
    withOllamaBaseUrl('http://10.0.0.5:11434', () => {
      expect(classifyProvider('ollama', 'qwen3:8b')).toBe('cloud');
    });
  });

  test('Settings task rows: a cloud Ollama model runs on a server', () => {
    withOllamaBaseUrl(undefined, () => {
      const rows = buildModelTaskRows('ollama:qwen3:8b', false, { categorization: 'ollama:gpt-oss:120b-cloud' });
      expect(rows.find((r) => r.task === 'chat')?.execution).toBe('local');
      expect(rows.find((r) => r.task === 'categorization')?.execution).toBe('server');
    });
  });
});

const CLOUD_HOST = 'https://ollama.com:443';
const QWEN = { provider: 'ollama', model: 'ollama:qwen3:8b' };

describe('an Ollama model the daemon proxies to a remote host', () => {
  beforeEach(resetOllamaModelsForTests);

  test('a cloud model copied under a plain name is not local once /api/tags is read', async () => {
    const spy = serveTags([
      { name: 'mine:latest', remote_model: 'gpt-oss:120b', remote_host: 'https://ollama.com:443' },
      { name: 'llama3.2:latest' },
    ]);
    await listOllamaModels();
    spy.mockRestore();
    expect(modelLocality('ollama:mine', {})).toMatchObject({ local: false, displayName: 'Ollama Cloud' });
    expect(isModelLocal('ollama:mine:latest', LOOPBACK)).toBe(false);
    expect(isModelLocal('ollama:llama3.2', LOOPBACK)).toBe(true);
    withOllamaBaseUrl(undefined, () => {
      expect(isChatProviderLocal({ provider: 'ollama', model: 'ollama:mine' })).toBe(false);
      expect(classifyProvider('ollama', 'mine')).toBe('cloud');
    });
  });

  test('remote_model or remote_host alone marks a model remote', async () => {
    const spy = serveTags([
      { name: 'only-model:7b', remote_model: 'glm-4.6' },
      { name: 'only-host:7b', remote_host: 'https://ollama.com:443' },
    ]);
    await listOllamaModels();
    spy.mockRestore();
    expect(isModelLocal('ollama:only-model:7b', LOOPBACK)).toBe(false);
    expect(isModelLocal('ollama:only-host:7b', LOOPBACK)).toBe(false);
  });

  test('a failed /api/tags read keeps the last answer', async () => {
    await readTagsAt(undefined, [{ name: 'kept:latest', remote_host: CLOUD_HOST }]);
    const down = fakeOllama(async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(await listOllamaModels()).toBeNull();
    down.mockRestore();
    expect(isModelLocal('ollama:kept', LOOPBACK)).toBe(false);
  });

  test('a non-OK /api/tags reply keeps the last answer', async () => {
    await readTagsAt(undefined, [{ name: 'kept:latest', remote_host: CLOUD_HOST }]);
    const failing = fakeOllama(async () => new Response('boom', { status: 500 }));
    expect(await listOllamaModels()).toBeNull();
    failing.mockRestore();
    expect(isModelLocal('ollama:kept', LOOPBACK)).toBe(false);
  });

  test('every spelling Ollama accepts for a remote model is not local', async () => {
    await readTagsAt(undefined, [
      { name: 'mine:latest', remote_host: CLOUD_HOST },
      { name: 'someone/theirs:7b', remote_model: 'glm-4.6' },
    ]);
    const spellings = [
      'ollama:Mine',
      'ollama:MINE:LATEST',
      'ollama:library/mine',
      'ollama:registry.ollama.ai/library/mine:latest',
      'ollama:Someone/Theirs:7B',
      'ollama:registry.ollama.ai/someone/theirs:7b',
    ];
    expect(spellings.filter((model) => isModelLocal(model, LOOPBACK))).toEqual([]);
    expect(isModelLocal('ollama:someone/mine', LOOPBACK)).toBe(true);
    expect(isModelLocal('ollama:mine:7b', LOOPBACK)).toBe(true);
  });

  test('where locality is enforced, an Ollama model is not local until /api/tags has been read from the current base URL', async () => {
    withOllamaBaseUrl(undefined, () => expect(isChatProviderLocal(QWEN)).toBe(false));
    const down = fakeOllama(async () => {
      throw new Error('ECONNREFUSED');
    });
    await withOllamaBaseUrl(undefined, listOllamaModels);
    down.mockRestore();
    withOllamaBaseUrl(undefined, () => expect(isChatProviderLocal(QWEN)).toBe(false));
    await readTagsAt(undefined, [{ name: 'qwen3:8b' }]);
    withOllamaBaseUrl(undefined, () => expect(isChatProviderLocal(QWEN)).toBe(true));
    withOllamaBaseUrl('http://127.0.0.1:11500', () => expect(isChatProviderLocal(QWEN)).toBe(false));
  });

  test('Settings keeps the name rule before /api/tags is read, so a model not pulled yet still gets its download prompt', () => {
    withOllamaBaseUrl(undefined, () => {
      expect(isModelLocal('ollama:qwen3:8b')).toBe(true);
      expect(buildModelTaskRows('ollama:qwen3:8b', false, {}).find((r) => r.task === 'chat')?.execution).toBe('local');
    });
  });

  async function startWithModel(provider: string, modelId: string) {
    const db = createTestDb();
    setInitialProfile('test', db);
    setSetting('provider', provider);
    setSetting('modelId', modelId);
    return (await startDashboardServer(db, 0)).server;
  }

  function stop(server: Awaited<ReturnType<typeof startWithModel>>) {
    stopDashboardServer(server);
    setSetting('provider', undefined);
    setSetting('modelId', undefined);
    closeAll();
  }

  test('the dashboard reads /api/tags when it starts, so a saved copied model is flagged before anyone opens Settings', async () => {
    const spy = serveTags([{ name: 'saved-copy:latest', remote_host: 'https://ollama.com:443' }]);
    const server = await startWithModel('ollama', 'ollama:saved-copy');
    try {
      for (let i = 0; i < 50 && isModelLocal('ollama:saved-copy', LOOPBACK); i++) await Bun.sleep(5);
      expect(isModelLocal('ollama:saved-copy', LOOPBACK)).toBe(false);
    } finally {
      stop(server);
      spy.mockRestore();
    }
  });

  test('a task pinned to an Ollama model is enough for the startup read, even with a cloud chat model', async () => {
    const spy = serveTags([{ name: 'pinned-copy:latest', remote_host: 'https://ollama.com:443' }]);
    setSetting('modelOverride.categorization', 'ollama:pinned-copy');
    const server = await startWithModel('openai', 'gpt-4.1');
    try {
      for (let i = 0; i < 50 && isModelLocal('ollama:pinned-copy', LOOPBACK); i++) await Bun.sleep(5);
      expect(isModelLocal('ollama:pinned-copy', LOOPBACK)).toBe(false);
    } finally {
      setSetting('modelOverride.categorization', undefined);
      stop(server);
      spy.mockRestore();
    }
  });

  async function serverModelLocal(server: Awaited<ReturnType<typeof startWithModel>>) {
    const base = `http://localhost:${server.port}`;
    const res = await fetch(`${base}/api/config/local-chat`, { headers: { Origin: base, 'Sec-Fetch-Site': 'same-origin' } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { serverModelLocal?: unknown }).serverModelLocal;
  }

  test('GET /api/config/local-chat re-reads /api/tags, so a cloud copy picked after the dashboard started is not local', async () => {
    const tags: object[] = [{ name: 'qwen3:8b' }];
    const spy = serveTags(tags);
    const server = await startWithModel('ollama', 'ollama:qwen3:8b');
    try {
      expect(await serverModelLocal(server)).toBe(true);
      tags.push({ name: 'mine:latest', remote_model: 'gpt-oss:120b', remote_host: CLOUD_HOST });
      setSetting('modelId', 'ollama:mine');
      expect(await serverModelLocal(server)).toBe(false);
    } finally {
      stop(server);
      spy.mockRestore();
    }
  });

  test('GET /api/config/local-chat says not local while Ollama is down, and local once it is up', async () => {
    let up = false;
    const spy = fakeOllama(async () => {
      if (!up) throw new Error('ECONNREFUSED');
      return Response.json({ models: [{ name: 'qwen3:8b' }] });
    });
    const server = await startWithModel('ollama', 'ollama:qwen3:8b');
    try {
      expect(await serverModelLocal(server)).toBe(false);
      up = true;
      expect(await serverModelLocal(server)).toBe(true);
    } finally {
      stop(server);
      spy.mockRestore();
    }
  });

  test('GET /api/config/local-chat sends no /api/tags request for an Ollama on another machine, which is never local', async () => {
    const spy = serveTags([]);
    const saved = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = 'http://192.168.1.20:11434';
    const server = await startWithModel('ollama', 'ollama:qwen3:8b');
    try {
      expect(await serverModelLocal(server)).toBe(false);
      expect(spy.mock.calls.filter(([input]) => String(input).endsWith('/api/tags'))).toEqual([]);
    } finally {
      stop(server);
      spy.mockRestore();
      if (saved === undefined) delete process.env.OLLAMA_BASE_URL;
      else process.env.OLLAMA_BASE_URL = saved;
    }
  });

  test('a dashboard with no Ollama model configured sends no /api/tags request when it starts', async () => {
    const spy = serveTags([]);
    const server = await startWithModel('openai', 'gpt-4.1');
    try {
      await Bun.sleep(50);
      expect(spy.mock.calls.filter(([input]) => String(input).endsWith('/api/tags'))).toEqual([]);
    } finally {
      stop(server);
      spy.mockRestore();
    }
  });
});
