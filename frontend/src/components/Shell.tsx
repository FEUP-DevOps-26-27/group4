import { useEffect, useState, type ComponentType } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import {
  Activity, Building2, CalendarDays, CreditCard, House, LogIn, LogOut, Megaphone, Menu, ScrollText, Sparkles, Star,
  Store, Terminal, Ticket, Timer, UserCog, X,
} from 'lucide-react';
import { useAuth } from '../lib/auth';
import { IS_MOCK } from '../lib/config';
import { msUntilExpiry } from '../lib/jwt';
import { Button, cx } from './ui';

interface NavItem {
  to: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  /** undefined: everyone; [] : any signed-in user; [...roles]: any of these roles */
  roles?: string[];
}
const SECTIONS: { title: string; items: NavItem[] }[] = [
  {
    title: 'Explore',
    items: [
      { to: '/', label: 'Home', icon: House, roles: [] },
      { to: '/events', label: 'Discover events', icon: CalendarDays },
    ],
  },
  {
    title: 'My account',
    items: [
      { to: '/tickets', label: 'My tickets', icon: Ticket, roles: [] },
      { to: '/billing', label: 'Billing', icon: CreditCard, roles: [] },
      { to: '/reviews', label: 'Reviews', icon: Star, roles: [] },
    ],
  },
  {
    title: 'Promoter',
    items: [
      { to: '/studio', label: 'Event studio', icon: Megaphone, roles: ['promoter'] },
      { to: '/venues', label: 'Venues', icon: Building2, roles: ['promoter', 'venue-manager', 'admin'] },
    ],
  },
  {
    title: 'Venue manager',
    items: [
      { to: '/my-venues', label: 'My venues', icon: Store, roles: ['venue-manager'] },
    ],
  },
  {
    title: 'Admin',
    items: [
      { to: '/admin/users', label: 'Users', icon: UserCog, roles: ['admin'] },
      { to: '/admin/activity', label: 'Activity log', icon: ScrollText, roles: ['admin'] },
      { to: '/status', label: 'System status', icon: Activity, roles: ['admin'] },
      { to: '/console', label: 'API console', icon: Terminal, roles: ['admin'] },
    ],
  },
];

function useCountdown() {
  const { claims } = useAuth();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);
  void now;
  return msUntilExpiry(claims);
}

function SessionTimer() {
  const ms = useCountdown();
  if (!isFinite(ms)) return null;
  const mins = Math.max(0, Math.ceil(ms / 60_000));
  const low = mins <= 10;
  return (
    <div
      className={cx('flex items-center gap-1.5 text-xs', low ? 'text-amber-300' : 'text-ink-400')}
      title="Tokens last 1 hour. You'll be signed out when it expires."
    >
      <Timer className="size-3.5" aria-hidden />
      {mins <= 1 ? 'Session ends in under a minute' : `Session: ${mins} min left`}
    </div>
  );
}

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const { token, user, claims, hasRole, logout } = useAuth();
  const navigate = useNavigate();
  const signedIn = !!token;
  const visible = (it: NavItem) => (it.roles === undefined ? true : !signedIn ? false : it.roles.length === 0 || hasRole(...it.roles));
  const name = user?.name ?? 'Signed in';
  const initials = name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();

  return (
    <div className="flex h-full flex-col bg-ink-950 text-ink-200">
      <div className="flex items-center gap-2.5 px-5 pb-6 pt-6">
        <div className="grid size-9 place-items-center rounded-xl bg-gradient-to-br from-brand-400 to-brand-600 shadow-lg shadow-brand-600/30">
          <Ticket className="size-5 text-white" aria-hidden />
        </div>
        <div>
          <p className="text-[15px] font-bold leading-tight tracking-tight text-white">DCN Events</p>
          <p className="text-[11px] leading-tight text-ink-400">Event management platform</p>
        </div>
      </div>

      {IS_MOCK && (
        <div className="mx-4 mb-4 flex items-center gap-2 rounded-lg bg-white/5 px-3 py-2 text-xs text-ink-300 ring-1 ring-white/10">
          <Sparkles className="size-3.5 text-brand-300" aria-hidden />
          Demo mode, simulated data
        </div>
      )}

      <nav className="flex-1 space-y-6 overflow-y-auto px-3 pb-6" aria-label="Main">
        {SECTIONS.map((s) => {
          const items = s.items.filter(visible);
          if (!items.length) return null;
          return (
            <div key={s.title}>
              <p className="mb-1.5 px-3 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-500">{s.title}</p>
              <ul className="space-y-0.5">
                {items.map((it) => (
                  <li key={it.to}>
                    <NavLink
                      to={it.to}
                      end={it.to === '/'}
                      onClick={onNavigate}
                      className={({ isActive }) =>
                        cx(
                          'group flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                          isActive ? 'bg-white/10 text-white' : 'text-ink-300 hover:bg-white/5 hover:text-white',
                        )
                      }
                    >
                      {({ isActive }) => (
                        <>
                          <it.icon className={cx('size-[18px]', isActive ? 'text-brand-300' : 'text-ink-500 group-hover:text-ink-300')} />
                          {it.label}
                        </>
                      )}
                    </NavLink>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </nav>

      <div className="border-t border-white/10 p-3">
        {signedIn ? (
          <>
            <NavLink
              to="/profile"
              onClick={onNavigate}
              className={({ isActive }) => cx('flex items-center gap-3 rounded-lg p-2 transition-colors', isActive ? 'bg-white/10' : 'hover:bg-white/5')}
            >
              <div className="grid size-9 shrink-0 place-items-center rounded-full bg-gradient-to-br from-violet-400 to-brand-400 text-sm font-bold text-white">
                {initials || '?'}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-white">{name}</p>
                <p className="truncate text-xs text-ink-400">{user?.email ?? claims?.sub}</p>
              </div>
            </NavLink>
            <div className="mt-2 flex items-center justify-between px-2">
              <SessionTimer />
              <button
                onClick={() => {
                  logout();
                  navigate('/login');
                }}
                className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-ink-400 hover:bg-white/5 hover:text-white"
              >
                <LogOut className="size-3.5" /> Sign out
              </button>
            </div>
          </>
        ) : (
          <div className="space-y-2 p-2">
            <p className="text-xs text-ink-400">Sign in to reserve tickets, pay and leave reviews.</p>
            <Button className="w-full" icon={<LogIn className="size-4" />} onClick={() => { onNavigate?.(); navigate('/login'); }}>
              Sign in
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function StaleRolesBanner() {
  const { rolesStale, user, logout } = useAuth();
  const navigate = useNavigate();
  if (!rolesStale || !user) return null;
  return (
    <div className="border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900 sm:px-8">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-1">
        <span>
          <strong>Your roles changed</strong> to {user.roles.join(', ')}. Sign in again so the gateway uses them.
        </span>
        <button
          className="font-semibold underline underline-offset-2 hover:no-underline"
          onClick={() => {
            logout();
            navigate('/login', { state: { email: user.email } });
          }}
        >
          Sign in again
        </button>
      </div>
    </div>
  );
}

export function Shell() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);
  useEffect(() => {
    window.scrollTo(0, 0); // braces matter: scrollTo can return a Promise, which React would treat as a cleanup
  }, [location.pathname]);

  return (
    <div className="min-h-dvh lg:pl-[264px]">
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-[264px] lg:block">
        <Sidebar />
      </aside>

      {/* Mobile top bar */}
      <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-ink-100 bg-white/90 px-4 backdrop-blur lg:hidden">
        <button onClick={() => setOpen(true)} className="-ml-1 rounded-lg p-2 text-ink-600 hover:bg-ink-100" aria-label="Open menu">
          <Menu className="size-5" />
        </button>
        <span className="font-bold tracking-tight">DCN Events</span>
      </header>
      {open && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="fade-in absolute inset-0 bg-ink-950/50" onClick={() => setOpen(false)} />
          <div className="absolute inset-y-0 left-0 w-[280px] shadow-2xl">
            <Sidebar onNavigate={() => setOpen(false)} />
            <button onClick={() => setOpen(false)} className="absolute right-3 top-6 rounded-lg p-1.5 text-ink-400 hover:bg-white/10" aria-label="Close menu">
              <X className="size-5" />
            </button>
          </div>
        </div>
      )}

      <StaleRolesBanner />
      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-8 sm:py-10">
        <Outlet />
      </main>
    </div>
  );
}
