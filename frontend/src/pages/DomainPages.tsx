import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { Building2, CalendarClock, CalendarPlus, CreditCard, Plus, QrCode, Search, Star, Ticket, Undo2 } from 'lucide-react';
import { ReviewForm, Stars } from './EventsPage';
import { isConcluded } from '../lib/events';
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
          <h2 className="mb-3 mt-8 text-sm font-semibold text-ink-900">Past events: review the event and its place</h2>
          <div className="grid gap-4 md:grid-cols-2">{past.map(card)}</div>
        </>
      )}
      <RecordDrawer row={open} owner="G3 Ticketing" onClose={() => setOpen(null)} />
      <Drawer open={!!reviewing} onClose={() => setReviewing(null)} title={`Review “${s(reviewing?.event_title ?? reviewing?.title)}”`} subtitle="POST /reviews · G1 Reviews">
        {reviewing && (
          <ReviewForm
            eventId={s(reviewing.event_id ?? (reviewing.event as Row | undefined)?.event_id)}
            hasPlace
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
export function ReviewsPage() {
  return (
    <>
      <PageHeader eyebrow="G1 Reviews" title="Reviews" description="What people say about past events and their places. To write one, go to My tickets: events you attended have a “Write a review” button." actions={<Link to="/tickets"><Button variant="secondary">My tickets</Button></Link>} />
      <ResourceView path="/reviews" owner="G1 Reviews" emptyTitle="No reviews yet" emptyText="Reviews appear once attendees rate an event." />
    </>
  );
}

// ---------------- Reviews of an event or a place (G1) ----------------
/** A drawer with the average rating and the reviews for one event or one place. */
function ReviewsDrawer({ target, onClose }: { target: { title: string; query: string } | null; onClose: () => void }) {
  return (
    <Drawer open={!!target} onClose={onClose} title={target?.title ?? ''} subtitle={`GET /reviews?${target?.query ?? ''} · G1 Reviews`}>
      {target && <ReviewList query={target.query} />}
    </Drawer>
  );
}

function ReviewList({ query }: { query: string }) {
  const { data, error, loading, reload } = useApi<unknown>(`/reviews?${query}`);
  const reviews = asList(data) ?? [];
  if (loading && data === undefined) return <Skeleton className="h-24" />;
  if (error) return <ErrorState compact error={error} owner="G1 Reviews" onRetry={reload} />;
  if (reviews.length === 0) return <p className="text-sm text-ink-500">No reviews yet.</p>;
  // A place's reviews are scored by their place rating, an event's by the event rating.
  const key = query.startsWith('venue_id=') ? 'place_rating' : 'rating';
  const rated = reviews.filter((r) => typeof r[key] === 'number');
  const avg = rated.length ? rated.reduce((n, r) => n + Number(r[key]), 0) / rated.length : 0;
  return (
    <>
      <div className="mb-4 flex items-center gap-3 rounded-xl bg-ink-50 p-4">
        <span className="text-3xl font-bold tabular-nums text-ink-900">{avg.toFixed(1)}</span>
        <div>
          <Stars value={Math.round(avg)} />
          <p className="mt-0.5 text-xs text-ink-500">{key === 'place_rating' ? 'Place rating · ' : ''}{rated.length} review{rated.length === 1 ? '' : 's'}</p>
        </div>
      </div>
      <ul className="space-y-3">
        {reviews.map((r, i) => (
          <li key={s(r.review_id ?? i)} className="rounded-xl p-3.5 ring-1 ring-ink-100">
            <div className="flex items-center justify-between gap-3">
              <Stars value={Number(r[key]) || 0} />
              <span className="truncate text-xs text-ink-400">{[s(r.author_name), r.created_at ? formatDate(s(r.created_at), { time: false }) : ''].filter(Boolean).join(' · ')}</span>
            </div>
            {key === 'rating' && typeof r.place_rating === 'number' && <p className="mt-1 flex items-center gap-1.5 text-xs text-ink-500">Place <Stars value={r.place_rating} /></p>}
            {key === 'place_rating' && typeof r.rating === 'number' && <p className="mt-1 flex items-center gap-1.5 text-xs text-ink-500">Event <Stars value={r.rating} /></p>}
            {!!(r.event_title || r.venue_name) && <p className="mt-1 text-xs font-medium text-ink-500">{[s(r.event_title), s(r.venue_name)].filter(Boolean).join(' · ')}</p>}
            {typeof r.comment === 'string' && r.comment && <p className="mt-1.5 text-sm text-ink-700">{r.comment}</p>}
          </li>
        ))}
      </ul>
    </>
  );
}

const ratingLabel = (row: Row) =>
  typeof row.rating === 'number' ? `${row.rating.toFixed(1)} · ${Number(row.review_count) || 0} review${Number(row.review_count) === 1 ? '' : 's'}` : 'Reviews';

// ---------------- Event studio (G2), for promoters ----------------
// What a promoter can do (requirements): request a set of places for an event, see the places' ratings
// and, if asked, their reviews, see the ratings and reviews of their own events, and postpone an event.
export function EventStudioPage() {
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [version, setVersion] = useState(0);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [postponing, setPostponing] = useState<Row | null>(null);
  const [reviewing, setReviewing] = useState<{ title: string; query: string } | null>(null);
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
        description="Request places for your events, follow their ratings and reviews, and postpone or cancel them."
        actions={<Button icon={<CalendarPlus className="size-4" />} onClick={() => setCreating(true)}>New event</Button>}
      />
      <ResourceView
        path="/me/events"
        owner="G2 Events"
        version={version}
        emptyTitle="You haven’t published any events"
        emptyText="Start with the number of people, the city and the dates: we’ll find places that fit."
        emptyAction={<Button size="sm" onClick={() => setCreating(true)}>New event</Button>}
        actions={(row, reload) => {
          const id = s(row.event_id ?? row.id);
          const status = s(row.status);
          const open = !/cancel|ended|finished|concluded/i.test(status) && !(row.starts_at && new Date(s(row.starts_at)).getTime() < Date.now());
          return (
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="sm" variant="secondary" icon={<Star className="size-3.5" />} onClick={() => setReviewing({ title: `Reviews · ${s(row.title ?? row.name)}`, query: `event_id=${encodeURIComponent(id)}` })}>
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
          hint="The event keeps its place; G2 checks with Places (G5) that it’s free on the new date. Ticket holders keep their tickets." />
      </form>
    </Drawer>
  );
}

// New event, in three steps that follow the project diagram: the promoter describes the event
// (participants, city, dates), G2 sends a room request to G5 and gets back a set of places, the promoter
// picks a place and a date, then publishes.
type Offer = Row & { available_dates?: string[] };
interface RoomRequest { request_id?: string; participants: number; places: Offer[] }

function NewEventDrawer({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const toast = useToast();
  const blank = { participants: '', city: '', date_from: '', date_to: '', title: '', category: '', time: '20:00', price_from: '', description: '' };
  const [f, setF] = useState(blank);
  const [step, setStep] = useState<'ask' | 'choose' | 'details'>('ask');
  const [request, setRequest] = useState<RoomRequest | null>(null);
  const [choice, setChoice] = useState<{ place: Offer; date: string } | null>(null);
  const [sectionPrices, setSectionPrices] = useState<Record<string, string>>({});
  const [reviewsFor, setReviewsFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const today = toLocalInput(new Date()).slice(0, 10);

  const close = () => { setF(blank); setStep('ask'); setRequest(null); setChoice(null); setSectionPrices({}); setReviewsFor(null); setErr(null); onClose(); };
  // A theatre's seating sections, each sold at its own price (requirements: "theaters with several ticket prices").
  const sectionsOf = (p: Offer | undefined) =>
    Array.isArray(p?.sections) ? (p.sections as Row[]).map((x) => ({ name: s(x.name), seats: Number(x.seats) || 0 })).filter((x) => x.name) : [];
  const sections = sectionsOf(choice?.place);

  async function ask(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const body = { participants: Number(f.participants), city: f.city.trim(), date_from: f.date_from, date_to: f.date_to || f.date_from };
      const res = await api<unknown>('POST', '/me/room-requests', { body });
      const r = (res && typeof res === 'object' ? res : {}) as Row;
      setRequest({ request_id: r.request_id ? s(r.request_id) : undefined, participants: body.participants, places: (asList(r.places ?? res) ?? []) as Offer[] });
      setStep('choose');
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  async function publish(e: FormEvent) {
    e.preventDefault();
    if (!choice || !request) return;
    setBusy(true);
    setErr(null);
    try {
      await api('POST', '/events', {
        body: {
          title: f.title.trim(), category: f.category.trim() || undefined, description: f.description.trim() || undefined,
          venue_id: s(choice.place.venue_id ?? choice.place.id), starts_at: new Date(`${choice.date}T${f.time || '20:00'}`).toISOString(),
          participants: request.participants, room_request_id: request.request_id,
          ...(sections.length > 1
            ? { ticket_prices: sections.map((x) => ({ section: x.name, price: Number(sectionPrices[x.name]) || 0 })) }
            : { price_from: f.price_from ? Number(f.price_from) : undefined }),
        },
      });
      toast({ tone: 'success', title: 'Event published', detail: `${f.title} · ${s(choice.place.name)}` });
      close();
      onCreated();
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  const footer =
    step === 'ask' ? (
      <div className="flex justify-end gap-2"><Button variant="secondary" onClick={close}>Cancel</Button><Button type="submit" form="room-request" loading={busy} icon={<Search className="size-4" />}>Find places</Button></div>
    ) : step === 'choose' ? (
      <div className="flex justify-between gap-2"><Button variant="secondary" onClick={() => { setStep('ask'); setErr(null); }}>Back</Button></div>
    ) : (
      <div className="flex justify-between gap-2"><Button variant="secondary" onClick={() => { setStep('choose'); setErr(null); }}>Back</Button><Button type="submit" form="new-event" loading={busy}>Publish event</Button></div>
    );

  return (
    <Drawer
      open={open}
      onClose={close}
      title={step === 'ask' ? 'New event: what do you need?' : step === 'choose' ? 'Choose a place' : 'Event details'}
      subtitle={step === 'ask' ? 'POST /me/room-requests · G2 Events → G5 Places' : step === 'choose' ? `${request?.places.length ?? 0} place(s) for ${request?.participants} people in ${f.city}` : 'POST /events · G2 Events'}
      footer={footer}
    >
      {!!err && <div className="mb-4"><ErrorState compact error={err} owner={step === 'details' ? 'G2 Events' : 'G2 Events / G5 Places'} /></div>}

      {step === 'ask' && (
        <form id="room-request" onSubmit={ask} className="space-y-4">
          <p className="text-sm text-ink-600">Tell us how many people and where. We’ll ask Places (G5) for every place that fits and is free in those dates.</p>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Participants" type="number" min={1} required value={f.participants} onChange={set('participants')} />
            <Field label="City" required value={f.city} onChange={set('city')} placeholder="Porto" />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Field label="From" type="date" required min={today} value={f.date_from} onChange={set('date_from')} />
            <Field label="To" type="date" min={f.date_from || today} value={f.date_to} onChange={set('date_to')} hint="Leave empty for one day" />
          </div>
        </form>
      )}

      {step === 'choose' && request && (
        request.places.length === 0 ? (
          <EmptyState icon={<Building2 className="size-6" />} title="No place fits" action={<Button size="sm" onClick={() => setStep('ask')}>Change the request</Button>}>
            Nothing in {f.city} holds {request.participants} people and is free in those dates. Try other dates, a nearby city or fewer participants.
          </EmptyState>
        ) : (
          <ul className="space-y-3">
            {request.places.map((p) => {
              const id = s(p.venue_id ?? p.id);
              const dates = Array.isArray(p.available_dates) ? p.available_dates.map(String) : [];
              return (
                <li key={id} className="rounded-xl p-4 ring-1 ring-ink-100">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-semibold text-ink-900">{s(p.name)}</p>
                      <p className="text-sm text-ink-500">{[s(p.kind), p.rooms ? `${s(p.rooms)} room${Number(p.rooms) === 1 ? '' : 's'}` : '', p.capacity ? `${Number(p.capacity).toLocaleString()} places` : ''].filter(Boolean).join(' · ')}</p>
                      {sectionsOf(p).length > 1 && <p className="text-xs text-ink-500">Sections, each with its own ticket price: {sectionsOf(p).map((x) => `${x.name} (${x.seats.toLocaleString()})`).join(', ')}</p>}
                    </div>
                    {typeof p.cost_per_day === 'number' && <p className="shrink-0 text-right text-sm font-semibold text-ink-900">{formatMoney(p.cost_per_day, s(p.currency) || 'EUR')}<span className="block text-xs font-normal text-ink-500">per day</span></p>}
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    {typeof p.rating === 'number' ? <><Stars value={Math.round(p.rating)} /><span className="text-xs text-ink-500">{p.rating.toFixed(1)} · {Number(p.review_count) || 0} review(s)</span></> : <span className="text-xs text-ink-500">Not rated yet</span>}
                    <button type="button" onClick={() => setReviewsFor(reviewsFor === id ? null : id)} className="ml-auto text-xs font-semibold text-brand-700 hover:underline">{reviewsFor === id ? 'Hide reviews' : 'Show reviews'}</button>
                  </div>
                  {reviewsFor === id && <div className="mt-3"><ReviewList query={`venue_id=${encodeURIComponent(id)}`} /></div>}
                  <div className="mt-3 flex flex-wrap gap-2">
                    {dates.map((d) => (
                      <Button key={d} size="sm" variant="secondary" onClick={() => { setChoice({ place: p, date: d }); setStep('details'); setErr(null); }}>
                        {formatDate(`${d}T12:00:00`, { time: false })}
                      </Button>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        )
      )}

      {step === 'details' && choice && (
        <form id="new-event" onSubmit={publish} className="space-y-4">
          <div className="rounded-xl bg-ink-50 p-3.5 text-sm">
            <p className="font-semibold text-ink-900">{s(choice.place.name)}</p>
            <p className="text-ink-500">{formatDate(`${choice.date}T12:00:00`, { time: false })} · {request?.participants} people{typeof choice.place.cost_per_day === 'number' ? ` · room ${formatMoney(choice.place.cost_per_day, s(choice.place.currency) || 'EUR')}` : ''}</p>
          </div>
          <Field label="Title" required value={f.title} onChange={set('title')} placeholder="Summer Sessions" />
          <div className="grid grid-cols-2 gap-4">
            <Select label="Type" value={f.category} onChange={set('category')}>
              <option value="">Choose a type</option>
              {['Concert', 'Festival', 'Conference', 'Corporate', 'Trade show', 'Theatre', 'Other'].map((c) => <option key={c}>{c}</option>)}
            </Select>
            <Field label="Starts at" type="time" required value={f.time} onChange={set('time')} />
          </div>
          {sections.length > 1 ? (
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium text-ink-700">Ticket price per section (€)</legend>
              <div className="grid grid-cols-2 gap-4">
                {sections.map((x) => (
                  <Field key={x.name} label={`${x.name} · ${x.seats.toLocaleString()} seats`} type="number" min={0} step="0.5" required
                    value={sectionPrices[x.name] ?? ''} onChange={(e) => setSectionPrices((p) => ({ ...p, [x.name]: e.target.value }))} />
                ))}
              </div>
            </fieldset>
          ) : (
            <Field label="Ticket price (€)" type="number" min={0} step="0.5" value={f.price_from} onChange={set('price_from')} />
          )}
          <div>
            <label htmlFor="desc" className="mb-1.5 block text-sm font-medium text-ink-700">Description</label>
            <textarea id="desc" rows={4} value={f.description} onChange={set('description')} className="block w-full rounded-lg px-3.5 py-2.5 text-sm shadow-sm ring-1 ring-inset ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500" />
          </div>
        </form>
      )}
    </Drawer>
  );
}

// ---------------- Venues (G5) ----------------
// The places catalogue. Promoters browse it with ratings and, if they ask, reviews. Venue managers own
// venues and add them (G5 checks the venue-manager role in the token); admins have no say in Places.
const PLACE_KINDS = ['theatre', 'concert hall', 'arena', 'conference centre', 'open space', 'rooms', 'other'];

export function VenuesPage() {
  const { hasRole } = useAuth();
  const canAdd = hasRole('venue-manager');
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [reviewing, setReviewing] = useState<{ title: string; query: string } | null>(null);
  const [version, setVersion] = useState(0);
  const blank = { name: '', city: '', kind: 'theatre', rooms: '1', capacity: '', cost_per_day: '', sections: '' };
  const [f, setF] = useState(blank);
  // "Plateia 600, Balcão 280" → [{ name: 'Plateia', seats: 600 }, { name: 'Balcão', seats: 280 }]
  const parsedSections = f.sections.split(',').map((x) => x.trim().match(/^(.+?)\s+(\d+)$/)).filter((m): m is RegExpMatchArray => !!m).map((m) => ({ name: m[1], seats: Number(m[2]) }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('POST', '/venues', {
        body: {
          name: f.name.trim(), city: f.city.trim(), kind: f.kind, rooms: Number(f.rooms) || 1, cost_per_day: f.cost_per_day ? Number(f.cost_per_day) : undefined,
          ...(parsedSections.length > 1 ? { sections: parsedSections, capacity: parsedSections.reduce((n, x) => n + x.seats, 0) } : { capacity: Number(f.capacity) }),
        },
      });
      toast({ tone: 'success', title: 'Place added', detail: f.name });
      setF(blank);
      setCreating(false);
      setVersion((v) => v + 1);
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  const add = canAdd ? <Button icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>Add place</Button> : undefined;
  return (
    <>
      <PageHeader
        eyebrow="G5 Places"
        title="Venues"
        description={canAdd ? 'The places events can use: size, cost and rating. As a venue manager, you can add yours.' : 'The places events can use, with their size, cost and rating. To book one, start a new event in the Event studio.'}
        actions={add}
      />
      <ResourceView
        path="/venues"
        owner="G5 Places"
        version={version}
        emptyTitle="No places yet"
        emptyText={canAdd ? undefined : 'Venue managers add the places.'}
        emptyAction={canAdd ? <Button size="sm" onClick={() => setCreating(true)}>Add place</Button> : undefined}
        actions={(row) => (
          <Button size="sm" variant="secondary" icon={<Star className="size-3.5" />} onClick={() => setReviewing({ title: `Reviews · ${s(row.name)}`, query: `venue_id=${encodeURIComponent(s(row.venue_id ?? row.id))}` })}>
            {ratingLabel(row)}
          </Button>
        )}
      />
      <ReviewsDrawer target={reviewing} onClose={() => setReviewing(null)} />
      {canAdd && (
        <Drawer
          open={creating}
          onClose={() => setCreating(false)}
          title="Add place"
          subtitle="POST /venues · G5 Places"
          footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setCreating(false)}>Cancel</Button><Button type="submit" form="new-venue" loading={busy} icon={<Building2 className="size-4" />}>Add place</Button></div>}
        >
          <form id="new-venue" onSubmit={submit} className="space-y-4">
            {!!err && <ErrorState compact error={err} owner="G5 Places" />}
            <Field label="Name" required value={f.name} onChange={set('name')} />
            <div className="grid grid-cols-2 gap-4">
              <Field label="City" required value={f.city} onChange={set('city')} />
              <Select label="Kind of space" value={f.kind} onChange={set('kind')}>
                {PLACE_KINDS.map((k) => <option key={k} value={k}>{k[0].toUpperCase() + k.slice(1)}</option>)}
              </Select>
            </div>
            <div className="grid grid-cols-3 gap-4">
              <Field label="Rooms" type="number" min={1} value={f.rooms} onChange={set('rooms')} />
              <Field label="Places" type="number" min={1} required={parsedSections.length < 2} disabled={parsedSections.length > 1}
                value={parsedSections.length > 1 ? String(parsedSections.reduce((n, x) => n + x.seats, 0)) : f.capacity} onChange={set('capacity')} hint="People it holds" />
              <Field label="Cost per day (€)" type="number" min={0} step="1" value={f.cost_per_day} onChange={set('cost_per_day')} />
            </div>
            <Field label="Seating sections (optional)" value={f.sections} onChange={set('sections')} placeholder="Plateia 600, Balcão 280"
              hint="For theatres: each section gets its own ticket price. Name and seats, separated by commas." />
          </form>
        </Drawer>
      )}
    </>
  );
}
