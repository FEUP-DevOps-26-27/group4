import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { Building2, CalendarClock, CalendarPlus, CreditCard, Plus, QrCode, Search, Star, Ticket, Undo2 } from 'lucide-react';
import { VenueCard } from './VenuesPages';
import { ReviewForm, ReviewList, ReviewsDrawer, ratingLabel, type ReviewsTarget } from '../components/Reviews';
import { isConcluded } from '../lib/events';
import { VENUE_TYPES, addDays, amount, dayOf, freeStarts, toAmount, typeLabel, type Venue } from '../lib/venues';
import { api, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatMoney, shortId } from '../lib/format';
import { useToast } from '../lib/toast';
import { asList, useApi } from '../lib/useApi';
import { ResourceView, RecordDrawer } from '../components/ResourceView';
import { Button, Card, Drawer, EmptyState, ErrorState, Field, PageHeader, Select, Skeleton, StatusBadge, Tabs, cx } from '../components/ui';

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));

// ---------------- My tickets (G3 Ticketing) ----------------
export function TicketsPage() {
  const [tab, setTab] = useState<'tickets' | 'reservations'>('tickets');
  return (
    <>
      <PageHeader eyebrow="G3 Ticketing" title="My tickets" description="Your tickets and the reservations they came from." actions={<Link to="/events"><Button variant="secondary" icon={<Ticket className="size-4" />}>Find events</Button></Link>} />
      <div className="mb-5">
        <Tabs value={tab} onChange={setTab} items={[{ value: 'tickets', label: 'Tickets' }, { value: 'reservations', label: 'Reservations' }]} />
      </div>
      {tab === 'tickets' ? (
        <TicketWallet />
      ) : (
        <ResourceView path="/reservations" owner="G3 Ticketing" emptyTitle="No reservations yet" emptyText="Reserve tickets from any event page." emptyAction={<Link to="/events"><Button size="sm">Browse events</Button></Link>} />
      )}
    </>
  );
}

function TicketWallet() {
  const { data, error, loading, reload } = useApi<unknown>('/tickets');
  const toast = useToast();
  const [open, setOpen] = useState<Row | null>(null);
  const [returning, setReturning] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<Row | null>(null);
  const rows = asList(data);

  // Return a ticket before the event: the seat goes back on sale and the price is refunded
  // (POST /tickets/{id}/return · G3 Ticketing, refund by G3 Billing).
  async function giveBack(t: Row) {
    const id = s(t.ticket_id ?? t.id);
    const price = typeof t.price === 'number' ? formatMoney(t.price, s(t.currency) || 'EUR') : 'the ticket price';
    if (!confirm(`Return your ticket for “${s(t.event_title ?? t.title)}”? You’ll get ${price} back.`)) return;
    setReturning(id);
    try {
      const res = await api<{ refund?: Row }>('POST', `/tickets/${encodeURIComponent(id)}/return`);
      const amount = typeof res?.refund?.amount === 'number' ? formatMoney(Math.abs(res.refund.amount), s(res.refund.currency) || 'EUR') : undefined;
      toast({ tone: 'success', title: 'Ticket returned', detail: amount ? `${amount} refunded` : undefined });
      reload();
    } catch (e) {
      const { title, detail } = describeError(e, 'G3 Ticketing');
      toast({ tone: 'error', title, detail });
    } finally {
      setReturning(null);
    }
  }

  if (loading && data === undefined) {
    return <div className="grid gap-4 md:grid-cols-2">{[0, 1].map((i) => <Skeleton key={i} className="h-36" />)}</div>;
  }
  if (error) return <Card><ErrorState error={error} owner="G3 Ticketing" onRetry={reload} /></Card>;
  if (!rows) return <ResourceView path="/tickets" owner="G3 Ticketing" emptyTitle="No tickets" />;
  if (rows.length === 0) {
    return (
      <Card>
        <EmptyState icon={<Ticket className="size-6" />} title="No tickets yet" action={<Link to="/events"><Button size="sm">Browse events</Button></Link>}>
          Tickets show up here once a reservation is confirmed.
        </EmptyState>
      </Card>
    );
  }
  const when = (t: Row) => s(t.starts_at ?? t.event_date ?? t.date);
  const isPast = (t: Row) => isConcluded(s(t.event_status) || null, when(t) || null);
  const upcoming = rows.filter((t) => !isPast(t)).sort((a, b) => when(a).localeCompare(when(b)));
  const past = rows.filter(isPast).sort((a, b) => when(b).localeCompare(when(a)));

  const card = (t: Row, i: number) => {
    const id = s(t.ticket_id ?? t.id ?? t.code);
    const title = s(t.event_title ?? t.event_name ?? t.title ?? (t.event as Row | undefined)?.title) || 'Ticket';
    const date = when(t);
    const past = isPast(t);
    const valid = /^(valid|active|issued|confirmed)$/i.test(s(t.status) || 'valid');
    const eventId = s(t.event_id ?? (t.event as Row | undefined)?.event_id);
    return (
      <div key={id || i} className={cx('ticket-notch fade-in flex overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-ink-100', !valid && 'opacity-70')}>
        <div className="flex flex-1 flex-col p-5">
          <button onClick={() => setOpen(t)} className="text-left">
            <p className="text-xs font-semibold uppercase tracking-wider text-brand-600">{!valid ? s(t.status) : past ? 'Past event' : 'Admit one'}</p>
            <h3 className="mt-1 text-lg font-semibold leading-snug text-ink-900 hover:underline">{title}</h3>
            {date && <p className="mt-1 text-sm text-ink-500">{formatDate(date)}</p>}
          </button>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs font-medium text-ink-500">
            {t.status !== undefined && <StatusBadge value={s(t.status)} />}
            {t.section !== undefined && <span>{s(t.section)}</span>}
            {t.seat !== undefined && <span>Seat {s(t.seat)}</span>}
            {typeof t.price === 'number' && <span>{formatMoney(t.price, s(t.currency) || 'EUR')}</span>}
          </div>
          {valid && (
            <div className="mt-auto flex flex-wrap gap-2 pt-4">
              {!past && <Button size="sm" variant="secondary" icon={<Undo2 className="size-3.5" />} loading={returning === id} onClick={() => giveBack(t)}>Return ticket</Button>}
              {past && eventId && <Button size="sm" variant="secondary" icon={<Star className="size-3.5" />} onClick={() => setReviewing(t)}>Write a review</Button>}
            </div>
          )}
        </div>
        <div className="flex w-28 flex-col items-center justify-center gap-2 border-l-2 border-dashed border-ink-100 bg-ink-25 p-3">
          <QrCode className="size-12 text-ink-800" aria-hidden />
          <span className="font-mono text-[10px] text-ink-500">{shortId(id)}</span>
        </div>
      </div>
    );
  };

  return (
    <>
      {upcoming.length > 0 && <div className="grid gap-4 md:grid-cols-2">{upcoming.map(card)}</div>}
      {past.length > 0 && (
        <>
          <h2 className="mb-3 mt-8 text-sm font-semibold text-ink-900">Past events: review the event and its venue</h2>
          <div className="grid gap-4 md:grid-cols-2">{past.map(card)}</div>
        </>
      )}
      <RecordDrawer row={open} owner="G3 Ticketing" onClose={() => setOpen(null)} />
      <Drawer open={!!reviewing} onClose={() => setReviewing(null)} title={`Review “${s(reviewing?.event_title ?? reviewing?.title)}”`} subtitle="POST /reviews · G1 Reviews">
        {reviewing && (
          <ReviewForm
            eventId={s(reviewing.event_id ?? (reviewing.event as Row | undefined)?.event_id)}
            hasVenue
            onDone={() => setReviewing(null)}
          />
        )}
      </Drawer>
    </>
  );
}

// ---------------- Billing (G3 Billing) ----------------
export function BillingPage() {
  const { hasRole } = useAuth();
  const toast = useToast();
  const canSeeCharges = hasRole('promoter', 'admin');
  const [tab, setTab] = useState<'invoices' | 'payments' | 'charges'>('invoices');
  const [paying, setPaying] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  async function pay(row: Row, reload: () => void) {
    const id = s(row.invoice_id ?? row.id);
    setPaying(id);
    try {
      await api('POST', '/payments', { body: { invoice_id: id } });
      toast({ tone: 'success', title: 'Payment successful', detail: typeof row.amount === 'number' ? formatMoney(row.amount, s(row.currency) || 'EUR') : undefined });
      reload();
      setVersion((v) => v + 1);
    } catch (e) {
      const { title, detail } = describeError(e, 'G3 Billing');
      toast({ tone: 'error', title, detail });
    } finally {
      setPaying(null);
    }
  }

  return (
    <>
      <PageHeader eyebrow="G3 Billing" title="Billing" description="Invoices for your reservations and the payments you’ve made." />
      <div className="mb-5">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: 'invoices', label: 'Invoices' },
            { value: 'payments', label: 'Payments' },
            ...(canSeeCharges ? [{ value: 'charges' as const, label: 'Venue charges' }] : []),
          ]}
        />
      </div>
      {tab === 'invoices' && (
        <ResourceView
          path="/invoices"
          owner="G3 Billing"
          emptyTitle="No invoices"
          emptyText="Invoices are issued when you reserve tickets."
          actions={(row, reload) =>
            /^(due|pending|unpaid|open|overdue)$/i.test(s(row.status)) ? (
              <Button size="sm" icon={<CreditCard className="size-3.5" />} loading={paying === s(row.invoice_id ?? row.id)} onClick={() => pay(row, reload)}>
                Pay {typeof row.amount === 'number' ? formatMoney(row.amount, s(row.currency) || 'EUR') : ''}
              </Button>
            ) : null
          }
        />
      )}
      {tab === 'payments' && <ResourceView path="/payments" owner="G3 Billing" emptyTitle="No payments yet" emptyText="Paid invoices appear here." version={version} />}
      {tab === 'charges' && <ResourceView path="/venue-charges" owner="G3 Billing" emptyTitle="No venue charges" />}
    </>
  );
}

// ---------------- Reviews (G1) ----------------
// Your reviews (to edit or delete them) and everyone's, newest first. G1 lists reviews by author
// (?userId=) or all of them; each one rates an event or the venue it took place in.
export function ReviewsPage() {
  const { claims } = useAuth();
  const [tab, setTab] = useState<'mine' | 'all'>('mine');
  return (
    <>
      <PageHeader eyebrow="G1 Reviews" title="Reviews" description="What people say about past events and their venues. To write one, go to My tickets: events you attended have a “Write a review” button." actions={<Link to="/tickets"><Button variant="secondary">My tickets</Button></Link>} />
      <div className="mb-5">
        <Tabs value={tab} onChange={setTab} items={[{ value: 'mine', label: 'Your reviews' }, { value: 'all', label: 'Everyone’s' }]} />
      </div>
      <Card className="p-5">
        {tab === 'mine' && claims?.sub
          ? <ReviewList key="mine" scope={{ user: claims.sub }} empty="You haven’t reviewed anything yet." />
          : <ReviewList key="all" scope="all" empty="No reviews yet. They appear once attendees rate an event." />}
      </Card>
    </>
  );
}

// ---------------- Event studio (G2), for promoters ----------------
// What a promoter can do (requirements): find venues for an event in Places (G5), see the venues' ratings
// and, if asked, their reviews, see the ratings and reviews of their own events, and postpone an event.
export function EventStudioPage() {
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [version, setVersion] = useState(0);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [postponing, setPostponing] = useState<Row | null>(null);
  const [reviewing, setReviewing] = useState<ReviewsTarget | null>(null);
  const refresh = () => setVersion((v) => v + 1);

  async function cancel(row: Row, reload: () => void) {
    const id = s(row.event_id ?? row.id);
    if (!confirm(`Cancel “${s(row.title ?? row.name)}”? Ticket holders will see it as cancelled.`)) return;
    setCancelling(id);
    try {
      await api('DELETE', `/events/${encodeURIComponent(id)}`);
      toast({ tone: 'success', title: 'Event cancelled' });
      reload();
    } catch (e) {
      const { title, detail } = describeError(e, 'G2 Events');
      toast({ tone: 'error', title, detail });
    } finally {
      setCancelling(null);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="G2 Events"
        title="Event studio"
        description="Find venues for your events, follow their ratings and reviews, and postpone or cancel them."
        actions={<Button icon={<CalendarPlus className="size-4" />} onClick={() => setCreating(true)}>New event</Button>}
      />
      <ResourceView
        path="/me/events"
        owner="G2 Events"
        version={version}
        emptyTitle="You haven’t published any events"
        emptyText="Start with the number of people, the city and the dates: we’ll find venues that fit and are free."
        emptyAction={<Button size="sm" onClick={() => setCreating(true)}>New event</Button>}
        actions={(row, reload) => {
          const id = s(row.event_id ?? row.id);
          const status = s(row.status);
          const open = !/cancel|ended|finished|concluded/i.test(status) && !(row.starts_at && new Date(s(row.starts_at)).getTime() < Date.now());
          return (
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="sm" variant="secondary" icon={<Star className="size-3.5" />} onClick={() => setReviewing({ title: `Reviews · ${s(row.title ?? row.name)}`, scope: { event: id } })}>
                {ratingLabel(row)}
              </Button>
              {open && <Button size="sm" variant="secondary" icon={<CalendarClock className="size-3.5" />} onClick={() => setPostponing(row)}>Postpone</Button>}
              {open && <Button size="sm" variant="secondary" loading={cancelling === id} onClick={() => cancel(row, reload)}>Cancel event</Button>}
            </div>
          );
        }}
      />
      <NewEventDrawer open={creating} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); refresh(); }} />
      <PostponeDrawer event={postponing} onClose={() => setPostponing(null)} onDone={() => { setPostponing(null); refresh(); }} />
      <ReviewsDrawer target={reviewing} onClose={() => setReviewing(null)} />
    </>
  );
}

/** "YYYY-MM-DDTHH:MM" in local time, as a datetime-local input wants it. */
const toLocalInput = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

function PostponeDrawer({ event, onClose, onDone }: { event: Row | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [when, setWhen] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const current = event?.starts_at ? new Date(s(event.starts_at)) : null;

  const close = () => { setWhen(''); setErr(null); onClose(); };
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!event) return;
    setBusy(true);
    setErr(null);
    try {
      await api('PATCH', `/events/${encodeURIComponent(s(event.event_id ?? event.id))}`, { body: { starts_at: new Date(when).toISOString() } });
      toast({ tone: 'success', title: 'Event postponed', detail: formatDate(new Date(when)) });
      setWhen('');
      onDone();
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer
      open={!!event}
      onClose={close}
      title={`Postpone “${s(event?.title ?? event?.name)}”`}
      subtitle="PATCH /events/{id} · G2 Events"
      footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={close}>Keep the date</Button><Button type="submit" form="postpone" loading={busy} disabled={!when}>Postpone</Button></div>}
    >
      <form id="postpone" onSubmit={submit} className="space-y-4">
        {!!err && <ErrorState compact error={err} owner="G2 Events" />}
        {current && <p className="text-sm text-ink-600">Now on <span className="font-semibold text-ink-900">{formatDate(current)}</span>{(event?.venue as Row | undefined)?.name ? ` at ${s((event?.venue as Row).name)}` : ''}.</p>}
        <Field label="New date and time" type="datetime-local" required value={when} min={current ? toLocalInput(current) : undefined} onChange={(e) => setWhen(e.target.value)}
          hint="The event keeps its venue: G2 rebooks it with Places (G5), which refuses if the new days are taken. Ticket holders keep their tickets." />
      </form>
    </Drawer>
  );
}

// New event, in three steps. The promoter says how many people, where and when; the frontend searches
// Places (G5) for Listed venues that hold them and have enough free days in a row in that window
// (GET /venues?city&minCapacity&from&to&days), and reads each one's taken days
// (GET /venues/{id}/availability) to offer the possible start days. The promoter picks a venue and a day,
// sets the ticket prices and publishes (POST /events, G2), and G2 books the venue with G5.
interface Offer { venue: Venue; starts: string[] }
type LevelForm = { section: string; price: string; seats: string };

function NewEventDrawer({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const toast = useToast();
  const blank = { participants: '', city: '', date_from: '', date_to: '', days: '1', type: '', max_price: '', title: '', category: '', time: '20:00', description: '' };
  const [f, setF] = useState(blank);
  const [step, setStep] = useState<'ask' | 'choose' | 'details'>('ask');
  const [offers, setOffers] = useState<Offer[] | null>(null);
  const [choice, setChoice] = useState<{ venue: Venue; date: string } | null>(null);
  const [levels, setLevels] = useState<LevelForm[]>([]);
  const [reviewsFor, setReviewsFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const today = dayOf(new Date());
  const days = Math.max(1, Math.floor(Number(f.days) || 1));
  const participants = Math.floor(Number(f.participants) || 0);

  const close = () => { setF(blank); setStep('ask'); setOffers(null); setChoice(null); setLevels([]); setReviewsFor(null); setErr(null); onClose(); };

  async function ask(e: FormEvent) {
    e.preventDefault();
    const from = f.date_from;
    const to = f.date_to || addDays(from, days - 1);
    if (to < addDays(from, days - 1)) return setErr(new Error(`The dates leave room for fewer than ${days} day(s).`));
    setBusy(true);
    setErr(null);
    try {
      const q = new URLSearchParams({ city: f.city.trim(), minCapacity: String(participants), from, to, days: String(days) });
      if (f.type) q.set('type', f.type);
      if (Number(f.max_price) > 0) q.set('maxPricePerDay', toAmount(Number(f.max_price)));
      const found = (asList(await api<unknown>('GET', `/venues?${q}`)) ?? []) as unknown as Venue[];
      const withDays = await Promise.all(found.map(async (venue) => {
        const a = await api<{ takenDays?: string[] }>('GET', `/venues/${encodeURIComponent(venue.id)}/availability?firstDay=${from}&lastDay=${to}`);
        return { venue, starts: freeStarts(from, to, days, a?.takenDays ?? [], today) };
      }));
      setOffers(withDays.filter((o) => o.starts.length).sort((a, b) => (amount(a.venue.pricePerDay) ?? 0) - (amount(b.venue.pricePerDay) ?? 0)));
      setStep('choose');
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  function pick(venue: Venue, date: string) {
    setChoice({ venue, date });
    setLevels([{ section: 'General admission', price: '', seats: String(participants) }]);
    setStep('details');
    setErr(null);
  }

  const seatTotal = levels.reduce((n, l) => n + (Math.floor(Number(l.seats)) || 0), 0);
  const setLevel = (i: number, k: keyof LevelForm) => (e: { target: { value: string } }) => setLevels((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: e.target.value } : l)));

  async function publish(e: FormEvent) {
    e.preventDefault();
    if (!choice) return;
    setBusy(true);
    setErr(null);
    try {
      await api('POST', '/events', {
        body: {
          title: f.title.trim(), category: f.category.trim() || undefined, description: f.description.trim() || undefined,
          venue_id: choice.venue.id, starts_at: new Date(`${choice.date}T${f.time || '20:00'}`).toISOString(), days,
          ticket_prices: levels.map((l) => ({ section: l.section.trim(), price: Number(l.price) || 0, seats: Math.floor(Number(l.seats)) })),
        },
      });
      toast({ tone: 'success', title: 'Event published', detail: `${f.title} · ${choice.venue.name}` });
      close();
      onCreated();
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  const cost = choice ? (amount(choice.venue.pricePerDay) ?? 0) * days : 0;
  const footer =
    step === 'ask' ? (
      <div className="flex justify-end gap-2"><Button variant="secondary" onClick={close}>Cancel</Button><Button type="submit" form="venue-search" loading={busy} icon={<Search className="size-4" />}>Find venues</Button></div>
    ) : step === 'choose' ? (
      <div className="flex justify-between gap-2"><Button variant="secondary" onClick={() => { setStep('ask'); setErr(null); }}>Back</Button></div>
    ) : (
      <div className="flex justify-between gap-2"><Button variant="secondary" onClick={() => { setStep('choose'); setErr(null); }}>Back</Button><Button type="submit" form="new-event" loading={busy} disabled={!choice || seatTotal > Number(choice.venue.capacity)}>Publish event</Button></div>
    );

  return (
    <Drawer
      open={open}
      onClose={close}
      title={step === 'ask' ? 'New event: what do you need?' : step === 'choose' ? 'Choose a venue' : 'Event details'}
      subtitle={step === 'ask' ? 'GET /venues · G5 Places' : step === 'choose' ? `${offers?.length ?? 0} venue(s) for ${participants} people in ${f.city}` : 'POST /events · G2 Events (G2 books the venue with G5)'}
      footer={footer}
    >
      {!!err && <div className="mb-4"><ErrorState compact error={err} owner={step === 'details' ? 'G2 Events' : 'G5 Places'} /></div>}

      {step === 'ask' && (
        <form id="venue-search" onSubmit={ask} className="space-y-4">
          <p className="text-sm text-ink-600">Tell us how many people, where and when. We’ll search Places (G5) for venues that fit and are free.</p>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Participants" type="number" min={1} required value={f.participants} onChange={set('participants')} />
            <Field label="City" required value={f.city} onChange={set('city')} placeholder="Porto" />
          </div>
          <div className="grid grid-cols-3 gap-4">
            <Field label="From" type="date" required min={today} value={f.date_from} onChange={set('date_from')} />
            <Field label="To" type="date" min={f.date_from || today} value={f.date_to} onChange={set('date_to')} hint="Empty: just the event’s days" />
            <Field label="Days" type="number" min={1} max={30} required value={f.days} onChange={set('days')} hint="How long it lasts" />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Select label="Type of venue" value={f.type} onChange={set('type')}>
              <option value="">Any type</option>
              {VENUE_TYPES.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}
            </Select>
            <Field label="Max price per day (€)" type="number" min={0} step="0.01" value={f.max_price} onChange={set('max_price')} />
          </div>
        </form>
      )}

      {step === 'choose' && offers && (
        offers.length === 0 ? (
          <EmptyState icon={<Building2 className="size-6" />} title="No venue fits" action={<Button size="sm" onClick={() => setStep('ask')}>Change the search</Button>}>
            Nothing in {f.city} holds {participants} people and is free for {days} day(s) in a row in those dates. Try other dates, a nearby city or fewer participants.
          </EmptyState>
        ) : (
          <ul className="space-y-3">
            {offers.map(({ venue, starts }) => (
              <VenueCard key={venue.id} v={venue}>
                <button type="button" onClick={() => setReviewsFor(reviewsFor === venue.id ? null : venue.id)} className="mt-1 text-xs font-semibold text-brand-700 hover:underline">{reviewsFor === venue.id ? 'Hide reviews' : 'Show reviews'}</button>
                {reviewsFor === venue.id && <div className="mt-3"><ReviewList scope={{ venue: venue.id }} /></div>}
                <p className="mt-3 text-xs font-medium text-ink-500">{days === 1 ? 'Free on' : `Free for ${days} days from`}</p>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {starts.slice(0, 14).map((d) => (
                    <Button key={d} size="sm" variant="secondary" onClick={() => pick(venue, d)}>{formatDate(`${d}T12:00:00`, { time: false })}</Button>
                  ))}
                  {starts.length > 14 && <span className="self-center text-xs text-ink-500">+{starts.length - 14} more: narrow the dates to see them</span>}
                </div>
              </VenueCard>
            ))}
          </ul>
        )
      )}

      {step === 'details' && choice && (
        <form id="new-event" onSubmit={publish} className="space-y-4">
          <div className="rounded-xl bg-ink-50 p-3.5 text-sm">
            <p className="font-semibold text-ink-900">{choice.venue.name}</p>
            <p className="text-ink-500">
              {formatDate(`${choice.date}T12:00:00`, { time: false })}{days > 1 ? ` · ${days} days` : ''} · holds {Number(choice.venue.capacity).toLocaleString()} · venue {formatMoney(cost, 'EUR')}
            </p>
          </div>
          <Field label="Title" required value={f.title} onChange={set('title')} placeholder="Summer Sessions" />
          <div className="grid grid-cols-2 gap-4">
            <Select label="Type" value={f.category} onChange={set('category')}>
              <option value="">Choose a type</option>
              {['Concert', 'Festival', 'Conference', 'Corporate', 'Trade show', 'Theatre', 'Other'].map((c) => <option key={c}>{c}</option>)}
            </Select>
            <Field label="Starts at" type="time" required value={f.time} onChange={set('time')} />
          </div>
          <fieldset>
            <legend className="mb-1 text-sm font-medium text-ink-700">Ticket prices</legend>
            <p className="mb-2 text-xs text-ink-500">One price for everyone, or several levels, such as a theatre’s stalls and balcony. Seats add up to at most {Number(choice.venue.capacity).toLocaleString()}.</p>
            <div className="space-y-2">
              {levels.map((l, i) => (
                <div key={i} className="grid grid-cols-[1fr_6rem_6rem_auto] items-end gap-2">
                  <Field label="Level" required value={l.section} onChange={setLevel(i, 'section')} placeholder="Plateia" />
                  <Field label="Price (€)" type="number" min={0} step="0.5" required value={l.price} onChange={setLevel(i, 'price')} />
                  <Field label="Seats" type="number" min={1} required value={l.seats} onChange={setLevel(i, 'seats')} />
                  <Button type="button" size="sm" variant="secondary" disabled={levels.length === 1} onClick={() => setLevels((ls) => ls.filter((_, j) => j !== i))} aria-label="Remove level">×</Button>
                </div>
              ))}
            </div>
            <div className="mt-2 flex items-center justify-between">
              <Button type="button" size="sm" variant="secondary" icon={<Plus className="size-3.5" />} onClick={() => setLevels((ls) => [...ls, { section: '', price: '', seats: '' }])}>Add a price level</Button>
              <span className={cx('text-xs', seatTotal > Number(choice.venue.capacity) ? 'font-semibold text-red-700' : 'text-ink-500')}>{seatTotal.toLocaleString()} seats</span>
            </div>
          </fieldset>
          <div>
            <label htmlFor="desc" className="mb-1.5 block text-sm font-medium text-ink-700">Description</label>
            <textarea id="desc" rows={4} value={f.description} onChange={set('description')} className="block w-full rounded-lg px-3.5 py-2.5 text-sm shadow-sm ring-1 ring-inset ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500" />
          </div>
        </form>
      )}
    </Drawer>
  );
}
