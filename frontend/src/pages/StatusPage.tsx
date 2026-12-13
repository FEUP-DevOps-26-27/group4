import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, CircleAlert, CircleDashed, CircleX, Play, RotateCcw } from 'lucide-react';
import { rawRequest, type RawResponse } from '../lib/api';
import { useAuth } from '../lib/auth';
import { API_LABEL, IS_MOCK, JWT_AUDIENCE } from '../lib/config';
import { decodeJwt } from '../lib/jwt';
import { resetMockDb } from '../lib/mock';
import { useToast } from '../lib/toast';
import { Badge, Button, Card, HttpStatus, JsonView, PageHeader, cx } from '../components/ui';

interface Probe {
  name: string;
  owner: string;
  path: string;
  auth: boolean;
}

function probes(sub?: string): Probe[] {
  return [
    { name: 'OIDC discovery', owner: 'G4 Users', path: '/.well-known/openid-configuration', auth: false },
    { name: 'Signing keys (JWKS)', owner: 'G4 Users', path: '/.well-known/jwks.json', auth: false },
    { name: 'My profile', owner: 'G4 Users', path: sub ? `/users/${sub}` : '/users/{me}', auth: true },
    { name: 'Events catalogue', owner: 'G2 Events', path: '/events?limit=1', auth: false },
    { name: 'My events (promoters)', owner: 'G2 Events', path: '/me/events?limit=1', auth: true },
    { name: 'Reviews', owner: 'G1 Reviews', path: '/reviews', auth: false },
    { name: 'Venue ratings', owner: 'G1 Reviews', path: '/ratings/venues', auth: false },
    { name: 'Venues', owner: 'G5 Venues', path: '/venues', auth: true },
    { name: 'Reservations', owner: 'G3 Ticketing', path: '/reservations', auth: true },
    { name: 'Tickets', owner: 'G3 Ticketing', path: '/tickets', auth: true },
    { name: 'Payments', owner: 'G3 Billing', path: '/payments', auth: true },
    { name: 'Invoices', owner: 'G3 Billing', path: '/invoices', auth: true },
  ];
}

type Verdict = 'up' | 'auth' | 'notImplemented' | 'missing' | 'down' | 'skipped' | 'demo';
function verdictOf(r: RawResponse | undefined, skipped: boolean): Verdict | undefined {
  if (skipped) return 'skipped';
  if (!r) return undefined;
  if (r.status === 503 && r.headers['x-demo-backend']) return 'demo';
  if (r.status >= 200 && r.status < 300) return 'up';
  if (r.status === 401 || r.status === 403) return 'auth';
  // 501 comes from the service itself: it answered, the route just isn't built yet.
  if (r.status === 501) return 'notImplemented';
  if (r.status === 404 || r.status === 405) return 'missing';
  return 'down';
}
const VERDICT = {
  up: { label: 'Operational', icon: CheckCircle2, cls: 'text-emerald-600' },
  auth: { label: 'Reachable, access denied', icon: CircleAlert, cls: 'text-amber-600' },
  notImplemented: { label: 'Reachable, not implemented yet', icon: CircleAlert, cls: 'text-amber-600' },
  missing: { label: 'Route not found', icon: CircleAlert, cls: 'text-amber-600' },
  down: { label: 'Unavailable', icon: CircleX, cls: 'text-rose-600' },
  skipped: { label: 'Sign in to check', icon: CircleDashed, cls: 'text-ink-400' },
  demo: { label: 'Not simulated in demo', icon: CircleDashed, cls: 'text-ink-400' },
} as const;

export function StatusPage() {
  const { token, claims } = useAuth();
  const toast = useToast();
  const [results, setResults] = useState<Record<string, RawResponse>>({});
  const [running, setRunning] = useState(false);
  const list = probes(claims?.sub);

  const run = useCallback(async () => {
    setRunning(true);
    setResults({});
    await Promise.all(
      probes(claims?.sub).map(async (p) => {
        if (p.auth && !token) return;
        const r = await rawRequest('GET', p.path, { auth: p.auth });
        setResults((prev) => ({ ...prev, [p.path]: r }));
      }),
    );
    setRunning(false);
  }, [claims?.sub, token]);

  useEffect(() => {
    run();
  }, [run]);

  const oidc = results['/.well-known/openid-configuration']?.body as { issuer?: string } | undefined;
  const decoded = token ? decodeJwt(token) : null;
  const issuerMatches = oidc?.issuer && decoded?.claims.iss ? oidc.issuer === decoded.claims.iss : undefined;
  const audOk = decoded ? [decoded.claims.aud].flat().includes(JWT_AUDIENCE) : undefined;
  const checked = list.filter((p) => results[p.path] && verdictOf(results[p.path], false) !== 'demo');
  const healthy = checked.filter((p) => verdictOf(results[p.path], false) === 'up').length;

  return (
    <>
      <PageHeader
        eyebrow="Developer"
        title="System status"
        description="Live checks of each service behind the API Gateway, and details of your sign-in token."
        actions={<Button variant="secondary" onClick={run} loading={running} icon={<Play className="size-4" />}>Run checks</Button>}
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <Stat label="Backend" value={IS_MOCK ? 'Demo (in-browser)' : 'Live gateway'} sub={IS_MOCK ? 'Set VITE_API_URL to use the real gateway' : API_LABEL} />
        <Stat label="Services responding" value={checked.length ? `${healthy} / ${checked.length}` : '…'} sub={token ? 'Public and protected routes' : 'Public routes only'} />
        <Stat label="Token audience" value={JWT_AUDIENCE} sub="Checked by the gateway authorizer" />
      </div>

      <Card className="mb-6 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-ink-100 text-xs uppercase tracking-wider text-ink-500">
                <th className="px-5 py-3 font-semibold">Check</th>
                <th className="px-5 py-3 font-semibold">Owner</th>
                <th className="px-5 py-3 font-semibold">Route</th>
                <th className="px-5 py-3 font-semibold">Result</th>
                <th className="px-5 py-3 text-right font-semibold">Latency</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-100">
              {list.map((p) => {
                const r = results[p.path];
                const v = verdictOf(r, p.auth && !token);
                const V = v ? VERDICT[v] : null;
                return (
                  <tr key={p.path}>
                    <td className="px-5 py-3 font-medium text-ink-900">{p.name}</td>
                    <td className="whitespace-nowrap px-5 py-3 text-ink-600">{p.owner}</td>
                    <td className="px-5 py-3">
                      <code className="font-mono text-xs text-ink-500">{p.path.length > 34 ? p.path.slice(0, 34) + '…' : p.path}</code>
                      {!p.auth && <Badge className="ml-2">public</Badge>}
                    </td>
                    <td className="whitespace-nowrap px-5 py-3">
                      {V ? (
                        <span className={cx('inline-flex items-center gap-1.5 font-medium', V.cls)}>
                          <V.icon className="size-4" /> {V.label}
                          {r && <HttpStatus status={r.status} />}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-ink-400"><CircleDashed className="size-4 animate-spin" /> Checking</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-5 py-3 text-right font-mono text-xs text-ink-500">{r ? `${Math.round(r.ms)} ms` : ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="border-t border-ink-100 bg-ink-25 px-5 py-3 text-xs text-ink-500">
          “Unavailable” with HTTP 5xx usually means the gateway still points at a placeholder URL in <code className="font-mono">cdk.json</code>, or that group’s service isn’t deployed yet.
        </p>
      </Card>

      {token && decoded && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card className="p-5">
            <h2 className="text-sm font-semibold">Token checks</h2>
            <ul className="mt-3 space-y-2 text-sm">
              <Check ok={issuerMatches} label="Issuer matches OIDC discovery" detail={String(decoded.claims.iss ?? '')} />
              <Check ok={audOk} label={`Audience is “${JWT_AUDIENCE}”`} />
              <Check ok={!!decoded.claims.exp && decoded.claims.exp * 1000 > Date.now()} label="Not expired" detail={decoded.claims.exp ? new Date(decoded.claims.exp * 1000).toLocaleTimeString() : ''} />
              <Check ok={decoded.header.alg === 'RS256' ? true : IS_MOCK ? undefined : false} label="Signed with RS256" detail={String(decoded.header.alg)} />
            </ul>
          </Card>
          <Card className="p-5">
            <h2 className="mb-3 text-sm font-semibold">Decoded token</h2>
            <JsonView value={{ header: decoded.header, claims: decoded.claims }} className="max-h-72" />
          </Card>
        </div>
      )}

      {IS_MOCK && (
        <Card className="mt-6 flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold">Demo data</h2>
            <p className="text-sm text-ink-500">Demo data is stored in this browser. Reset it to start over with the sample events and accounts.</p>
          </div>
          <Button
            variant="secondary"
            icon={<RotateCcw className="size-4" />}
            onClick={() => {
              if (!confirm('Reset all demo data? Accounts you registered, reservations and reviews will be lost.')) return;
              resetMockDb();
              localStorage.removeItem('dcn-token');
              toast({ tone: 'success', title: 'Demo data reset' });
              setTimeout(() => location.assign('/login'), 400);
            }}
          >
            Reset demo data
          </Button>
        </Card>
      )}
    </>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <Card className="p-5">
      <p className="text-xs font-medium uppercase tracking-wider text-ink-500">{label}</p>
      <p className="mt-1.5 truncate text-lg font-semibold text-ink-900" title={value}>{value}</p>
      <p className="truncate text-xs text-ink-500" title={sub}>{sub}</p>
    </Card>
  );
}

function Check({ ok, label, detail }: { ok: boolean | undefined; label: string; detail?: string }) {
  const Icon = ok === undefined ? CircleDashed : ok ? CheckCircle2 : CircleX;
  return (
    <li className="flex items-start gap-2">
      <Icon className={cx('mt-0.5 size-4 shrink-0', ok === undefined ? 'text-ink-400' : ok ? 'text-emerald-600' : 'text-rose-600')} />
      <span className="min-w-0">
        <span className="text-ink-800">{label}</span>
        {detail && <span className="block truncate font-mono text-xs text-ink-500">{detail}</span>}
      </span>
    </li>
  );
}
