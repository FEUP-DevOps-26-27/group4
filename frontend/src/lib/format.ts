const DATE_KEY = /(^|_)(at|date|time|starts?|ends?|issued|created|updated|paid|due)($|_)|At$|Date$/i;
const MONEY_KEY = /price|amount|total|cost|fee|balance/i;

export function humanizeKey(k: string) {
  const s = k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}([T ][\d:.]+)?(Z|[+-]\d{2}:?\d{2})?$/.test(v) && !isNaN(Date.parse(v));
}

export function formatDate(v: string | number | Date, opts: { time?: boolean } = { time: true }) {
  const d = new Date(v);
  return d.toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    ...(opts.time ? { hour: '2-digit', minute: '2-digit' } : {}),
  });
}

export function formatMoney(n: number, currency = 'EUR') {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: n % 1 ? 2 : 0 }).format(n);
  } catch {
    return `${n} ${currency}`;
  }
}

export function relativeTime(v: string | number | Date) {
  const diff = new Date(v).getTime() - Date.now();
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (abs < 3.6e6) return rtf.format(Math.round(diff / 6e4), 'minute');
  if (abs < 8.64e7) return rtf.format(Math.round(diff / 3.6e6), 'hour');
  if (abs < 2.6e9) return rtf.format(Math.round(diff / 8.64e7), 'day');
  return rtf.format(Math.round(diff / 2.6e9), 'month');
}

/** Short display for a value of unknown shape, guided by its key. */
export function formatValue(key: string, v: unknown, row?: Record<string, unknown>): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number' && MONEY_KEY.test(key)) return formatMoney(v, typeof row?.currency === 'string' ? row.currency : 'EUR');
  if (isIsoDate(v) && (DATE_KEY.test(key) || v.includes('T'))) return formatDate(v);
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' ? summarize(x) : String(x))).join(', ');
  if (typeof v === 'object') return summarize(v);
  return String(v);
}

function summarize(o: unknown): string {
  if (!o || typeof o !== 'object') return String(o);
  const r = o as Record<string, unknown>;
  const label = r.name ?? r.title ?? r.label ?? r.id;
  return label !== undefined ? String(label) : JSON.stringify(o);
}

export function shortId(id: string) {
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}
