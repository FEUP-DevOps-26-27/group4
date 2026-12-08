import { useEffect, useState, type FormEvent } from 'react';
import { Check, History, Info, ShieldCheck, Sparkles } from 'lucide-react';
import { api, ApiError, describeError } from '../lib/api';
import { useAuth, type User } from '../lib/auth';
import { IS_MOCK } from '../lib/config';
import { relativeTime } from '../lib/format';
import { mockDirectory } from '../lib/mock';
import { ROLE_INFO, ROLES, type Role } from '../lib/routes';
import { useToast } from '../lib/toast';
import { Button, Callout, Card, Field, PageHeader, RoleBadge, cx } from '../components/ui';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HISTORY_KEY = 'dcn-admin-history';

interface Change {
  user: User;
  at: number;
}

export function AdminPage() {
  const { claims, refreshProfile } = useAuth();
  const toast = useToast();
  const [userId, setUserId] = useState('');
  const [roles, setRoles] = useState<Role[]>(['client']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<User | null>(null);
  const [history, setHistory] = useState<Change[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
    } catch {
      return [];
    }
  });
  const [directory, setDirectory] = useState<User[]>([]);

  useEffect(() => {
    if (IS_MOCK) mockDirectory().then(setDirectory);
  }, [result]);

  const id = userId.trim();
  const idError = id && !UUID_RE.test(id) ? 'Account IDs look like 3f2a9c1e-…-…, as shown on the user’s profile page' : null;
  const self = id === claims?.sub;
  const removingOwnAdmin = self && !roles.includes('admin');

  const toggle = (r: Role) => setRoles((rs) => (rs.includes(r) ? rs.filter((x) => x !== r) : [...rs, r]));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setResult(null);
    if (!UUID_RE.test(id) || roles.length === 0) return;
    if (removingOwnAdmin && !confirm('You are removing your own admin role. You won’t be able to undo this yourself. Continue?')) return;
    setBusy(true);
    try {
      const u = await api<User>('PATCH', `/users/${encodeURIComponent(id)}/roles`, { body: { roles } });
      setResult(u);
      const next = [{ user: u, at: Date.now() }, ...history.filter((h) => h.user.user_id !== u.user_id)].slice(0, 12);
      setHistory(next);
      localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
      toast({ tone: 'success', title: 'Roles updated', detail: `${u.name}: ${u.roles.join(', ')}` });
      if (self) refreshProfile().catch(() => {});
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setError('No account has this ID.');
      else if (err instanceof ApiError && err.status === 403) setError('Your token doesn’t carry the admin role. If it was granted recently, sign in again.');
      else setError(describeError(err, 'Users').detail);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader eyebrow="Admin · G4 Users" title="User roles" description="Grant or remove roles for any account. Changes take effect the next time that person signs in." />

      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        <Card className="p-6">
          <form onSubmit={submit} className="space-y-6" noValidate>
            <Field
              label="Account ID"
              value={userId}
              onChange={(e) => { setUserId(e.target.value); setResult(null); setError(null); }}
              placeholder="00000000-0000-0000-0000-000000000000"
              className="[&_input]:font-mono"
              error={idError}
              hint="People can copy their account ID from their Profile page."
              spellCheck={false}
              autoComplete="off"
            />

            <fieldset>
              <legend className="mb-2 text-sm font-medium text-ink-700">Roles</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {ROLES.map((r) => {
                  const on = roles.includes(r);
                  return (
                    <label
                      key={r}
                      className={cx(
                        'flex cursor-pointer items-start gap-3 rounded-xl p-4 ring-1 transition-colors',
                        on ? 'bg-brand-50/60 ring-brand-300' : 'ring-ink-200 hover:bg-ink-25',
                      )}
                    >
                      <input type="checkbox" checked={on} onChange={() => toggle(r)} className="sr-only" />
                      <span className={cx('mt-0.5 grid size-5 shrink-0 place-items-center rounded-md ring-1', on ? 'bg-brand-600 ring-brand-600' : 'bg-white ring-ink-300')}>
                        {on && <Check className="size-3.5 text-white" strokeWidth={3} />}
                      </span>
                      <span>
                        <span className="block text-sm font-semibold text-ink-900">{ROLE_INFO[r].label}</span>
                        <span className="block text-xs text-ink-500">{ROLE_INFO[r].description}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
              {roles.length === 0 && <p className="mt-2 text-sm text-rose-600">Choose at least one role.</p>}
            </fieldset>

            {removingOwnAdmin && (
              <Callout tone="warn" title="This is your own account">You’re about to remove your own admin role.</Callout>
            )}
            {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800 ring-1 ring-rose-100">{error}</p>}
            {result && (
              <div className="fade-in rounded-xl bg-emerald-50 p-4 ring-1 ring-emerald-100">
                <p className="text-sm font-semibold text-emerald-900">Saved for {result.name} ({result.email})</p>
                <div className="mt-2 flex flex-wrap gap-1.5">{result.roles.map((r) => <RoleBadge key={r} role={r} />)}</div>
                <p className="mt-2 text-xs text-emerald-800/80">
                  {self ? 'Sign in again to use your new roles.' : 'They’ll get the new roles the next time they sign in.'}
                </p>
              </div>
            )}

            <div className="flex justify-end">
              <Button type="submit" loading={busy} disabled={!UUID_RE.test(id) || roles.length === 0} icon={<ShieldCheck className="size-4" />}>
                Set roles
              </Button>
            </div>
          </form>
        </Card>

        <div className="space-y-6">
          <Card className="p-5">
            <h2 className="flex items-center gap-2 text-sm font-semibold"><Info className="size-4 text-ink-400" /> How it works</h2>
            <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm text-ink-600">
              <li>This <strong>replaces</strong> the account’s roles with the ones you select.</li>
              <li>Roles are stored in the sign-in token, so they apply after the person’s next sign-in.</li>
              <li>The API has no user directory, so you need the person’s account ID.</li>
            </ul>
          </Card>

          {IS_MOCK && directory.length > 0 && (
            <Card className="p-5">
              <h2 className="flex items-center gap-2 text-sm font-semibold"><Sparkles className="size-4 text-brand-500" /> Demo accounts</h2>
              <p className="mt-1 text-xs text-ink-500">Shown only in demo mode, to save you copying IDs around.</p>
              <ul className="mt-3 space-y-1">
                {directory.map((u) => (
                  <li key={u.user_id}>
                    <button
                      onClick={() => { setUserId(u.user_id); setRoles(u.roles.filter((r): r is Role => (ROLES as readonly string[]).includes(r))); setResult(null); setError(null); }}
                      className="w-full rounded-lg px-2.5 py-2 text-left hover:bg-ink-50"
                    >
                      <span className="block text-sm font-medium text-ink-800">{u.name}</span>
                      <span className="block truncate text-xs text-ink-500">{u.roles.join(', ')}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {history.length > 0 && (
            <Card className="p-5">
              <h2 className="flex items-center gap-2 text-sm font-semibold"><History className="size-4 text-ink-400" /> Recent changes</h2>
              <ul className="mt-3 divide-y divide-ink-100">
                {history.map((h) => (
                  <li key={h.user.user_id} className="py-2.5">
                    <button className="w-full text-left" onClick={() => { setUserId(h.user.user_id); setRoles(h.user.roles as Role[]); setResult(null); }}>
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium text-ink-800">{h.user.name}</span>
                        <span className="shrink-0 text-xs text-ink-400">{relativeTime(h.at)}</span>
                      </span>
                      <span className="block truncate text-xs text-ink-500">{h.user.roles.join(', ')}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
