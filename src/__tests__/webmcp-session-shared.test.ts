import { describe, expect, test } from 'bun:test';
import { agentSessionId, WILSON_MCP_SESSION_KEY, type SessionIdStorage } from '../dashboard/webmcp-session.js';

/**
 * Grants belong to the browser, not the tab: every Wilson tab (and a window an agent opens itself) reads the same
 * agent-session id from localStorage, so a grant made once is live in all of them.
 */

function memory(): SessionIdStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

const blocked: SessionIdStorage = {
  getItem: () => { throw new Error('blocked'); },
  setItem: () => { throw new Error('blocked'); },
};

describe('agentSessionId', () => {
  test('two tabs sharing localStorage get the same id', () => {
    const local = memory();
    let n = 0;
    const tabA = agentSessionId([local, memory()], () => `id-${++n}`);
    const tabB = agentSessionId([local, memory()], () => `id-${++n}`);
    expect(tabA).toBe('id-1');
    expect(tabB).toBe(tabA);
    expect(local.data.get(WILSON_MCP_SESSION_KEY)).toBe('id-1');
  });

  test('falls back to the tab’s sessionStorage when localStorage is blocked', () => {
    const session = memory();
    expect(agentSessionId([blocked, session], () => 'tab-only')).toBe('tab-only');
    expect(session.data.get(WILSON_MCP_SESSION_KEY)).toBe('tab-only');
  });

  test('a fresh id when no storage works', () => {
    expect(agentSessionId([blocked, undefined], () => 'fresh')).toBe('fresh');
  });
});
