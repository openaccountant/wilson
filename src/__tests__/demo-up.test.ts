import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEMO_MODEL,
  existingSandbox,
  loginLines,
  ollamaVerdict,
  parseDemoArgs,
  renderWalkthrough,
  uiBuildNeeded,
  warmupVerdict,
} from '../sandbox/demo-preflight.js';

// `bun run demo:up` preflight decisions (src/sandbox/demo-preflight.ts).

// Same shape as scripts/sandbox/users.ts (outside tsc's rootDir, so not imported here).
const SANDBOX_USERS = {
  admin: { username: 'sandbox-admin', password: 'sandbox-only-not-a-secret' },
  viewer: { username: 'sandbox-viewer', password: 'sandbox-only-not-a-secret' },
};

describe('parseDemoArgs', () => {
  test('defaults: name demo, no auth, free port, no forced rebuild', () => {
    expect(parseDemoArgs([])).toEqual({ name: 'demo', auth: false, port: undefined, rebuild: false });
  });
  test('reads every flag', () => {
    expect(parseDemoArgs(['--auth', '--name', 'workshop-1', '--port', '4100', '--rebuild'])).toEqual({
      name: 'workshop-1', auth: true, port: 4100, rebuild: true,
    });
  });
  test('refuses names that could leave the sandbox root, bad ports and unknown flags', () => {
    expect(() => parseDemoArgs(['--name', '../x'])).toThrow(/bad --name/);
    expect(() => parseDemoArgs(['--name'])).toThrow(/needs a value/);
    expect(() => parseDemoArgs(['--port', '0'])).toThrow(/bad --port/);
    expect(() => parseDemoArgs(['--port', '70000'])).toThrow(/bad --port/);
    expect(() => parseDemoArgs(['--cloud'])).toThrow(/unknown option/);
  });
});

describe('ollamaVerdict', () => {
  const base = 'http://localhost:11434';
  test('Ollama not answering: say how to start it', () => {
    const v = ollamaVerdict(null, base);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.message).toContain('ollama serve');
  });
  test('model missing: print the exact pull line, never pull it', () => {
    const v = ollamaVerdict({ models: [{ name: 'gemma4:12b' }, { name: 'granite4.1:3b-cloud' }] }, base);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.message).toContain(`ollama pull ${DEMO_MODEL}`);
    expect(ollamaVerdict({}, base).ok).toBe(false);
    expect(ollamaVerdict({ models: 'nope' }, base).ok).toBe(false);
  });
  test('model present: go', () => {
    expect(ollamaVerdict({ models: [{ name: 'gemma4:12b' }, { name: DEMO_MODEL }] }, base)).toEqual({ ok: true });
    expect(ollamaVerdict({ models: [{ model: DEMO_MODEL }] }, base)).toEqual({ ok: true });
  });
  test('the demo model is local, never a :cloud tag', () => {
    expect(DEMO_MODEL).not.toMatch(/cloud/);
  });
});

describe('uiBuildNeeded', () => {
  test('missing output, newer sources or --rebuild build; otherwise skip', () => {
    expect(uiBuildNeeded([null, 5, 5], 1, false).build).toBe(true);
    expect(uiBuildNeeded([10, 4, 10], 5, false).build).toBe(true);
    expect(uiBuildNeeded([10, 10, 10], 5, false)).toEqual({ build: false, why: 'the UI build is up to date' });
    expect(uiBuildNeeded([10, 10, 10], 5, true).build).toBe(true);
  });
});

describe('existingSandbox (never clobber)', () => {
  test('nothing there: go', () => {
    expect(existingSandbox(null, () => true, 'demo')).toEqual({ ok: true });
  });
  test('running: refuse and point at it', () => {
    const v = existingSandbox({ pid: 42, base: 'http://localhost:5000' }, () => true, 'demo');
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.message).toContain('already running at http://localhost:5000');
      expect(v.message).toContain('bun run demo:down');
    }
  });
  test('left on disk but stopped: refuse too, with the right --name', () => {
    const v = existingSandbox({ pid: 42 }, () => false, 'ws2');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.message).toContain('bun run demo:down --name ws2');
  });
});

describe('warmupVerdict (NN-09)', () => {
  test('passes only when the answer states the seeded dining total', () => {
    expect(warmupVerdict('You spent **$154.32** on Dining in October 2026.', 154.32)).toEqual({ ok: true });
    expect(warmupVerdict('You spent $1,154.30 on dining.', 1154.3)).toEqual({ ok: true });
    expect(warmupVerdict('You spent **$2,666.19** on groceries this month.', 154.32).ok).toBe(false);
    expect(warmupVerdict('I could not find that.', 154.32).ok).toBe(false);
  });
});

describe('walkthrough', () => {
  const doc = readFileSync(join(import.meta.dir, '../../docs/demo-walkthrough.md'), 'utf8');
  test('covers every step the demo promises, in about ten steps', () => {
    const steps = doc.match(/^\s*\d+\. \*\*/gm) ?? [];
    expect(steps.length).toBeGreaterThanOrEqual(9);
    expect(steps.length).toBeLessThanOrEqual(12);
    for (const must of ['e2e/fixtures/fake-statement.csv', 'Review', 'Chat', 'Approve', 'Agent access', 'sandbox-viewer', '390', 'demo:down']) {
      expect(doc).toContain(must);
    }
  });
  test('the printed copy carries this sandbox URL; logins only with auth', () => {
    expect(renderWalkthrough(doc, 'http://localhost:4100')).toContain('Open http://localhost:4100');
    expect(renderWalkthrough(doc, 'http://localhost:4100')).not.toContain('localhost:PORT');
    expect(loginLines(true, SANDBOX_USERS).join('\n')).toContain('sandbox-viewer');
    expect(loginLines(false, SANDBOX_USERS).join('\n')).not.toContain('sandbox-only-not-a-secret');
  });
});
