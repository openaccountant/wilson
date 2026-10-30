import { useEffect, useRef } from 'react';
import { bindPageHandlers, getPageRegistry, type PageToolHandler } from '@webmcp-registry';
import type { TabId } from '@webmcp-session';

/**
 * A tab registers the handlers of its page tools while it is mounted. The in-page bridge owns `registerTool`: a tab's
 * tools are registered on every tab, and a call made while another tab shows opens this one first and waits for these
 * handlers; the server has already authorized the call before a handler runs. When the tab unmounts, the one
 * AbortController made for this mount aborts and the handlers disappear from the registry (a late call then finds none).
 *
 * `handlers` may be a new object every render: the registered wrapper calls the latest one, so a handler always sees
 * current state without re-registering (which would make the tool flicker).
 */
export function useWebMcpPageTools(tab: TabId, handlers: Record<string, PageToolHandler>): void {
  const latest = useRef(handlers);
  latest.current = handlers;
  const names = Object.keys(handlers).sort().join(',');

  useEffect(() => {
    const registry = getPageRegistry(window as unknown as Parameters<typeof getPageRegistry>[0]);
    return bindPageHandlers(registry, tab, names.split(','), () => latest.current);
  }, [tab, names]);
}
