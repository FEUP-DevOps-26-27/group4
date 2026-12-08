import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { KeyRound, LogOut, Save } from 'lucide-react';
import { ApiError, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, relativeTime } from '../lib/format';
import { ROLE_INFO, type Role } from '../lib/routes';
import { useToast } from '../lib/toast';
import { Button, Card, CopyButton, Field, PageHeader, RoleBadge, Skeleton } from '../components/ui';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function ProfilePage() {
  const { user, claims, token, roles, updateProfile, logout, status } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ name?: string; email?: string; form?: string }>({});

  useEffect(() => {
    if (user) {
      setName(user.name);
      setEmail(user.email);
    }
  }, [user]);

  const dirty = !!user && (name.trim() !== user.name || email.trim() !== user.email);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!user) return;
    const next: typeof errors = {};
    if (!name.trim()) next.name = 'Name can’t be empty';
    else if (name.length > 200) next.name = 'Keep it under 200 characters';
    if (!EMAIL_RE.test(email.trim())) next.email = 'Enter a valid email';
    setErrors(next);
    if (next.name || next.email) return;

    const patch: { name?: string; email?: string } = {};
    if (name.trim() !== user.name) patch.name = name.trim();
    if (email.trim() !== user.email) patch.email = email.trim();
    setBusy(true);
    try {
      await updateProfile(patch);
      toast({ tone: 'success', title: 'Profile updated' });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) setErrors({ email: 'Another account already uses this email' });
      else setErrors({ form: describeError(err, 'Users').detail });
    } finally {
      setBusy(false);
    }
  }

  const userId = claims?.sub ?? '';
  return (
    <>
      <PageHeader eyebrow="Account" title="Your profile" description="Manage your details and see how you’re signed in." />
      <div className="grid gap-6 lg:grid-cols-[1fr_360px]">
        <div className="space-y-6">
          <Card className="p-6">
            <h2 className="text-base font-semibold">Personal details</h2>
            <p className="mb-5 text-sm text-ink-500">Your sign-in email changes too if you update it.</p>
            {status === 'loading' && !user ? (
              <div className="space-y-4"><Skeleton className="h-11" /><Skeleton className="h-11" /></div>
            ) : !user ? (
              <p className="text-sm text-ink-500">Couldn’t load your profile from the Users service. Your session still works.</p>
            ) : (
              <form onSubmit={save} className="space-y-4" noValidate>
                {errors.form && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">{errors.form}</p>}
                <Field label="Full name" value={name} onChange={(e) => setName(e.target.value)} error={errors.name} autoComplete="name" />
                <Field label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} error={errors.email} autoComplete="email" />
                <div className="flex items-center gap-3 pt-1">
                  <Button type="submit" loading={busy} disabled={!dirty} icon={<Save className="size-4" />}>Save changes</Button>
                  {dirty && (
                    <Button type="button" variant="ghost" onClick={() => { setName(user.name); setEmail(user.email); setErrors({}); }}>Discard</Button>
                  )}
                </div>
              </form>
            )}
          </Card>

          <Card className="p-6">
            <h2 className="text-base font-semibold">Roles</h2>
            <p className="mb-5 text-sm text-ink-500">Roles decide what you can do. Only an admin can change them.</p>
            <ul className="grid gap-3 sm:grid-cols-2">
              {(user?.roles ?? roles).map((r) => (
                <li key={r} className="rounded-xl p-4 ring-1 ring-ink-100">
                  <RoleBadge role={r} />
                  <p className="mt-2 text-sm text-ink-600">{ROLE_INFO[r as Role]?.description ?? 'Custom role'}</p>
                </li>
              ))}
            </ul>
          </Card>
        </div>

        <div className="space-y-6">
          <Card className="p-6">
            <h2 className="text-base font-semibold">Account ID</h2>
            <p className="mt-1 text-sm text-ink-500">Send this to an admin when you need a promoter or venue-manager role.</p>
            <div className="mt-4 flex items-center gap-2 rounded-lg bg-ink-50 p-2 pl-3 ring-1 ring-ink-100">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink-700">{userId}</code>
              <CopyButton value={userId} />
            </div>
          </Card>

          <Card className="p-6">
            <h2 className="flex items-center gap-2 text-base font-semibold"><KeyRound className="size-4 text-ink-400" /> Session</h2>
            <dl className="mt-4 space-y-3 text-sm">
              {claims?.iat && <Row k="Signed in" v={`${formatDate(claims.iat * 1000)}`} />}
              {claims?.exp && <Row k="Expires" v={`${relativeTime(claims.exp * 1000)}`} />}
              <Row k="Token roles" v={roles.join(', ') || '—'} />
              {claims?.iss && <Row k="Issuer" v={String(claims.iss)} mono />}
            </dl>
            <div className="mt-5 flex flex-wrap gap-2">
              {token && <CopyButton value={token} label="Copy access token" className="ring-1 ring-ink-200" />}
              <Button variant="secondary" size="sm" icon={<LogOut className="size-3.5" />} onClick={() => { logout(); navigate('/login'); }}>Sign out</Button>
            </div>
            <p className="mt-3 text-xs text-ink-400">Use the token as <code className="font-mono">Authorization: Bearer …</code> when testing with curl. Don’t share it.</p>
          </Card>
        </div>
      </div>
    </>
  );
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-ink-500">{k}</dt>
      <dd className={mono ? 'truncate font-mono text-xs text-ink-700' : 'text-right font-medium text-ink-800'} title={v}>{v}</dd>
    </div>
  );
}
