import { useMemo, useState, type ComponentType } from 'react';
import { Link, useNavigate } from 'react-router';
import { ArrowRight, Building2, CalendarDays, CalendarPlus, CreditCard, ScrollText, Sparkles, Star, Store, Ticket, UserCog } from 'lucide-react';
import { useAuth } from '../lib/auth';
import { IS_MOCK } from '../lib/config';
import type { G2Event, Page } from '../lib/events';
import { useApi } from '../lib/useApi';
import { Callout, Card, ErrorState, RoleBadge, Skeleton } from '../components/ui';
import { EventCard } from './EventsPage';

interface Action {
  to: string;
  title: string;
  text: string;
  icon: ComponentType<{ className?: string }>;
  roles?: string[];
}
const ACTIONS: Action[] = [
  { to: '/events', title: 'Discover events', text: 'Browse what’s on and reserve seats.', icon: CalendarDays },
  { to: '/tickets', title: 'My tickets', text: 'Your tickets: return them or review the event.', icon: Ticket },
  { to: '/billing', title: 'Billing', text: 'Your invoices and refunds.', icon: CreditCard },
  { to: '/reviews', title: 'Reviews', text: 'See what attendees think.', icon: Star },
  { to: '/studio', title: 'Event studio', text: 'Publish and manage your events.', icon: CalendarPlus, roles: ['promoter'] },
  { to: '/venues', title: 'Venues', text: 'Venues for events, with their ratings and reviews.', icon: Building2, roles: ['promoter', 'venue-manager', 'admin'] },
  { to: '/my-venues', title: 'My venues', text: 'Your venues: details, listing and bookings.', icon: Store, roles: ['venue-manager'] },
  { to: '/admin/users', title: 'Users', text: 'Find accounts, grant roles, suspend.', icon: UserCog, roles: ['admin'] },
  { to: '/admin/activity', title: 'Activity log', text: 'Sign-ins, failed attempts and admin actions.', icon: ScrollText, roles: ['admin'] },
];

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

export function HomePage() {
  const { user, roles, hasRole } = useAuth();
  // G2 search lists PUBLISHED events only; "from" keeps it to what has not started yet.
  const [from] = useState(() => new Date().toISOString());
  const events = useApi<Page<G2Event>>(`/events?from=${encodeURIComponent(from)}&page=1&limit=12`);
  const navigate = useNavigate();
  const upcoming = useMemo(
    () =>
      (Array.isArray(events.data?.items) ? events.data.items : [])
        .slice()
        .sort((a, b) => a.startDateTime.localeCompare(b.startDateTime))
        .slice(0, 3),
    [events.data],
  );
  const firstName = user?.name.split(/\s+/)[0];
  const actions = ACTIONS.filter((a) => !a.roles || hasRole(...a.roles));
  const elevated = roles.some((r) => r !== 'client');

  return (
    <div className="space-y-10">
      <section className="stage-glow relative overflow-hidden rounded-3xl p-8 text-white sm:p-10">
        <p className="text-sm font-medium text-brand-200">{greeting()}{firstName ? `, ${firstName}` : ''}</p>
        <h1 className="mt-1 max-w-xl text-3xl font-bold tracking-tight sm:text-4xl">What are we doing tonight?</h1>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {roles.map((r) => <RoleBadge key={r} role={r} />)}
        </div>
        <div className="mt-7 flex flex-wrap gap-3">
          <Link to="/events" className="inline-flex h-11 items-center gap-2 rounded-lg bg-white px-5 text-sm font-semibold text-ink-900 hover:bg-ink-100">
            Browse events <ArrowRight className="size-4" />
          </Link>
          <Link to="/tickets" className="inline-flex h-11 items-center gap-2 rounded-lg bg-white/10 px-5 text-sm font-semibold text-white ring-1 ring-white/20 hover:bg-white/15">
            <Ticket className="size-4" /> My tickets
          </Link>
        </div>
      </section>

      {IS_MOCK && (
        <Callout tone="brand" icon={<Sparkles className="size-5 text-brand-600" />} title="You’re in demo mode">
          Everything runs in your browser with sample data. Sign in with the demo admin to try role management, or set <code className="rounded bg-white/70 px-1 font-mono text-xs">VITE_API_URL</code> to use the real gateway.
        </Callout>
      )}

      {!elevated && (
        <Callout tone="info" title="Promoting events or managing a venue?">
          Ask an admin to grant you a role. Share your account ID from your <Link to="/profile" className="font-semibold underline">profile</Link>.
        </Callout>
      )}

      <section>
        <h2 className="mb-4 text-lg font-semibold tracking-tight">Jump back in</h2>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {actions.map((a) => (
            <Link key={a.to} to={a.to} className="group">
              <Card className="flex h-full items-start gap-4 p-5 transition-all group-hover:-translate-y-0.5 group-hover:shadow-md">
                <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-600 ring-1 ring-brand-100">
                  <a.icon className="size-5" />
                </div>
                <div className="min-w-0">
                  <p className="font-semibold text-ink-900 group-hover:text-brand-700">{a.title}</p>
                  <p className="mt-0.5 text-sm text-ink-500">{a.text}</p>
                </div>
              </Card>
            </Link>
          ))}
        </div>
      </section>

      <section>
        <div className="mb-4 flex items-end justify-between">
          <h2 className="text-lg font-semibold tracking-tight">Coming up</h2>
          <Link to="/events" className="text-sm font-semibold text-brand-700 hover:underline">See all</Link>
        </div>
        {events.loading && !events.data ? (
          <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-72" />)}</div>
        ) : events.error ? (
          <Card><ErrorState error={events.error} owner="G2 Events" onRetry={events.reload} /></Card>
        ) : upcoming.length === 0 ? (
          <Card className="p-8 text-center text-sm text-ink-500">Nothing scheduled yet.</Card>
        ) : (
          <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
            {upcoming.map((e) => (
              <EventCard key={e.eventId} event={e} onOpen={() => navigate(`/events?event=${encodeURIComponent(e.eventId)}`)} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
