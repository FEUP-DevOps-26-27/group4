import { useEffect, useRef, useState } from 'react';
import { History, Lock, Send, Trash2, Unlock } from 'lucide-react';
import { rawRequest, currentToken, type Method, type RawResponse } from '../lib/api';
import { API_LABEL, IS_MOCK } from '../lib/config';
import { GATEWAY_DOMAINS, ownerOf } from '../lib/routes';
import { useAuth } from '../lib/auth';
import { Badge, Button, Card, CopyButton, HttpStatus, JsonView, PageHeader, cx } from '../components/ui';

const METHODS: Method[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const HISTORY_KEY = 'dcn-console-history';

interface Entry {
  method: Method;
  path: string;
  body: string;
  auth: boolean;
  status?: number;
  at: number;
}

const EXAMPLES: { label: string; method: Method; path: string; body?: unknown; auth?: boolean }[] = [
  { label: 'Search events (public)', method: 'GET', path: '/events?category=MUSIC&page=1&limit=5', auth: false },
  { label: 'My events (promoter)', method: 'GET', path: '/me/events?status=DRAFT' },
  { label: 'OIDC discovery', method: 'GET', path: '/.well-known/openid-configuration', auth: false },
  { label: 'My profile', method: 'GET', path: '/users/{me}' },
  { label: 'Rename myself', method: 'PATCH', path: '/users/{me}', body: { name: 'New Name' } },
  { label: 'My reservations', method: 'GET', path: '/reservations' },
  { label: 'Blocked route (404)', method: 'GET', path: '/internal/anything' },
];

export function ConsolePage() {
  const { claims } = useAuth();
  const [method, setMethod] = useState<Method>('GET');
  const [path, setPath] = useState('/events');
  const [body, setBody] = useState('');
  const [auth, setAuth] = useState(true);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<RawResponse | null>(null);
  const [history, setHistory] = useState<Entry[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
    } catch {
      return [];
    }
  });
  const ctrl = useRef<AbortController | null>(null);

  const hasBody = method !== 'GET' && method !== 'DELETE';
  let bodyError: string | null = null;
  if (hasBody && body.trim()) {
    try {
      JSON.parse(body);
    } catch (e) {
      bodyError = (e as Error).message;
    }
  }
  const resolvedPath = (path.startsWith('/') ? path : `/${path}`).replace('{me}', claims?.sub ?? '{me}');
  const owner = ownerOf(resolvedPath);

  async function send() {
    if (bodyError || busy) return;
    ctrl.current?.abort();
    ctrl.current = new AbortController();
    setBusy(true);
    try {
      const r = await rawRequest(method, resolvedPath, { body: hasBody && body.trim() ? body : undefined, auth, signal: ctrl.current.signal });
      setRes(r);
      const entry: Entry = { method, path, body: hasBody ? body : '', auth, status: r.status, at: Date.now() };
      const next = [entry, ...history.filter((h) => !(h.method === method && h.path === path && h.body === entry.body))].slice(0, 15);
      setHistory(next);
      localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
    } catch {
      /* aborted */
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        send();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const load = (e: { method: Method; path: string; body?: unknown; auth?: boolean }) => {
    setMethod(e.method);
    setPath(e.path);
    setBody(e.body === undefined || e.body === '' ? '' : typeof e.body === 'string' ? e.body : JSON.stringify(e.body, null, 2));
    setAuth(e.auth ?? true);
  };

  const token = currentToken();
  const base = IS_MOCK ? 'https://<ApiUrl>' : API_LABEL;
  const curl = [
    `curl -i -X ${method} '${base}${resolvedPath}'`,
    auth && token ? `  -H 'Authorization: Bearer ${token}'` : null,
    hasBody && body.trim() ? `  -H 'Content-Type: application/json' \\\n  -d '${body.replace(/'/g, "'\\''").replace(/\s*\n\s*/g, ' ')}'` : null,
  ].filter(Boolean).join(' \\\n');

  return (
    <>
      <PageHeader
        eyebrow="Developer"
        title="API console"
        description={<>Send requests through the gateway as your signed-in user. Useful for checking other groups’ endpoints. Press <kbd className="rounded bg-ink-100 px-1.5 py-0.5 font-mono text-xs">Ctrl</kbd>+<kbd className="rounded bg-ink-100 px-1.5 py-0.5 font-mono text-xs">Enter</kbd> to send.</>}
      />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-6">
          <Card className="p-4 sm:p-5">
            <div className="flex flex-col gap-2 sm:flex-row">
              <select
                value={method}
                onChange={(e) => setMethod(e.target.value as Method)}
                aria-label="HTTP method"
                className="h-11 rounded-lg bg-ink-900 px-3 font-mono text-sm font-semibold text-white focus:outline-none focus:ring-2 focus:ring-brand-500"
              >
                {METHODS.map((m) => <option key={m}>{m}</option>)}
              </select>
              <input
                value={path}
                onChange={(e) => setPath(e.target.value)}
                list="gateway-routes"
                aria-label="Path"
                spellCheck={false}
                className="h-11 min-w-0 flex-1 rounded-lg bg-white px-3.5 font-mono text-sm ring-1 ring-inset ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
              <datalist id="gateway-routes">
                {GATEWAY_DOMAINS.map((d) => <option key={d.prefix} value={d.prefix.replace('{id}', '{me}')} />)}
              </datalist>
              <Button onClick={send} loading={busy} disabled={!!bodyError} size="lg" icon={<Send className="size-4" />}>Send</Button>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
              <button
                onClick={() => setAuth((a) => !a)}
                className={cx('inline-flex items-center gap-1.5 rounded-md px-2 py-1 font-medium ring-1', auth ? 'bg-emerald-50 text-emerald-800 ring-emerald-200' : 'bg-ink-50 text-ink-600 ring-ink-200')}
                aria-pressed={auth}
              >
                {auth ? <Lock className="size-3.5" /> : <Unlock className="size-3.5" />}
                {auth ? (token ? 'Sending my token' : 'Not signed in, no token to send') : 'No token'}
              </button>
              {owner && <span className="text-ink-500">Routed to <strong className="text-ink-800">{owner.owner} {owner.service}</strong> · {owner.access === 'public' ? 'public' : owner.access === 'jwt' ? 'JWT required' : 'service key'}</span>}
              {path.includes('{me}') && <span className="text-ink-500"><code className="font-mono">{'{me}'}</code> = your account ID</span>}
            </div>

            {hasBody && (
              <div className="mt-4">
                <label htmlFor="body" className="mb-1.5 block text-sm font-medium text-ink-700">JSON body</label>
                <textarea
                  id="body"
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  rows={6}
                  spellCheck={false}
                  placeholder='{ "key": "value" }'
                  className={cx('block w-full rounded-lg bg-ink-950 p-3.5 font-mono text-[13px] text-ink-100 placeholder:text-ink-500 focus:outline-none focus:ring-2', bodyError ? 'ring-2 ring-rose-400' : 'focus:ring-brand-500')}
                />
                {bodyError && <p className="mt-1.5 text-sm text-rose-600">Invalid JSON: {bodyError}</p>}
              </div>
            )}
          </Card>

          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-ink-100 px-5 py-3">
              <div className="flex items-center gap-3">
                <h2 className="text-sm font-semibold">Response</h2>
                {res && <HttpStatus status={res.status} />}
                {res && <span className="font-mono text-xs text-ink-500">{Math.round(res.ms)} ms · {new Blob([res.text]).size.toLocaleString()} B</span>}
                {res?.headers['x-demo-backend'] && <Badge tone="bg-brand-50 text-brand-800 ring-brand-200">demo</Badge>}
              </div>
              <CopyButton value={curl} label="Copy as cURL" />
            </div>
            <div className="p-5">
              {!res ? (
                <p className="py-10 text-center text-sm text-ink-400">Send a request to see the response here.</p>
              ) : (
                <>
                  {res.status === 0 && <p className="mb-3 text-sm text-rose-700">The request didn’t reach the gateway: {res.text}</p>}
                  {Object.keys(res.headers).length > 0 && (
                    <details className="mb-3 text-sm">
                      <summary className="cursor-pointer select-none text-ink-500 hover:text-ink-800">Headers ({Object.keys(res.headers).length})</summary>
                      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 font-mono text-xs">
                        {Object.entries(res.headers).map(([k, v]) => (
                          <div key={k} className="contents"><dt className="text-ink-500">{k}</dt><dd className="break-all text-ink-800">{v}</dd></div>
                        ))}
                      </dl>
                    </details>
                  )}
                  {res.text ? <JsonView value={res.body} className="max-h-[520px]" /> : <p className="text-sm text-ink-400">Empty body</p>}
                </>
              )}
            </div>
          </Card>
        </div>

        <div className="space-y-6">
          <Card className="p-5">
            <h2 className="text-sm font-semibold">Examples</h2>
            <ul className="mt-3 space-y-1">
              {EXAMPLES.map((e) => (
                <li key={e.label}>
                  <button onClick={() => load(e)} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-ink-50">
                    <span className="w-12 shrink-0 font-mono text-[11px] font-bold text-brand-700">{e.method}</span>
                    <span className="truncate text-ink-700">{e.label}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Card>

          <Card className="p-5">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-sm font-semibold"><History className="size-4 text-ink-400" /> History</h2>
              {history.length > 0 && (
                <button onClick={() => { setHistory([]); localStorage.removeItem(HISTORY_KEY); }} className="rounded p-1 text-ink-400 hover:bg-ink-100 hover:text-ink-700" aria-label="Clear history">
                  <Trash2 className="size-3.5" />
                </button>
              )}
            </div>
            {history.length === 0 ? (
              <p className="mt-3 text-sm text-ink-400">Requests you send appear here.</p>
            ) : (
              <ul className="mt-3 space-y-1">
                {history.map((h, i) => (
                  <li key={i}>
                    <button onClick={() => load(h)} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-ink-50">
                      <span className="w-12 shrink-0 font-mono text-[11px] font-bold text-ink-500">{h.method}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-700">{h.path}</span>
                      {h.status !== undefined && <HttpStatus status={h.status} />}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
