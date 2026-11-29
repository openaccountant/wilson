import { useMemo, useState } from 'react';
import {
  AreaChart,
  Area,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  CartesianGrid,
} from 'recharts';
import { useApi } from '@/hooks/useApi';
import { ChartCard } from '@/charts/ChartCard';
import { ChartTooltip } from '@/charts/ChartTooltip';
import { chartTokens } from '@/charts/tokens';
import { Dialog } from '@/components/Dialog';
import { NewAccountForm } from '@/components/NewAccountForm';
import { formatDate, money, moneyCompact } from '@/format';
import { OfflineUnavailable } from '@/components/OfflineUnavailable';
import { accountsListState, addAccountEntry, netWorthCards } from '@/lib/accountCreate';
import type { WriteAuthStatus } from '@/lib/transactionEditing';
import { invalidateMentionSources } from '@/hooks/useMentionSources';
import type { Account, NetWorthResponse, NetWorthTrendPoint } from '@/types';

/** Display names keyed by the trend point's dataKey. */
const SERIES_NAMES: Record<string, string> = {
  netWorth: 'Net worth',
  totalAssets: 'Assets',
  totalLiabilities: 'Liabilities',
};

function StatCard({
  label,
  value,
  color,
}: {
  label: string;
  value: number | null;
  color: 'green' | 'red' | 'auto';
}) {
  const resolved = color === 'auto' ? ((value ?? 0) >= 0 ? 'green' : 'red') : color;
  const hex = resolved === 'green' ? '#22c55e' : '#ef4444';

  return (
    <div className="bg-surface-raised border border-border rounded-lg p-4">
      <div className="text-xs text-text-muted uppercase tracking-wide">{label}</div>
      {value === null ? (
        // Unknown, not zero (NN-09): the net-worth request failed.
        <div className="text-2xl font-bold font-mono mt-1 text-text-muted" aria-label={`${label} unknown`}>
          —
        </div>
      ) : (
        <div className="text-2xl font-bold font-mono tabular-nums mt-1" style={{ color: hex }}>
          {money(value)}
        </div>
      )}
    </div>
  );
}

function NetWorthChart({ data, loading }: { data: NetWorthTrendPoint[]; loading: boolean }) {
  const t = chartTokens();
  const first = data[0];
  const last = data[data.length - 1];
  const change = first && last ? last.netWorth - first.netWorth : 0;
  const takeaway =
    first && last && data.length > 1
      ? `Net worth ${change >= 0 ? 'up' : 'down'} ${money(Math.abs(change))} since ${formatDate(first.date)}, now ${money(last.netWorth)}.`
      : undefined;
  return (
    <ChartCard
      title="Net Worth Trend"
      takeaway={takeaway}
      loading={loading}
      hasData={data.length > 0}
      height={240}
      table={{
        columns: [
          { label: 'Date' },
          { label: 'Assets', numeric: true },
          { label: 'Liabilities', numeric: true },
          { label: 'Net worth', numeric: true },
        ],
        rows: data.map((p) => [p.date, money(p.totalAssets), money(p.totalLiabilities), money(p.netWorth)]),
      }}
    >
      <div className="h-[240px]">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={data}>
            <defs>
              <linearGradient id="nwFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={t.green} stopOpacity={0.25} />
                <stop offset="100%" stopColor={t.green} stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke={t.chartGrid} vertical={false} />
            <XAxis
              dataKey="date"
              tick={{ fill: t.chartAxis, fontSize: 11 }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              tick={{ fill: t.chartAxis, fontSize: 11 }}
              axisLine={false}
              tickLine={false}
              tickFormatter={(v: number) => moneyCompact(v)}
              width={60}
            />
            <Tooltip
              content={<ChartTooltip nameFor={(dataKey, name) => SERIES_NAMES[dataKey] ?? name} />}
            />
            <Area
              type="monotone"
              dataKey="netWorth"
              stroke={t.green}
              strokeWidth={2}
              fill="url(#nwFill)"
              dot={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </ChartCard>
  );
}

function AccountCard({ account }: { account: Account }) {
  // Liabilities are stored as positive amounts owed, so a positive balance is bad.
  const isGood = account.account_type === 'liability'
    ? account.current_balance <= 0
    : account.current_balance >= 0;

  return (
    <div className="bg-surface-raised border border-border rounded-lg p-4 flex items-center justify-between">
      <div>
        <div className="text-sm text-text font-medium">{account.name}</div>
        {account.institution && (
          <div className="text-xs text-text-muted mt-0.5">{account.institution}</div>
        )}
      </div>
      <div className={`text-sm font-bold font-mono tabular-nums ${isGood ? 'text-green' : 'text-red'}`}>
        {money(account.current_balance)}
      </div>
    </div>
  );
}

/** The "Add account" button (#199). Disabled with a tooltip for a viewer, like the Transactions tab's Import (#190). */
function AddAccountButton({ auth, onClick }: { auth: WriteAuthStatus | null; onClick: () => void }) {
  const entry = addAccountEntry(auth);
  return (
    // The tooltip sits on a wrapper: some browsers show no title on a disabled button.
    <span title={entry.title}>
      <button
        type="button"
        onClick={onClick}
        disabled={entry.disabled}
        aria-label={entry.title ? `${entry.label}. ${entry.title}` : undefined}
        className="bg-green-700 hover:bg-green-600 disabled:bg-surface-raised disabled:text-text-muted disabled:cursor-not-allowed text-white text-sm font-medium px-3 py-2 rounded-lg transition-colors cursor-pointer border-none"
      >
        {entry.label}
      </button>
    </span>
  );
}

export function AccountsTab() {
  const { data: netWorth, loading: nwLoading, error: nwError, refetch: refetchNetWorth } = useApi<NetWorthResponse>('/api/net-worth');
  const { data: trend, loading: trendLoading } = useApi<NetWorthTrendPoint[]>(
    '/api/net-worth/trend?months=12',
  );
  const {
    data: accounts,
    loading: acctLoading,
    offline: acctOffline,
    refetch: refetchAccounts,
  } = useApi<Account[]>('/api/accounts');
  // Write controls follow the role (NN-04): a viewer sees "Add account" disabled; the server refuses them anyway.
  const { data: authStatus } = useApi<WriteAuthStatus>('/api/auth/status');
  const [addOpen, setAddOpen] = useState(false);

  function handleCreated() {
    setAddOpen(false);
    refetchAccounts();
    refetchNetWorth();
    invalidateMentionSources();
  }

  const grouped = useMemo(() => {
    if (!accounts) return {};
    const groups: Record<string, Account[]> = {};
    for (const acct of accounts) {
      const key = acct.account_type;
      if (!groups[key]) groups[key] = [];
      groups[key].push(acct);
    }
    return groups;
  }, [accounts]);

  const listState = accountsListState(accounts, acctOffline);
  const cards = netWorthCards(netWorth);

  // Skeleton on first load only, so refetching after "Add account" doesn't blank the tab.
  const loading = (nwLoading && !netWorth) || (trendLoading && !trend) || (acctLoading && !accounts);

  if (loading) {
    return (
      <div className="flex-1 overflow-y-auto p-3 sm:p-6 space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
          {[0, 1, 2].map((i) => (
            <div key={i} className="bg-surface-raised border border-border rounded-lg p-4">
              <div className="h-[48px] animate-pulse bg-border-muted rounded" />
            </div>
          ))}
        </div>
        <div className="bg-surface-raised border border-border rounded-lg p-4">
          <div className="h-[240px] animate-pulse bg-border-muted rounded" />
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto p-3 sm:p-6 space-y-4">
      {/* Stat cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        <StatCard label="Total Assets" value={cards.totalAssets} color="green" />
        <StatCard label="Total Liabilities" value={cards.totalLiabilities} color="red" />
        <StatCard label="Net Worth" value={cards.netWorth} color="auto" />
      </div>
      {!netWorth && nwError && (
        <p className="text-sm text-text-muted m-0" data-testid="net-worth-load-error">
          Couldn't load your totals.{' '}
          <button type="button" onClick={refetchNetWorth} className="text-xs text-green hover:underline min-h-6 min-w-6">
            Retry
          </button>
        </p>
      )}

      {/* Net worth trend chart */}
      {trend && trend.length > 0 && <NetWorthChart data={trend} loading={trendLoading} />}

      {/* Accounts grouped by type */}
      {listState === 'offline' ? (
        <OfflineUnavailable title="Accounts" />
      ) : listState === 'error' ? (
        // Request failed: the accounts are unknown, not absent, so no "No accounts yet" and no Add button (NN-09).
        <div className="bg-surface-raised border border-border rounded-lg p-4" data-testid="accounts-load-error">
          <h3 className="text-xs text-text-secondary uppercase tracking-wide mb-2">Accounts</h3>
          <p className="text-sm text-text-muted m-0">Couldn't load your accounts.</p>
          <button type="button" onClick={refetchAccounts} className="inline-block text-xs text-green hover:underline mt-2 min-h-6 min-w-6">
            Retry
          </button>
        </div>
      ) : listState === 'list' ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-text">Accounts</h2>
            <AddAccountButton auth={authStatus} onClick={() => setAddOpen(true)} />
          </div>
          {Object.entries(grouped).map(([type, accts]) => (
            <div key={type}>
              <h3 className="text-xs text-text-secondary uppercase tracking-wide mb-2">{type}</h3>
              <div className="space-y-2">
                {accts.map((acct) => (
                  <AccountCard key={acct.id} account={acct} />
                ))}
              </div>
            </div>
          ))}
        </>
      ) : (
        <div className="bg-surface-raised border border-border rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-text">No accounts yet.</p>
            <p className="text-xs text-text-muted mt-0.5">
              Add the accounts you import statements for, so transactions can be assigned to them.
            </p>
          </div>
          <AddAccountButton auth={authStatus} onClick={() => setAddOpen(true)} />
        </div>
      )}

      <Dialog open={addOpen} onClose={() => setAddOpen(false)} title="Add account">
        {addOpen && <NewAccountForm onCreated={handleCreated} onCancel={() => setAddOpen(false)} />}
      </Dialog>
    </div>
  );
}
