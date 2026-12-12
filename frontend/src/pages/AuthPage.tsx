import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { ArrowRight, CalendarDays, Check, CreditCard, Megaphone, ShieldCheck, Sparkles, Ticket } from 'lucide-react';
import { ApiError, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { IS_MOCK } from '../lib/config';
import { DEMO_ACCOUNTS } from '../lib/mock';
import { Button, Field, PasswordField, Tabs, cx } from '../components/ui';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const bytes = (s: string) => new TextEncoder().encode(s).length;

export function AuthPage({ mode }: { mode: 'login' | 'register' }) {
  const { token, login, register } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const state = (location.state ?? {}) as { from?: string; email?: string };
  const [tab, setTab] = useState(mode);
  const [name, setName] = useState('');
  const [email, setEmail] = useState(state.email ?? '');
  const [password, setPassword] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<{ title: string; detail: string; switchTo?: 'login' } | null>(null);

  if (token) return <Navigate to={state.from ?? '/'} replace />;

  const isRegister = tab === 'register';
  const pwBytes = bytes(password);
  const errors = {
    name: isRegister && !name.trim() ? 'Enter your name' : isRegister && name.length > 200 ? 'Keep it under 200 characters' : null,
    email: !email.trim() ? 'Enter your email' : !EMAIL_RE.test(email.trim()) ? 'That doesn’t look like an email address' : null,
    password: !password
      ? 'Enter your password'
      : isRegister && password.length < 8 ? 'Use at least 8 characters'
      : isRegister && pwBytes > 72 ? 'Too long: passwords are limited to 72 bytes' : null,
  };
  const valid = !errors.name && !errors.email && !errors.password;

  const switchTab = (t: 'login' | 'register') => {
    setTab(t);
    setFormError(null);
    setTouched(false);
    navigate(t === 'login' ? '/login' : '/register', { replace: true, state: location.state });
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    setFormError(null);
    if (!valid) return;
    setBusy(true);
    try {
      if (isRegister) await register(name.trim(), email.trim(), password);
      else await login(email.trim(), password);
      navigate(state.from ?? '/', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && !isRegister) {
        setFormError({ title: 'Email or password is incorrect', detail: 'Check them and try again.' });
      } else if (err instanceof ApiError && err.status === 409) {
        setFormError({ title: 'This email already has an account', detail: 'Sign in instead, or use another email.', switchTo: 'login' });
      } else {
        setFormError(describeError(err, 'Users'));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-dvh lg:grid-cols-[1.05fr_1fr]">
      {/* Brand panel */}
      <aside className="stage-glow relative hidden overflow-hidden p-12 text-white lg:flex lg:flex-col">
        <div className="flex items-center gap-2.5">
          <div className="grid size-10 place-items-center rounded-xl bg-gradient-to-br from-brand-400 to-brand-600 shadow-lg shadow-brand-600/40">
            <Ticket className="size-5" />
          </div>
          <span className="text-lg font-bold tracking-tight">DCN Events</span>
        </div>
        <div className="my-auto max-w-md">
          <h1 className="text-[44px] font-bold leading-[1.05] tracking-tight">
            Every event,
            <br />
            <span className="bg-gradient-to-r from-brand-300 to-violet-300 bg-clip-text text-transparent">one platform.</span>
          </h1>
          <p className="mt-5 text-lg text-ink-300">Find events, reserve tickets, pay, and run events, all with one account.</p>
          <ul className="mt-10 space-y-4">
            {[
              { icon: CalendarDays, t: 'Discover', d: 'Browse the full events catalogue, no account needed.' },
              { icon: CreditCard, t: 'Reserve & pay', d: 'Tickets, invoices and payments in one place.' },
              { icon: Megaphone, t: 'Run events', d: 'Promoters request places, publish events and follow their reviews.' },
              { icon: ShieldCheck, t: 'Secure by default', d: 'Signed tokens checked at the gateway on every request.' },
            ].map(({ icon: I, t, d }) => (
              <li key={t} className="flex gap-4">
                <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-white/10 ring-1 ring-white/15">
                  <I className="size-5 text-brand-200" />
                </div>
                <div>
                  <p className="font-semibold">{t}</p>
                  <p className="text-sm text-ink-400">{d}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className="text-xs text-ink-500">DCN · Group 4 · Users service & API Gateway</p>
      </aside>

      {/* Form */}
      <main className="flex flex-col bg-white">
        <div className="flex items-center justify-between p-6 lg:justify-end">
          <div className="flex items-center gap-2 lg:hidden">
            <div className="grid size-8 place-items-center rounded-lg bg-gradient-to-br from-brand-400 to-brand-600">
              <Ticket className="size-4 text-white" />
            </div>
            <span className="font-bold tracking-tight">DCN Events</span>
          </div>
          <Link to="/events" className="group inline-flex items-center gap-1 text-sm font-medium text-ink-500 hover:text-ink-900">
            Browse events as a guest <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
          </Link>
        </div>

        <div className="flex flex-1 items-center justify-center px-6 pb-16">
          <div className="fade-in w-full max-w-[400px]">
            <h2 className="text-2xl font-bold tracking-tight">{isRegister ? 'Create your account' : 'Welcome back'}</h2>
            <p className="mt-1.5 text-ink-500">{isRegister ? 'It takes less than a minute.' : 'Sign in to manage your tickets and events.'}</p>

            <div className="mt-7">
              <Tabs
                value={tab}
                onChange={switchTab}
                items={[{ value: 'login', label: 'Sign in' }, { value: 'register', label: 'Create account' }]}
              />
            </div>

            <form onSubmit={submit} noValidate className="mt-6 space-y-4">
              {formError && (
                <div role="alert" className="rounded-xl bg-rose-50 p-3.5 text-sm ring-1 ring-rose-100">
                  <p className="font-semibold text-rose-900">{formError.title}</p>
                  <p className="text-rose-800/80">
                    {formError.detail}{' '}
                    {formError.switchTo && (
                      <button type="button" className="font-semibold underline" onClick={() => switchTab('login')}>Sign in</button>
                    )}
                  </p>
                </div>
              )}
              {isRegister && (
                <Field label="Full name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} error={touched ? errors.name : null} placeholder="Ada Lovelace" />
              )}
              <Field label="Email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} error={touched ? errors.email : null} placeholder="you@example.com" />
              <PasswordField
                label="Password"
                autoComplete={isRegister ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                error={touched ? errors.password : null}
                hint={
                  isRegister && (
                    <span className="flex gap-4">
                      <Req ok={password.length >= 8}>8+ characters</Req>
                      <Req ok={!!password && pwBytes <= 72}>Up to 72 bytes</Req>
                    </span>
                  )
                }
              />
              <Button type="submit" size="lg" className="w-full" loading={busy}>
                {isRegister ? 'Create account' : 'Sign in'}
              </Button>
              {isRegister && <p className="text-center text-xs text-ink-500">New accounts start with the <strong>Client</strong> role. An admin can grant others.</p>}
            </form>

            {IS_MOCK && !isRegister && (
              <div className="mt-8 rounded-2xl border border-dashed border-ink-200 p-4">
                <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-ink-500">
                  <Sparkles className="size-3.5 text-brand-500" /> Demo accounts
                </p>
                <div className="mt-3 grid grid-cols-3 gap-2">
                  {DEMO_ACCOUNTS.map((a) => (
                    <button
                      key={a.email}
                      type="button"
                      onClick={() => {
                        setEmail(a.email);
                        setPassword(a.password);
                        setFormError(null);
                      }}
                      className={cx(
                        'rounded-lg px-3 py-2 text-left text-sm ring-1 transition-colors',
                        email === a.email ? 'bg-brand-50 ring-brand-200' : 'ring-ink-100 hover:bg-ink-50',
                      )}
                    >
                      <span className="block font-semibold text-ink-800">{a.label}</span>
                      <span className="block truncate text-xs text-ink-500">{a.email}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}

function Req({ ok, children }: { ok: boolean; children: string }) {
  return (
    <span className={cx('inline-flex items-center gap-1', ok ? 'text-emerald-600' : 'text-ink-500')}>
      <Check className={cx('size-3.5', ok ? 'opacity-100' : 'opacity-30')} /> {children}
    </span>
  );
}
