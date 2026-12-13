import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { CalendarDays, ChevronLeft, ChevronRight, Clock, MapPin, Minus, Plus, Search, SlidersHorizontal, Ticket, Users, X } from 'lucide-react';
import { ApiError, api, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  CATEGORIES, categoryLabel, hasEnded, isCancelled, posterFor, statusLabel, whenLabel, whereLabel,
  type Availability, type G2Event, type Page, type Reservation,
} from '../lib/events';
import { formatMoney } from '../lib/format';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { ReviewForm, ReviewList } from '../components/Reviews';
import { Checkout, type PayRequest } from '../components/Checkout';
import { waitForReservation } from '../lib/tickets';
import { Button, Card, Drawer, EmptyState, ErrorState, PageHeader, Skeleton, StatusBadge, cx } from '../components/ui';

const PAGE_SIZE = 12;

// The catalogue: G2's search of PUBLISHED events (GET /events?category&city&from&to&page&limit), public.
// Category, city and "from" are G2's filters; the text box only narrows the page already loaded.
export function EventsPage() {
  const [params, setParams] = useSearchParams();
  const [category, setCategory] = useState<string | null>(null);
  const [cityInput, setCityInput] = useState('');
  const [city, setCity] = useState('');
  const [from, setFrom] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string | null>(null);

  const query = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
  if (category) query.set('category', category);
  if (city) query.set('city', city);
  if (from) query.set('from', new Date(`${from}T00:00:00`).toISOString());
  const { data, error, loading, reload } = useApi<Page<G2Event>>(`/events?${query}`);

  // Deep link: /events?event=<id> opens that event, published or not (GET /events/{id}).
  const wanted = params.get('event');
  useEffect(() => {
    if (!wanted) return;
    setSelected(wanted);
    setParams((p) => { p.delete('event'); return p; }, { replace: true });
  }, [wanted, setParams]);

  const items = useMemo(() => (Array.isArray(data?.items) ? data.items : []), [data]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return items
      .filter((e) => !needle || [e.title, e.description, e.placeName, e.city].some((s) => s?.toLowerCase().includes(needle)))
      .sort((a, b) => a.startDateTime.localeCompare(b.startDateTime));
  }, [items, q]);
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / (data?.limit || PAGE_SIZE)));
  const filtered = !!(category || city || from);
  const clear = () => { setCategory(null); setCity(''); setCityInput(''); setFrom(''); setQ(''); setPage(1); };
  const applyCity = () => { if (cityInput.trim() !== city) { setCity(cityInput.trim()); setPage(1); } };
  const searchCity = (e: FormEvent) => { e.preventDefault(); applyCity(); };

  return (
    <>
      <PageHeader eyebrow="Catalogue · G2 Events" title="Discover events" description="Concerts, shows, games and conferences. Pick one to see details and get tickets." />

      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search this page by name or venue" aria-label="Search events"
            className="h-11 w-full rounded-xl bg-white pl-10 pr-10 text-sm shadow-sm ring-1 ring-inset ring-ink-200 placeholder:text-ink-400 focus:outline-none focus:ring-2 focus:ring-brand-500" />
          {q && (
            <button onClick={() => setQ('')} className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-ink-400 hover:text-ink-700" aria-label="Clear search">
              <X className="size-4" />
            </button>
          )}
        </div>
        <form onSubmit={searchCity} className="flex items-center gap-2">
          <div className="relative">
            <MapPin className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
            <input value={cityInput} onChange={(e) => setCityInput(e.target.value)} onBlur={applyCity} placeholder="City" aria-label="City"
              className="h-11 w-36 rounded-xl bg-white pl-9 pr-3 text-sm shadow-sm ring-1 ring-inset ring-ink-200 placeholder:text-ink-400 focus:outline-none focus:ring-2 focus:ring-brand-500" />
          </div>
          <label className="flex items-center gap-2 text-sm text-ink-600">
            From
            <input type="date" value={from} onChange={(e) => { setFrom(e.target.value); setPage(1); }} aria-label="From date"
              className="h-11 rounded-xl bg-white px-3 text-sm shadow-sm ring-1 ring-inset ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500" />
          </label>
        </form>
      </div>

      <div className="no-scrollbar -mx-1 mb-6 flex gap-2 overflow-x-auto px-1 pb-1">
        {[null, ...CATEGORIES].map((c) => (
          <button key={c ?? 'all'} onClick={() => { setCategory(c); setPage(1); }}
            className={cx('shrink-0 rounded-full px-3.5 py-1.5 text-sm font-medium ring-1 transition-colors',
              category === c ? 'bg-ink-900 text-white ring-ink-900' : 'bg-white text-ink-600 ring-ink-200 hover:ring-ink-300')}>
            {c ? categoryLabel(c) : 'All'}
          </button>
        ))}
      </div>

      {loading && !data ? (
        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }, (_, i) => (
            <Card key={i} className="overflow-hidden">
              <Skeleton className="h-36 rounded-none" />
              <div className="space-y-3 p-5"><Skeleton className="h-5 w-3/4" /><Skeleton className="h-4 w-1/2" /><Skeleton className="h-4 w-1/3" /></div>
            </Card>
          ))}
        </div>
      ) : error ? (
        <Card><ErrorState error={error} owner="G2 Events" onRetry={reload} /></Card>
      ) : shown.length === 0 ? (
        <Card>
          <EmptyState icon={<SlidersHorizontal className="size-6" />} title={filtered || q ? 'No events match your filters' : 'No events yet'}
            action={filtered || q ? <Button variant="secondary" size="sm" onClick={clear}>Clear filters</Button> : undefined}>
            {filtered || q ? 'Try another category, city or date.' : 'Nothing has been published yet. Check back soon.'}
          </EmptyState>
        </Card>
      ) : (
        <>
          <p className="mb-4 text-sm text-ink-500">{total} {total === 1 ? 'event' : 'events'}{pages > 1 ? ` · page ${page} of ${pages}` : ''}</p>
          <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
            {shown.map((e) => <EventCard key={e.eventId} event={e} onOpen={() => setSelected(e.eventId)} />)}
          </div>
          {pages > 1 && (
            <div className="mt-8 flex items-center justify-center gap-3">
              <Button variant="secondary" size="sm" icon={<ChevronLeft className="size-4" />} disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
              <span className="text-sm text-ink-500">Page {page} of {pages}</span>
              <Button variant="secondary" size="sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight className="size-4" /></Button>
            </div>
          )}
        </>
      )}

      <EventDrawer eventId={selected} onClose={() => setSelected(null)} />
    </>
  );
}

export function EventCard({ event: e, onOpen }: { event: G2Event; onOpen: () => void }) {
  const d = new Date(e.startDateTime);
  const where = whereLabel(e);
  return (
    <button onClick={onOpen}
      className="group fade-in flex flex-col overflow-hidden rounded-2xl border border-ink-100 bg-white text-left shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-lg hover:shadow-ink-900/[0.07] focus-visible:-translate-y-0.5">
      <div className={cx('relative h-36 bg-gradient-to-br p-4', posterFor(e.category + e.title))}>
        <div className="absolute inset-0 opacity-30 mix-blend-overlay [background:repeating-linear-gradient(115deg,transparent_0_14px,rgba(255,255,255,.18)_14px_15px)]" />
        {!isNaN(d.getTime()) && (
          <div className="relative inline-flex flex-col items-center rounded-xl bg-white/95 px-3 py-1.5 text-center shadow-sm">
            <span className="text-[11px] font-bold uppercase tracking-wider text-brand-600">{d.toLocaleString(undefined, { month: 'short' })}</span>
            <span className="text-xl font-bold leading-none text-ink-900">{d.getDate()}</span>
          </div>
        )}
        <span className="absolute right-4 top-4 rounded-full bg-black/25 px-2.5 py-1 text-xs font-medium text-white backdrop-blur">{categoryLabel(e.category)}</span>
        {e.status !== 'PUBLISHED' && (
          <span className="absolute bottom-4 left-4 rounded-md bg-ink-950/80 px-2 py-1 text-xs font-bold uppercase tracking-wider text-white">{statusLabel(e.status)}</span>
        )}
        {e.minAge ? <span className="absolute bottom-4 right-4 rounded-md bg-white/90 px-2 py-0.5 text-xs font-bold text-ink-900">{e.minAge}+</span> : null}
      </div>
      <div className="flex flex-1 flex-col p-5">
        <h3 className="text-[17px] font-semibold leading-snug text-ink-900 group-hover:text-brand-700">{e.title}</h3>
        <div className="mt-2 space-y-1 text-sm text-ink-500">
          {where && <p className="flex items-center gap-1.5"><MapPin className="size-3.5 shrink-0" /> {where}</p>}
          <p className="flex items-center gap-1.5"><Clock className="size-3.5 shrink-0" /> {whenLabel(e)}</p>
        </div>
      </div>
    </button>
  );
}

/** One event (GET /events/{id}, public; a DRAFT only for its promoter), its tickets (G3) and reviews (G1). */
function EventDrawer({ eventId, onClose }: { eventId: string | null; onClose: () => void }) {
  const { data: e, error, loading, reload } = useApi<G2Event>(eventId ? `/events/${encodeURIComponent(eventId)}` : null);
  if (!eventId) return null;
  const ready = !!e && e.eventId === eventId;
  const ended = ready ? hasEnded(e) : false;
  return (
    <Drawer open onClose={onClose} title={ready ? e.title : loading ? 'Loading…' : 'Event'} subtitle={ready ? [categoryLabel(e.category), e.placeName].filter(Boolean).join(' · ') : 'GET /events/{id} · G2 Events'}>
      {!ready ? (
        loading ? <Skeleton className="h-48" /> : <ErrorState error={error} owner="G2 Events" onRetry={reload} />
      ) : (
        <>
          <div className={cx('mb-6 h-28 rounded-xl bg-gradient-to-br', posterFor(e.category + e.title))} />
          <dl className="grid grid-cols-2 gap-4 text-sm">
            <Info icon={<CalendarDays className="size-4" />} label="When" value={whenLabel(e)} />
            {whereLabel(e) && <Info icon={<MapPin className="size-4" />} label="Where" value={whereLabel(e)} />}
            <Info icon={<Users className="size-4" />} label="Tickets" value={`Up to ${e.maxTickets.toLocaleString()}`} />
            <Info label="Age" value={e.minAge ? `${e.minAge}+` : 'All ages'} />
          </dl>
          {e.status !== 'PUBLISHED' && <div className="mt-4"><StatusBadge value={statusLabel(e.status)} /></div>}
          {e.description && <p className="mt-6 whitespace-pre-line leading-relaxed text-ink-700">{e.description}</p>}
          {e.status === 'PUBLISHED' && !ended && <TicketPicker key={e.eventId} event={e} />}
          {isCancelled(e) && <p className="mt-6 text-sm font-medium text-ink-500">This event was cancelled.</p>}
          {e.status !== 'DRAFT' && <EventReviews eventId={e.eventId} concluded={ended} hasVenue={!!e.placeId} />}
        </>
      )}
    </Drawer>
  );
}

/**
 * Tickets from G3: its ticket types and prices (GET /ticketing/events/{id}/availability) and a reservation
 * (POST /reservations { eventId, items: [{ ticketTypeId, quantity }] }). G3 holds the tickets while the
 * attendee pays (G3 Billing).
 */
function TicketPicker({ event: e }: { event: G2Event }) {
  const { token } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const avail = useApi<Availability>(token ? `/ticketing/events/${encodeURIComponent(e.eventId)}/availability` : null);
  const [typeId, setTypeId] = useState<string | null>(null);
  const [qty, setQty] = useState(1);
  const [busy, setBusy] = useState(false);
  const [held, setHeld] = useState<Reservation | null>(null);

  if (!token) {
    return (
      <section className="mt-8 flex items-center justify-between gap-3 rounded-xl bg-ink-50 p-4">
        <p className="text-sm text-ink-600">Sign in to see ticket prices and reserve.</p>
        <Button size="sm" onClick={() => navigate('/login', { state: { from: location.pathname } })}>Sign in</Button>
      </section>
    );
  }
  const notYet = avail.error instanceof ApiError && avail.error.status === 404;
  const a = avail.data;
  const currency = a?.currency ?? 'EUR';
  const types = a?.ticketTypes ?? [];
  const chosen = types.length === 1 ? types[0] : types.find((t) => t.ticketTypeId === typeId) ?? null;
  const max = chosen ? Math.max(1, Math.min(10, chosen.available)) : 1;
  const price = (p: string) => (Number(p) === 0 ? 'Free' : formatMoney(Number(p), currency));

  async function reserve() {
    if (!chosen) return;
    setBusy(true);
    try {
      const r = await api<Reservation>('POST', '/reservations', { body: { eventId: e.eventId, items: [{ ticketTypeId: chosen.ticketTypeId, quantity: qty }] } });
      setHeld(r);
      toast({ tone: 'success', title: 'Tickets held', detail: `${qty} × ${chosen.name}` });
      avail.reload();
    } catch (err) {
      const { title, detail } = describeError(err, 'G3 Ticketing');
      toast({ tone: 'error', title, detail });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-8">
      <h3 className="mb-3 text-sm font-semibold text-ink-900">Tickets</h3>
      {held ? (
        <HeldReservation reservation={held} onEnd={() => { setHeld(null); avail.reload(); }} />
      ) : avail.loading && !a ? (
        <Skeleton className="h-20" />
      ) : notYet || (a && (a.salesStatus === 'NOT_OPEN' || types.length === 0)) ? (
        <p className="text-sm text-ink-500">Tickets aren’t on sale yet.</p>
      ) : avail.error ? (
        <ErrorState compact error={avail.error} owner="G3 Ticketing" onRetry={avail.reload} />
      ) : a && a.salesStatus !== 'OPEN' ? (
        <p className="text-sm text-ink-500">Ticket sales are closed.</p>
      ) : (
        <>
          {types.length > 1 && (
            <fieldset className="mb-4">
              <legend className="sr-only">Ticket type</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {types.map((t) => {
                  const full = t.available <= 0;
                  return (
                    <label key={t.ticketTypeId} className={cx('flex cursor-pointer items-center justify-between gap-3 rounded-xl p-3.5 ring-1 transition-colors', typeId === t.ticketTypeId ? 'bg-brand-50 ring-brand-300' : 'ring-ink-100 hover:bg-ink-50', full && 'cursor-not-allowed opacity-50')}>
                      <span className="flex items-center gap-2.5">
                        <input type="radio" name="ticket-type" checked={typeId === t.ticketTypeId} disabled={full} onChange={() => { setTypeId(t.ticketTypeId); setQty(1); }} className="size-4 accent-brand-600" />
                        <span>
                          <span className="block text-sm font-semibold text-ink-900">{t.name}</span>
                          <span className="block text-xs text-ink-500">{full ? 'Sold out' : `${t.available.toLocaleString()} left`}</span>
                        </span>
                      </span>
                      <span className="text-sm font-semibold text-ink-900">{price(t.price)}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
          {types.length === 1 && chosen && (
            <p className="mb-3 text-sm text-ink-600">{chosen.name} · <span className="font-semibold text-ink-900">{price(chosen.price)}</span> · {chosen.available.toLocaleString()} left</p>
          )}
          {!chosen ? (
            <p className="text-sm text-ink-500">Choose a ticket type to reserve.</p>
          ) : chosen.available <= 0 ? (
            <p className="text-sm font-medium text-ink-500">Sold out.</p>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-ink-50 p-3">
              <div className="flex items-center gap-3">
                <div className="flex items-center rounded-lg bg-white ring-1 ring-ink-200">
                  <button className="p-2.5 text-ink-500 hover:text-ink-900 disabled:opacity-40" onClick={() => setQty((n) => Math.max(1, n - 1))} disabled={qty <= 1} aria-label="Fewer tickets"><Minus className="size-4" /></button>
                  <span className="w-8 text-center text-sm font-semibold tabular-nums" aria-live="polite">{qty}</span>
                  <button className="p-2.5 text-ink-500 hover:text-ink-900 disabled:opacity-40" onClick={() => setQty((n) => Math.min(max, n + 1))} disabled={qty >= max} aria-label="More tickets"><Plus className="size-4" /></button>
                </div>
                <p className="text-sm text-ink-500">Total <span className="font-semibold text-ink-900">{formatMoney(Number(chosen.price) * qty, currency)}</span></p>
              </div>
              <Button onClick={reserve} loading={busy} icon={<Ticket className="size-4" />}>Reserve</Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * A HELD reservation (G3 Ticketing): pay it with G3 Billing (POST /payments { reservationId, paymentToken,
 * billingDetails }), then wait until GET /reservations/{id} is CONFIRMED, when the tickets exist. The hold
 * lasts 10 minutes; DELETE /reservations/{id} gives the tickets back sooner.
 */
function HeldReservation({ reservation: r, onEnd }: { reservation: Reservation; onEnd: () => void }) {
  const navigate = useNavigate();
  const toast = useToast();
  const [phase, setPhase] = useState<'held' | 'confirming' | 'done'>('held');
  const [result, setResult] = useState<Reservation | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [cancelling, setCancelling] = useState(false);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (phase !== 'confirming') return;
    let live = true;
    waitForReservation(r.reservationId)
      .then((x) => { if (live) { setResult(x); setPhase('done'); } })
      .catch(() => { if (live) { setResult(null); setPhase('done'); } });
    return () => { live = false; };
  }, [phase, r.reservationId]);

  const count = r.items.reduce((n, i) => n + i.quantity, 0);
  const left = Math.max(0, new Date(r.expiresAt).getTime() - now);
  const clock = `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}`;

  async function pay({ body, idempotencyKey }: PayRequest) {
    await api('POST', '/payments', { body: { reservationId: r.reservationId, ...body }, headers: { 'Idempotency-Key': idempotencyKey } });
    setPhase('confirming');
  }
  async function cancel() {
    setCancelling(true);
    try {
      await api('DELETE', `/reservations/${encodeURIComponent(r.reservationId)}`);
      toast({ tone: 'success', title: 'Reservation cancelled', detail: 'The tickets are back on sale.' });
      onEnd();
    } catch (e) {
      const { title, detail } = describeError(e, 'G3 Ticketing');
      toast({ tone: 'error', title, detail });
    } finally {
      setCancelling(false);
    }
  }

  if (phase === 'confirming') {
    return <div className="rounded-xl bg-ink-50 p-4 text-sm text-ink-600">Payment accepted. Issuing your tickets…</div>;
  }
  if (phase === 'done') {
    const ok = result?.status === 'CONFIRMED';
    return (
      <div className={cx('rounded-xl p-4 ring-1', ok ? 'bg-emerald-50 ring-emerald-200' : 'bg-amber-50 ring-amber-200')}>
        <p className={cx('text-sm font-semibold', ok ? 'text-emerald-800' : 'text-amber-800')}>
          {ok ? `You have ${result!.ticketIds.length || count} ticket(s). Enjoy the show!`
            : result && result.status !== 'HELD' ? `The reservation is ${result.status.toLowerCase()}.`
            : 'Payment received. Your tickets will appear in My tickets in a moment.'}
        </p>
        <div className="mt-3 flex gap-2">
          <Button size="sm" icon={<Ticket className="size-3.5" />} onClick={() => navigate('/tickets')}>My tickets</Button>
          <Button size="sm" variant="secondary" onClick={() => navigate('/billing')}>Invoices</Button>
        </div>
      </div>
    );
  }
  if (left === 0) {
    return (
      <div className="rounded-xl bg-amber-50 p-4 ring-1 ring-amber-200">
        <p className="text-sm font-semibold text-amber-800">Your hold expired and the tickets went back on sale.</p>
        <Button className="mt-3" size="sm" variant="secondary" onClick={onEnd}>Choose again</Button>
      </div>
    );
  }
  return (
    <div className="rounded-xl p-4 ring-1 ring-brand-200">
      <div className="mb-4 flex items-start justify-between gap-3">
        <p className="text-sm text-ink-700">
          <span className="font-semibold text-ink-900">{count} ticket(s), {formatMoney(Number(r.total), r.currency)}</span>, held for you for <span className="font-mono font-semibold tabular-nums">{clock}</span>.
        </p>
        <Button size="sm" variant="ghost" loading={cancelling} onClick={cancel}>Cancel</Button>
      </div>
      <Checkout amount={r.total} onPay={pay} />
    </div>
  );
}

function Info({ icon, label, value }: { icon?: ReactNode; label: string; value: string }) {
  return (
    <div className="rounded-xl bg-ink-50 p-3">
      <dt className="flex items-center gap-1.5 text-xs font-medium text-ink-500">{icon}{label}</dt>
      <dd className="mt-1 font-semibold text-ink-900">{value}</dd>
    </div>
  );
}

/** The event's rating and reviews (G1), public to read. Signed-in attendees review it once it has ended. */
function EventReviews({ eventId, concluded, hasVenue }: { eventId: string; concluded: boolean; hasVenue: boolean }) {
  const { token } = useAuth();
  const location = useLocation();
  const [version, setVersion] = useState(0);
  return (
    <section className="mt-8">
      <h3 className="mb-3 text-sm font-semibold text-ink-900">Reviews</h3>
      <ReviewList scope={{ event: eventId }} version={version} empty={concluded ? 'No reviews yet. Been there? Be the first.' : 'No reviews yet.'} />
      {!concluded ? (
        <p className="mt-4 text-sm text-ink-500">You can review this event and its venue once it has ended.</p>
      ) : token ? (
        <div className="mt-4 rounded-xl p-3.5 ring-1 ring-ink-100">
          <p className="mb-2 text-sm font-medium text-ink-700">Been there? Rate it</p>
          <ReviewForm eventId={eventId} hasVenue={hasVenue} onDone={() => setVersion((v) => v + 1)} />
        </div>
      ) : (
        <p className="mt-4 text-sm text-ink-500">
          <Link to="/login" state={{ from: location.pathname }} className="font-semibold text-brand-700 hover:underline">Sign in</Link> to review this event and its venue.
        </p>
      )}
    </section>
  );
}
