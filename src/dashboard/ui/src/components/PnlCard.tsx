import { useApi } from '@/hooks/useApi';
import { useFilterParams } from '@/hooks/useFilterParams';
import { useAppState } from '@/state';
import { FilteredBadge } from '@/components/FilteredBadge';
import { money } from '@/format';
import type { PnlResponse } from '@/types';

/**
 * Income, expenses and net for the period, as a strip at the top of the Spending card (it used to be its own card
 * beside it). Laid out by the card's width, not the window's: three across when there is room, one per row when not,
 * so the figures never overlap in a narrow column.
 */
export function PnlStrip() {
  const params = useFilterParams();
  // /api/pnl honors the category filter (expense-only for that category).
  const { category } = useAppState();
  const { data, loading, offline } = useApi<PnlResponse>(`/api/pnl?${params}`, [params]);

  if (loading) {
    // key: React would otherwise reuse the skeleton's <div> as the loaded row; remounting keeps the swap clean.
    return (
      <div key="pnl-skeleton" className="@container mb-3">
        <div className="h-[104px] @sm:h-[48px] animate-pulse bg-border-muted rounded" />
      </div>
    );
  }

  // Mirror unavailable or never seeded: leave the strip out rather than rendering zeros.
  if (offline && !data) return null;

  const income = data?.totalIncome ?? 0;
  const expenses = data?.totalExpenses ?? 0;
  const net = data?.netProfitLoss ?? 0;

  return (
    <div className="@container mb-3 pb-3 border-b border-border" data-testid="pnl-strip">
      <div className="flex items-center justify-between gap-2 mb-1">
        <h3 className="text-xs text-text-secondary uppercase tracking-wide m-0">Profit &amp; Loss</h3>
        <FilteredBadge category={category} />
      </div>
      <dl className="grid grid-cols-1 @sm:grid-cols-3 gap-1 @sm:gap-3 m-0">
        <div className="flex items-baseline justify-between gap-3 @sm:block min-w-0">
          <dt className="text-xs text-text-muted">Income</dt>
          <dd className="m-0 text-lg font-bold font-mono tabular-nums text-green truncate">{money(Math.abs(income))}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-3 @sm:block min-w-0">
          <dt className="text-xs text-text-muted">Expenses</dt>
          <dd className="m-0 text-lg font-bold font-mono tabular-nums text-red truncate">{money(Math.abs(expenses))}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-3 @sm:block min-w-0">
          <dt className="text-xs text-text-muted">Net</dt>
          <dd className={`m-0 text-lg font-bold font-mono tabular-nums truncate ${net >= 0 ? 'text-green' : 'text-red'}`}>
            {net > 0 ? '+' : ''}
            {money(net)}
          </dd>
        </div>
      </dl>
    </div>
  );
}
