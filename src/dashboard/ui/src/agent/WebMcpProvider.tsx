import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { bindPageHandlers, getPageRegistry, type PageToolHandler } from '@webmcp-registry';
import type { TabId } from '@webmcp-session';
import { availableToolsFor, buildPageContext, navigateRefusalResult, parseTab, settleWithin, tabRefusalResult, toolTabsFor, waitForActiveTab, type PageContextContribution } from '@webmcp-page-tools';
import { useAppState } from '@/state';
import { useApi } from '@/hooks/useApi';
import { armPageGuard } from '@/agent/agentGuard';
import type { CategoryRow } from '@/types';

/**
 * Registers the dashboard's global page tools (`open_tab`, `get_page_context`) for the life of the app, and tells
 * the page registry which tab is showing. The in-page bridge owns `registerTool` and the authorization (grant, policy,
 * kill switch, rate limit, audit all happen on the server before a handler runs); this component only owns what the
 * tools DO to the page, and the intent behind them.
 *
 * Rendered by App around `<main>`, inside the app state, so no context reaches above the tab content.
 */

interface WebMcpContextValue {
  /** A tab says what only it knows (its search text, a selected row, how many rows it lists). `null` withdraws it. */
  publish(tab: TabId, contribution: PageContextContribution | null): void;
}

const WebMcpContext = createContext<WebMcpContextValue | null>(null);

function registryOf() {
  return getPageRegistry(window as unknown as Parameters<typeof getPageRegistry>[0]);
}

const NAVIGATE_TIMEOUT_MS = 1000;

export function WebMcpProvider({ activeTab, onNavigate, children }: { activeTab: TabId; onNavigate: (tab: TabId) => void; children: ReactNode }) {
  const app = useAppState();
  const appRef = useRef(app);
  appRef.current = app;
  // Category rows tell a system name from a custom one (an agent may have created the custom one): get_page_context only
  // echoes a category filter through the same label rules as every other category an agent reads.
  const { data: categoryRows } = useApi<CategoryRow[]>('/api/categories');
  const categoriesRef = useRef<CategoryRow[]>([]);
  categoriesRef.current = categoryRows ?? [];
  const tabRef = useRef(activeTab);
  tabRef.current = activeTab;
  const navigateRef = useRef(onNavigate);
  navigateRef.current = onNavigate;
  const contributions = useRef(new Map<TabId, PageContextContribution>());

  // The tab now showing. The bridge reconciles on this (a form's stand-in gives way to the form while its tab shows).
  useEffect(() => {
    registryOf().setActiveTab(activeTab);
  }, [activeTab]);

  /**
   * Open `tab` the way `open_tab` does, for `open_tab` itself and for a call to a tab's tool made from another tab (the
   * bridge's auto-open). Settings is off limits both ways: never pull the user out of it (their edits would be lost),
   * never into it. A refusal is a RESULT ({ error: { code, message } }), never thrown, and nothing moves.
   */
  const navigateTo = useCallback(async (tab: TabId, signal: AbortSignal) => {
    const registry = registryOf();
    const refusal = navigateRefusalResult(registry.activeTab(), tab);
    if (refusal) return refusal;
    if (registry.activeTab() !== tab) {
      // The same route a click takes (hash, then state). Wait until the tab really shows, then until the bridge has
      // swapped the registered tools (a form's stand-in for the form), so what the agent reads next is true.
      // Guard before the switch too, so the new tab never renders with live buttons under the pointer (T16).
      armPageGuard();
      navigateRef.current(tab);
      await waitForActiveTab(registry, tab, signal, NAVIGATE_TIMEOUT_MS);
      // Bounded too: a registration that never settles must not leave this call hanging.
      await settleWithin(registry.whenSettled?.(), NAVIGATE_TIMEOUT_MS);
      // The new tab is now under the pointer: its human action buttons stay off for a moment (T16).
      armPageGuard();
    }
    return undefined;
  }, []);

  // The bridge's auto-open goes through the same function, so a tab's tool called from elsewhere moves the screen
  // exactly like open_tab (and is refused exactly like it).
  useEffect(() => {
    const registry = registryOf();
    registry.navigate = (tab, signal) => {
      const parsed = parseTab(tab);
      if (!parsed) return Promise.resolve(tabRefusalResult(tab));
      return navigateTo(parsed, signal);
    };
    registry.navigateRefusal = (tab) => (parseTab(tab) ? navigateRefusalResult(registry.activeTab(), tab) : tabRefusalResult(tab));
    return () => {
      registry.navigate = undefined;
      registry.navigateRefusal = undefined;
    };
  }, [navigateTo]);

  const handlers = useMemo<Record<string, PageToolHandler>>(
    () => ({
      open_tab: async (args, { signal }) => {
        // Refusals are RESULTS ({ error: { code, message } }), never thrown: Chrome 154 hides a thrown message from the agent.
        const tab = parseTab(args.tab);
        if (!tab) return tabRefusalResult(args.tab);
        const refusal = await navigateTo(tab, signal);
        if (refusal) return refusal;
        const registry = registryOf();
        // Every granted tool, wherever it belongs; `toolTabs` names the tab of the ones that open another tab when called.
        const toolTabs = toolTabsFor(registry, tab);
        return { tab, tools: availableToolsFor(registry, tab), ...(Object.keys(toolTabs).length > 0 ? { toolTabs } : {}) };
      },
      get_page_context: async () => {
        const { dateRange, accountId, category, entityId } = appRef.current;
        const tab = tabRef.current;
        return buildPageContext({ tab, dateRange, accountId, category, entityId, categories: categoriesRef.current, contribution: contributions.current.get(tab) });
      },
    }),
    [navigateTo]
  );

  // App lifetime: one AbortController, aborted on unmount (and by React's dev double-mount).
  useEffect(() => bindPageHandlers(registryOf(), 'global', Object.keys(handlers), () => handlers), [handlers]);

  const publish = useCallback((tab: TabId, contribution: PageContextContribution | null) => {
    if (contribution) contributions.current.set(tab, contribution);
    else contributions.current.delete(tab);
  }, []);
  const value = useMemo(() => ({ publish }), [publish]);

  return <WebMcpContext.Provider value={value}>{children}</WebMcpContext.Provider>;
}

/**
 * A tab publishes what only it knows, for `get_page_context`: its own filters, the selected row, how many rows it lists.
 * Ids, counts and filter values: never a description or an amount. Withdrawn when the tab unmounts. A no-op outside
 * the provider.
 */
export function usePageContext(tab: TabId, contribution: PageContextContribution): void {
  const ctx = useContext(WebMcpContext);
  const key = JSON.stringify(contribution);
  useEffect(() => {
    ctx?.publish(tab, JSON.parse(key) as PageContextContribution);
    return () => ctx?.publish(tab, null);
  }, [ctx, tab, key]);
}
