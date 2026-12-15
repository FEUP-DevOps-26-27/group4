import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { ScrollText, Search, X } from 'lucide-react';
import { api } from '../lib/api';
import { ACTION_INFO, describeDetails, logSource, type AuditCategory, type AuditEntry, type AuditPage } from '../lib/admin';
import { formatDate, relativeTime } from '../lib/format';
import { useApi } from '../lib/useApi';
import { Badge, Button, Card, EmptyState, ErrorState, PageHeader, Skeleton, Tabs, cx } from '../components/ui';

const TONES = {
  neutral: 'bg-ink-50 text-ink-700 ring-ink-200',
  good: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  warn: 'bg-amber-50 text-amber-800 ring-amber-200',
  bad: 'bg-rose-50 text-rose-700 ring-rose-200',
};

type Tab = 'all' | AuditCategory;

export function ActivityPage() {
  const [params, setParams] = useSearchParams();
  const user = params.get('user');
  const [tab, setTab] = useState<Tab>('all');
  const [failedOnly, setFailedOnly] = useState(false);
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [more, setMore] = useState<AuditEntry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>(null);

  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);

  const filters = useMemo(() => {
    const p = new URLSearchParams({ limit: '50' });
    if (failedOnly) p.set('action', 'auth.login_failed');
    else if (tab !== 'all') p.set('category', tab);
    if (user) p.set('user', user);
    if (query) p.set('q', query);
    return p;
  }, [tab, failedOnly, user, query]);
  const first = useApi<AuditPage>(`/admin/audit?${filters}`);

  // A new first page resets the "load more" pages.
  useEffect(() => {
    setMore([]);
    setMoreError(null);
    setNext(first.data?.next_before ?? null);
  }, [first.data]);

  async function loadMore() {
    if (next === null) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const p = new URLSearchParams(filters);
      p.set('before', String(next));
      const page = await api<AuditPage>('GET', `/admin/audit?${p}`);
      setMore((m) => [...m, ...page.items]);
      setNext(page.next_before);
    } catch (e) {
      setMoreError(e);
    } finally {
      setLoadingMore(false);
    }
  }

  const items = [...(first.data?.items ?? []), ...more];

  return (
    <>
      <PageHeader
        eyebrow="Admin · G4 Users"
        title="Activity log"
        description="Sign-ups, sign-ins, failed sign-in attempts, profile changes, every admin action, and the warnings and errors every service sends to the broker (System logs), newest first. Sign-in events are kept for 90 days, system logs for 7 days; admin actions are kept."
      />

      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-ink-100 p-4 lg:flex-row lg:items-center">
          <Tabs<Tab>
            value={failedOnly ? 'auth' : tab}
            onChange={(v) => { setTab(v); setFailedOnly(false); }}
            items={[
              { value: 'all', label: 'All' },
              { value: 'admin', label: 'Admin actions' },
              { value: 'auth', label: 'Sign-ins' },
              { value: 'account', label: 'Profile changes' },
              { value: 'system', label: 'From AWS' },
              { value: 'log', label: 'System logs' },
            ]}
          />
          <label className="flex items-center gap-2 text-sm text-ink-700">
            <input type="checkbox" checked={failedOnly} onChange={(e) => setFailedOnly(e.target.checked)} className="size-4 rounded border-ink-300 text-brand-600" />
            Failed sign-ins only
          </label>
          <label className="relative lg:ml-auto lg:w-72">
            <span className="sr-only">Filter by email or correlation ID</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Filter by email or correlation ID"
              maxLength={200}
              className="h-10 w-full rounded-lg bg-white pl-9 pr-3 text-sm ring-1 ring-ink-200 placeholder:text-ink-400 focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
          </label>
        </div>

        {user && (
          <div className="flex items-center justify-between gap-2 border-b border-ink-100 bg-brand-50/50 px-4 py-2 text-sm text-ink-700">
            <span>Showing one account: <code className="font-mono text-xs">{user}</code></span>
            <button onClick={() => { params.delete('user'); setParams(params); }} className="flex items-center gap-1 text-xs font-medium text-brand-700 hover:underline">
              <X className="size-3.5" /> Show everyone
            </button>
          </div>
        )}

        {first.error ? (
          <div className="p-6"><ErrorState error={first.error} owner="G4 Users" onRetry={first.reload} /></div>
        ) : !first.data ? (
          <div className="space-y-2 p-4">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-12" />)}</div>
        ) : items.length === 0 ? (
          <EmptyState icon={<ScrollText className="size-6" />} title="Nothing recorded">No events match these filters.</EmptyState>
        ) : (
          <div className={cx('overflow-x-auto transition-opacity', first.loading && 'opacity-60')}>
            <table className="w-full text-left text-sm">
              <thead className="bg-ink-25 text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <th className="px-4 py-2.5 font-medium">When</th>
                  <th className="px-4 py-2.5 font-medium">Event</th>
                  <th className="px-4 py-2.5 font-medium">Account</th>
                  <th className="hidden px-4 py-2.5 font-medium lg:table-cell">By</th>
                  <th className="hidden px-4 py-2.5 font-medium xl:table-cell">IP address</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {items.map((e) => {
                  const info = ACTION_INFO[e.action];
                  const detail = describeDetails(e);
                  const byOther = e.actor_id && e.actor_id !== e.target_id;
                  return (
                    <tr key={e.id} className="align-top">
                      <td className="whitespace-nowrap px-4 py-3 text-ink-500" title={formatDate(e.at)}>{relativeTime(e.at)}</td>
                      <td className="px-4 py-3">
                        <Badge tone={TONES[info?.tone ?? 'neutral']}>{info?.label ?? e.action}</Badge>
                        {detail && <p className="mt-1 text-xs text-ink-500">{detail}</p>}
                      </td>
                      <td className="px-4 py-3">
                        {e.target_id ? (
                          <Link to={`/admin/activity?user=${e.target_id}`} className="text-ink-800 hover:underline">{e.target_email}</Link>
                        ) : (
                          <span className="text-ink-800">{e.target_email ?? '—'}</span>
                        )}
                      </td>
                      <td className="hidden px-4 py-3 text-ink-600 lg:table-cell">
                        {e.action.startsWith('system.') ? 'AWS (make-admin.sh)' : e.action.startsWith('log.') ? logSource(e) ?? '—' : byOther ? e.actor_email : '—'}
                      </td>
                      <td className="hidden px-4 py-3 font-mono text-xs text-ink-500 xl:table-cell">{e.ip?.replace(/^::ffff:/, '') ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {(next !== null || !!moreError) && (
          <div className="flex flex-col items-center gap-2 border-t border-ink-100 p-4">
            {!!moreError && <p className="text-sm text-rose-700">Couldn’t load more. Try again.</p>}
            <Button variant="secondary" size="sm" onClick={loadMore} loading={loadingMore}>Load older events</Button>
          </div>
        )}
      </Card>
    </>
  );
}
