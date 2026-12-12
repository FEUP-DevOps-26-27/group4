import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Braces, RefreshCw, Table2 } from 'lucide-react';
import { formatValue, humanizeKey, isIsoDate } from '../lib/format';
import { asList, useApi } from '../lib/useApi';
import { Stars } from '../pages/EventsPage';
import { Badge, Button, Card, CopyButton, Drawer, EmptyState, ErrorState, JsonView, Skeleton, StatusBadge, cx } from './ui';

type Row = Record<string, unknown>;

export interface ResourceConfig {
  path: string;
  owner: string;
  emptyTitle: string;
  emptyText?: ReactNode;
  emptyAction?: ReactNode;
  /** Per-row action buttons, e.g. "Pay" on an unpaid invoice. */
  actions?: (row: Row, reload: () => void) => ReactNode;
  /** Bump to force a refetch from outside (e.g. after creating something). */
  version?: number;
}

const ID_KEY = /(^id$|_id$|Id$|^uuid$)/;
const TITLE_KEYS = ['title', 'name', 'event_title', 'event_name', 'description', 'comment'];

function pickColumns(rows: Row[]): string[] {
  const keys = new Map<string, number>();
  rows.slice(0, 25).forEach((r) => Object.entries(r).forEach(([k, v]) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v) && v.some((x) => typeof x === 'object')) return;
    if (typeof v === 'object' && !Array.isArray(v) && !('name' in (v as Row)) && !('title' in (v as Row))) return;
    keys.set(k, (keys.get(k) ?? 0) + 1);
  }));
  const score = (k: string) => {
    const sample = rows.find((r) => r[k] !== undefined)?.[k];
    if (TITLE_KEYS.includes(k)) return 0 + TITLE_KEYS.indexOf(k) / 10;
    if (k === 'status' || k === 'state') return 3;
    if (k === 'rating') return 1;
    if (isIsoDate(sample)) return 2;
    if (/amount|total|price|cost|quantity|seat|city|capacity|method/i.test(k)) return 4;
    if (ID_KEY.test(k)) return 9;
    return 5;
  };
  const sorted = [...keys.keys()].sort((a, b) => score(a) - score(b));
  // Prefer one title column, then the most informative non-id columns; fall back to an id.
  const titles = sorted.filter((k) => TITLE_KEYS.includes(k)).slice(0, 1);
  const rest = sorted.filter((k) => !TITLE_KEYS.includes(k) && !ID_KEY.test(k) && k !== 'currency' && !/^(user|author|manager|promoter)_id$/.test(k));
  const cols = [...titles, ...rest].slice(0, 6);
  if (cols.length < 2) cols.push(...sorted.filter((k) => ID_KEY.test(k)).slice(0, 2 - cols.length));
  return cols;
}

function Cell({ k, v, row }: { k: string; v: unknown; row: Row }) {
  if ((k === 'status' || k === 'state') && typeof v === 'string') return <StatusBadge value={v} />;
  if (k === 'rating' && typeof v === 'number') return <Stars value={v} />;
  const text = formatValue(k, v, row);
  return <span className={cx(ID_KEY.test(k) && 'font-mono text-xs text-ink-500')}>{text}</span>;
}

export function ResourceView({ path, owner, emptyTitle, emptyText, emptyAction, actions, version = 0 }: ResourceConfig) {
  const { data, error, loading, reload } = useApi<unknown>(path);
  const [mode, setMode] = useState<'table' | 'json'>('table');
  const [open, setOpen] = useState<Row | null>(null);
  const firstVersion = useRef(version);
  useEffect(() => {
    if (version !== firstVersion.current) reload();
  }, [version, reload]);

  const rows = useMemo(() => asList(data), [data]);
  const cols = useMemo(() => (rows ? pickColumns(rows) : []), [rows]);

  const header = (
    <div className="flex items-center justify-between gap-3 border-b border-ink-100 px-5 py-3">
      <div className="flex min-w-0 items-center gap-2">
        <Badge>{owner}</Badge>
        <code className="truncate font-mono text-xs text-ink-500">GET {path}</code>
      </div>
      <div className="flex items-center gap-1">
        <button onClick={() => setMode(mode === 'table' ? 'json' : 'table')} className="rounded-md p-1.5 text-ink-400 hover:bg-ink-100 hover:text-ink-700" aria-label={mode === 'table' ? 'Show raw JSON' : 'Show table'} title={mode === 'table' ? 'Raw JSON' : 'Table'}>
          {mode === 'table' ? <Braces className="size-4" /> : <Table2 className="size-4" />}
        </button>
        <button onClick={reload} className="rounded-md p-1.5 text-ink-400 hover:bg-ink-100 hover:text-ink-700" aria-label="Refresh" title="Refresh">
          <RefreshCw className={cx('size-4', loading && 'animate-spin')} />
        </button>
      </div>
    </div>
  );

  let body: ReactNode;
  if (loading && data === undefined) {
    body = <div className="space-y-3 p-5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div>;
  } else if (error) {
    body = <ErrorState error={error} owner={owner} onRetry={reload} />;
  } else if (mode === 'json' || rows === null) {
    body = (
      <div className="p-5">
        {rows === null && <p className="mb-3 text-sm text-ink-500">This endpoint returned a single object rather than a list:</p>}
        <JsonView value={data} className="max-h-[480px]" />
      </div>
    );
  } else if (rows.length === 0) {
    body = <EmptyState title={emptyTitle} action={emptyAction}>{emptyText}</EmptyState>;
  } else {
    body = (
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-ink-100 text-xs uppercase tracking-wider text-ink-500">
              {cols.map((c) => <th key={c} scope="col" className="whitespace-nowrap px-5 py-3 font-semibold">{humanizeKey(c)}</th>)}
              {actions && <th className="px-5 py-3"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-100">
            {rows.map((r, i) => (
              <tr key={i} onClick={() => setOpen(r)} className="cursor-pointer transition-colors hover:bg-ink-25">
                {cols.map((c, ci) => (
                  <td key={c} className={cx('px-5 py-3.5 align-middle', ci === 0 ? 'max-w-xs font-medium text-ink-900' : 'whitespace-nowrap text-ink-600')}>
                    {ci === 0 ? (
                      <button className="line-clamp-2 text-left hover:underline focus-visible:underline" onClick={(e) => { e.stopPropagation(); setOpen(r); }}>
                        <Cell k={c} v={r[c]} row={r} />
                      </button>
                    ) : <Cell k={c} v={r[c]} row={r} />}
                  </td>
                ))}
                {actions && (
                  <td className="whitespace-nowrap px-5 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                    {actions(r, reload)}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <>
      <Card className="overflow-hidden">
        {header}
        {body}
      </Card>
      <RecordDrawer row={open} owner={owner} onClose={() => setOpen(null)} actions={open && actions ? actions(open, () => { reload(); setOpen(null); }) : null} />
    </>
  );
}

export function RecordDrawer({ row, owner, onClose, actions }: { row: Row | null; owner: string; onClose: () => void; actions?: ReactNode }) {
  const [raw, setRaw] = useState(false);
  if (!row) return null;
  const titleKey = TITLE_KEYS.find((k) => typeof row[k] === 'string');
  const idKey = Object.keys(row).find((k) => ID_KEY.test(k) && typeof row[k] === 'string');
  return (
    <Drawer
      open
      onClose={onClose}
      title={titleKey ? String(row[titleKey]) : 'Details'}
      subtitle={<span className="flex items-center gap-2">{owner}{idKey && <CopyButton value={String(row[idKey])} label="Copy ID" />}</span>}
      footer={actions ? <div className="flex justify-end gap-2">{actions}</div> : undefined}
    >
      <div className="mb-4 flex justify-end">
        <Button variant="ghost" size="sm" icon={<Braces className="size-4" />} onClick={() => setRaw((r) => !r)}>{raw ? 'Formatted' : 'Raw JSON'}</Button>
      </div>
      {raw ? (
        <JsonView value={row} />
      ) : (
        <dl className="divide-y divide-ink-100 rounded-xl ring-1 ring-ink-100">
          {Object.entries(row).map(([k, v]) => (
            <div key={k} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-4 px-4 py-3 text-sm">
              <dt className="text-ink-500">{humanizeKey(k)}</dt>
              <dd className="break-words font-medium text-ink-800">
                {v && typeof v === 'object' && !Array.isArray(v) ? <JsonView value={v} className="!p-2.5 text-[11px]" /> : <Cell k={k} v={v} row={row} />}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Drawer>
  );
}
