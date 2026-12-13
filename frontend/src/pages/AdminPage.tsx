import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Ban, Check, ChevronLeft, ChevronRight, RotateCcw, Search, ShieldCheck, UserCog, Users } from 'lucide-react';
import { api, ApiError, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { ACTION_INFO, describeDetails, type AdminStats, type AdminUser, type AuditPage, type UserPage } from '../lib/admin';
import { formatDate, relativeTime } from '../lib/format';
import { GRANTABLE_ROLES, ROLE_INFO, type Role } from '../lib/routes';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import {
  Badge, Button, Callout, Card, CopyButton, Drawer, EmptyState, ErrorState, PageHeader, RoleBadge, Select, Skeleton, cx,
} from '../components/ui';

const PAGE_SIZE = 25;

/** Explains admin API errors; a 403 here almost always means the caller's admin access changed. */
function adminError(e: unknown): string {
  if (e instanceof ApiError && e.status === 403) {
    return 'Your admin access was removed, or you became admin after signing in. Sign in again.';
  }
  return describeError(e, 'Users').detail;
}

export function StatTile({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'bad' }) {
  return (
    <Card className="p-4">
      <p className="text-xs font-medium uppercase tracking-wide text-ink-500">{label}</p>
      <p className={cx('mt-1 text-2xl font-bold tabular-nums', tone === 'bad' ? 'text-rose-600' : 'text-ink-900')}>{value}</p>
      {hint && <p className="mt-0.5 text-xs text-ink-500">{hint}</p>}
    </Card>
  );
}

export function AdminUsersPage() {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [role, setRole] = useState<'' | Role>('');
  const [status, setStatus] = useState<'' | 'active' | 'disabled'>('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<AdminUser | null>(null);

  // Search as you type, without a request per keystroke.
  useEffect(() => {
    const t = setTimeout(() => { setQuery(q.trim()); setOffset(0); }, 300);
    return () => clearTimeout(t);
  }, [q]);

  const path = useMemo(() => {
    const p = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
    if (query) p.set('q', query);
    if (role) p.set('role', role);
    if (status) p.set('status', status);
    return `/admin/users?${p}`;
  }, [query, role, status, offset]);
  const list = useApi<UserPage>(path);
  const stats = useApi<AdminStats>('/admin/stats');

  const onChanged = useCallback((u: AdminUser) => {
    setSelected(u);
    list.setData((d) => (d ? { ...d, items: d.items.map((x) => (x.user_id === u.user_id ? u : x)) } : d));
    stats.reload();
  }, [list, stats]);

  const total = list.data?.total ?? 0;
  const from = total ? offset + 1 : 0;
  const to = Math.min(offset + PAGE_SIZE, total);

  return (
    <>
      <PageHeader
        eyebrow="Admin · G4 Users"
        title="Users"
        description="Find accounts, make people promoters, venue managers or admins, and suspend accounts. Every change is recorded in the activity log."
        actions={<Link to="/admin/activity"><Button variant="secondary">Activity log</Button></Link>}
      />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        {stats.data ? (
          <>
            <StatTile label="Accounts" value={stats.data.users.total} hint={`${stats.data.users.new_7d} new this week`} />
            <StatTile label="Promoters" value={stats.data.roles.promoter} />
            <StatTile label="Venue managers" value={stats.data.roles['venue-manager']} />
            <StatTile label="Admins" value={stats.data.roles.admin} hint="active" />
            <StatTile label="Suspended" value={stats.data.users.disabled} />
            <StatTile
              label="Failed sign-ins"
              value={stats.data.sign_ins_24h.failed}
              hint={`last 24 h · ${stats.data.sign_ins_24h.succeeded} succeeded`}
              tone={stats.data.sign_ins_24h.failed > 20 ? 'bad' : undefined}
            />
          </>
        ) : (
          Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-[92px] rounded-2xl" />)
        )}
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-ink-100 p-4 sm:flex-row sm:items-end">
          <label className="relative flex-1">
            <span className="sr-only">Search by name or email</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search by name or email"
              maxLength={200}
              className="h-10 w-full rounded-lg bg-white pl-9 pr-3 text-sm ring-1 ring-ink-200 placeholder:text-ink-400 focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
          </label>
          <Select aria-label="Role" value={role} onChange={(e) => { setRole(e.target.value as '' | Role); setOffset(0); }} className="sm:w-44">
            <option value="">All roles</option>
            <option value="promoter">Promoters</option>
            <option value="venue-manager">Venue managers</option>
            <option value="admin">Admins</option>
          </Select>
          <Select aria-label="Status" value={status} onChange={(e) => { setStatus(e.target.value as '' | 'active' | 'disabled'); setOffset(0); }} className="sm:w-44">
            <option value="">Any status</option>
            <option value="active">Active</option>
            <option value="disabled">Suspended</option>
          </Select>
        </div>

        {list.error ? (
          <div className="p-6"><ErrorState error={list.error} owner="G4 Users" onRetry={list.reload} /></div>
        ) : !list.data ? (
          <div className="space-y-2 p-4">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-12" />)}</div>
        ) : list.data.items.length === 0 ? (
          <EmptyState icon={<Users className="size-6" />} title="No accounts match">Try another search or filter.</EmptyState>
        ) : (
          <div className={cx('overflow-x-auto transition-opacity', list.loading && 'opacity-60')}>
            <table className="w-full text-left text-sm">
              <thead className="bg-ink-25 text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Account</th>
                  <th className="px-4 py-2.5 font-medium">Roles</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="hidden px-4 py-2.5 font-medium md:table-cell">Joined</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {list.data.items.map((u) => (
                  <tr key={u.user_id} onClick={() => setSelected(u)} className="cursor-pointer hover:bg-ink-25">
                    <td className="px-4 py-3">
                      <button className="text-left focus:outline-none focus-visible:underline" onClick={(e) => { e.stopPropagation(); setSelected(u); }}>
                        <span className="block font-medium text-ink-900">{u.name}</span>
                        <span className="block text-xs text-ink-500">{u.email}</span>
                      </button>
                    </td>
                    <td className="px-4 py-3"><div className="flex flex-wrap gap-1">{u.roles.map((r) => <RoleBadge key={r} role={r} />)}</div></td>
                    <td className="px-4 py-3">{u.disabled ? <Badge tone="bg-rose-50 text-rose-700 ring-rose-200">Suspended</Badge> : <Badge tone="bg-emerald-50 text-emerald-700 ring-emerald-200">Active</Badge>}</td>
                    <td className="hidden px-4 py-3 text-ink-500 md:table-cell" title={formatDate(u.created_at)}>{relativeTime(u.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {list.data && total > 0 && (
          <div className="flex items-center justify-between border-t border-ink-100 px-4 py-3 text-sm text-ink-500">
            <span>{from}–{to} of {total}</span>
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" icon={<ChevronLeft className="size-4" />} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Previous</Button>
              <Button size="sm" variant="secondary" disabled={to >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>Next <ChevronRight className="size-4" /></Button>
            </div>
          </div>
        )}
      </Card>

      <UserDrawer user={selected} onClose={() => setSelected(null)} onChanged={onChanged} />
    </>
  );
}

function UserDrawer({ user, onClose, onChanged }: { user: AdminUser | null; onClose: () => void; onChanged: (u: AdminUser) => void }) {
  const { claims, refreshProfile } = useAuth();
  const toast = useToast();
  const [draft, setDraft] = useState<Role[]>([]);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<'roles' | 'status' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activity = useApi<AuditPage>(user ? `/admin/audit?user=${user.user_id}&limit=8` : null);

  useEffect(() => {
    setDraft((user?.roles ?? []).filter((r): r is Role => (GRANTABLE_ROLES as readonly string[]).includes(r)));
    setReason('');
    setError(null);
  }, [user]);

  if (!user) return null;
  const self = user.user_id === claims?.sub;
  const current = user.roles.filter((r) => r !== 'client').sort().join();
  const dirty = [...draft].sort().join() !== current;
  const toggle = (r: Role) => setDraft((d) => (d.includes(r) ? d.filter((x) => x !== r) : [...d, r]));

  async function saveRoles() {
    if (!user) return;
    const granting = draft.includes('admin') && !user.roles.includes('admin');
    if (granting && !confirm(`Make ${user.name} an admin?\n\nAdmins can see every account and the activity log, change anyone's roles (including making more admins) and suspend accounts.`)) return;
    setBusy('roles');
    setError(null);
    try {
      const u = await api<AdminUser>('PATCH', `/users/${user.user_id}/roles`, { body: { roles: ['client', ...draft] } });
      onChanged({ ...user, ...u });
      activity.reload();
      toast({ tone: 'success', title: 'Roles updated', detail: `${u.name}: ${u.roles.join(', ')}. They get them at their next sign-in.` });
      if (self) refreshProfile().catch(() => {});
    } catch (e) {
      setError(adminError(e));
    } finally {
      setBusy(null);
    }
  }

  async function setDisabled(disabled: boolean) {
    if (!user) return;
    if (disabled && !confirm(`Suspend ${user.name}?\n\nThey won't be able to sign in. A session they already have keeps working with other services for up to 1 hour.`)) return;
    setBusy('status');
    setError(null);
    try {
      const u = await api<AdminUser>('PATCH', `/admin/users/${user.user_id}`, { body: { disabled, ...(reason.trim() && { reason: reason.trim() }) } });
      onChanged(u);
      activity.reload();
      setReason('');
      toast({ tone: 'success', title: disabled ? 'Account suspended' : 'Account reactivated', detail: u.email });
    } catch (e) {
      setError(adminError(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Drawer
      open
      onClose={onClose}
      title={<span className="flex items-center gap-2">{user.name}{self && <Badge>You</Badge>}</span>}
      subtitle={user.email}
    >
      <div className="space-y-7">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
          <div>
            <dt className="text-xs text-ink-500">Status</dt>
            <dd className="mt-0.5">{user.disabled ? <Badge tone="bg-rose-50 text-rose-700 ring-rose-200">Suspended</Badge> : <Badge tone="bg-emerald-50 text-emerald-700 ring-emerald-200">Active</Badge>}</dd>
          </div>
          <div>
            <dt className="text-xs text-ink-500">Joined</dt>
            <dd className="mt-0.5 text-ink-800">{formatDate(user.created_at)}</dd>
          </div>
          <div className="col-span-2">
            <dt className="text-xs text-ink-500">Account ID</dt>
            <dd className="mt-0.5 flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink-700">{user.user_id}</code>
              <CopyButton value={user.user_id} />
            </dd>
          </div>
        </dl>

        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800 ring-1 ring-rose-100">{error}</p>}

        <section>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink-900"><UserCog className="size-4 text-ink-400" /> Roles</h3>
          <ul className="mt-3 space-y-2">
            <li className="flex items-start gap-3 rounded-xl p-3 ring-1 ring-ink-100">
              <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-md bg-ink-300"><Check className="size-3.5 text-white" strokeWidth={3} /></span>
              <span>
                <span className="block text-sm font-semibold text-ink-900">{ROLE_INFO.client.label}</span>
                <span className="block text-xs text-ink-500">{ROLE_INFO.client.description}</span>
              </span>
            </li>
            {GRANTABLE_ROLES.map((r) => {
              const on = draft.includes(r);
              const locked = self && r === 'admin';
              return (
                <li key={r}>
                  <label className={cx('flex items-start gap-3 rounded-xl p-3 ring-1 transition-colors', locked ? 'cursor-not-allowed opacity-70 ring-ink-100' : 'cursor-pointer', !locked && (on ? 'bg-brand-50/60 ring-brand-300' : 'ring-ink-200 hover:bg-ink-25'))}>
                    <input type="checkbox" checked={on} disabled={locked} onChange={() => toggle(r)} className="sr-only" />
                    <span className={cx('mt-0.5 grid size-5 shrink-0 place-items-center rounded-md ring-1', on ? 'bg-brand-600 ring-brand-600' : 'bg-white ring-ink-300')}>
                      {on && <Check className="size-3.5 text-white" strokeWidth={3} />}
                    </span>
                    <span>
                      <span className="block text-sm font-semibold text-ink-900">{ROLE_INFO[r].label}</span>
                      <span className="block text-xs text-ink-500">
                        {locked ? 'You can’t remove your own admin role. Ask another admin.' : ROLE_INFO[r].description}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          <div className="mt-3 flex items-center justify-between gap-3">
            <p className="text-xs text-ink-500">Takes effect the next time they sign in.</p>
            <Button size="sm" onClick={saveRoles} loading={busy === 'roles'} disabled={!dirty || busy !== null} icon={<ShieldCheck className="size-4" />}>Save roles</Button>
          </div>
        </section>

        <section>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink-900"><Ban className="size-4 text-ink-400" /> Access</h3>
          {self ? (
            <p className="mt-2 text-sm text-ink-500">You can’t suspend your own account.</p>
          ) : (
            <div className="mt-3 space-y-3">
              <label className="block">
                <span className="mb-1.5 block text-xs text-ink-500">Reason (optional, saved in the activity log)</span>
                <input
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={500}
                  className="h-9 w-full rounded-lg px-3 text-sm ring-1 ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500"
                  placeholder={user.disabled ? 'e.g. confirmed identity' : 'e.g. spam, abuse report'}
                />
              </label>
              {user.disabled ? (
                <Button variant="secondary" size="sm" onClick={() => setDisabled(false)} loading={busy === 'status'} disabled={busy !== null} icon={<RotateCcw className="size-4" />}>Reactivate account</Button>
              ) : (
                <Button variant="danger" size="sm" onClick={() => setDisabled(true)} loading={busy === 'status'} disabled={busy !== null} icon={<Ban className="size-4" />}>Suspend account</Button>
              )}
            </div>
          )}
        </section>

        <section>
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-ink-900">Recent activity</h3>
            <Link to={`/admin/activity?user=${user.user_id}`} className="text-xs font-medium text-brand-600 hover:underline">See all</Link>
          </div>
          {activity.error ? (
            <div className="mt-3"><Callout tone="warn" title="Couldn’t load activity">{adminError(activity.error)}</Callout></div>
          ) : !activity.data ? (
            <div className="mt-3 space-y-2">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-10" />)}</div>
          ) : activity.data.items.length === 0 ? (
            <p className="mt-2 text-sm text-ink-500">No activity recorded yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-ink-100">
              {activity.data.items.map((e) => (
                <li key={e.id} className="py-2.5 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-ink-800">{ACTION_INFO[e.action]?.label ?? e.action}</span>
                    <span className="shrink-0 text-xs text-ink-400" title={formatDate(e.at)}>{relativeTime(e.at)}</span>
                  </div>
                  {describeDetails(e) && <p className="text-xs text-ink-500">{describeDetails(e)}</p>}
                  {e.actor_id && e.actor_id !== user.user_id && <p className="text-xs text-ink-400">by {e.actor_email}</p>}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Drawer>
  );
}
