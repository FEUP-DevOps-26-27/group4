import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { CalendarDays, Clock, MapPin, Minus, Plus, Search, SlidersHorizontal, Star, Ticket, X } from 'lucide-react';
import { api, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { normalizeEvent, posterFor, isSoldOut, isCancelled, isConcluded, type EventView } from '../lib/events';
import { formatDate, formatMoney, formatValue, humanizeKey } from '../lib/format';
import { useToast } from '../lib/toast';
import { asList, useApi } from '../lib/useApi';
import { Button, Card, Drawer, EmptyState, ErrorState, JsonView, PageHeader, Select, Skeleton, StatusBadge, cx } from '../components/ui';

export function EventsPage() {
  const { data, error, loading, reload } = useApi<unknown>('/events');
  const [q, setQ] = useState('');
  const [cat, setCat] = useState<string | null>(null);
  const [sort, setSort] = useState<'date' | 'price'>('date');
  const [hideSoldOut, setHideSoldOut] = useState(false);
  const [selected, setSelected] = useState<EventView | null>(null);
  const [params, setParams] = useSearchParams();

  const events = useMemo(() => (asList(data) ?? []).map(normalizeEvent), [data]);
  // Deep link: /events?event=<id> opens that event's details.
  const wanted = params.get('event');
  useEffect(() => {
    if (!wanted || !events.length) return;
    const hit = events.find((e) => e.id === wanted);
    if (hit) setSelected(hit);
    setParams((p) => { p.delete('event'); return p; }, { replace: true });
  }, [wanted, events, setParams]);
  const categories = useMemo(() => [...new Set(events.map((e) => e.category).filter(Boolean) as string[])].sort(), [events]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return events
      .filter((e) => !cat || e.category === cat)
      .filter((e) => !hideSoldOut || (!isSoldOut(e) && !isCancelled(e)))
      .filter((e) => !needle || [e.title, e.description, e.venueName, e.city, e.category].some((s) => s?.toLowerCase().includes(needle)))
      .sort((a, b) =>
        sort === 'price' ? (a.price ?? Infinity) - (b.price ?? Infinity) : String(a.start ?? '~').localeCompare(String(b.start ?? '~')),
      );
  }, [events, q, cat, sort, hideSoldOut]);

  const unexpectedShape = !loading && !error && data !== undefined && asList(data) === null;

  return (
    <>
      <PageHeader eyebrow="Catalogue · G2 Events" title="Discover events" description="Concerts, shows and conferences happening soon. Pick one to see details and reserve." />

      <div className="mb-6 flex flex-col gap-3 lg:flex-row lg:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search by name, venue or city"
            aria-label="Search events"
            className="h-11 w-full rounded-xl bg-white pl-10 pr-10 text-sm shadow-sm ring-1 ring-inset ring-ink-200 placeholder:text-ink-400 focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          {q && (
            <button onClick={() => setQ('')} className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-ink-400 hover:text-ink-700" aria-label="Clear search">
              <X className="size-4" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-sm text-ink-600">
            <input type="checkbox" checked={hideSoldOut} onChange={(e) => setHideSoldOut(e.target.checked)} className="size-4 rounded accent-brand-600" />
            Available only
          </label>
          <Select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as 'date' | 'price')} className="w-40">
            <option value="date">Soonest first</option>
            <option value="price">Lowest price</option>
          </Select>
        </div>
      </div>

      {categories.length > 1 && (
        <div className="no-scrollbar -mx-1 mb-6 flex gap-2 overflow-x-auto px-1 pb-1">
          {[null, ...categories].map((c) => (
            <button
              key={c ?? 'all'}
              onClick={() => setCat(c)}
              className={cx(
                'shrink-0 rounded-full px-3.5 py-1.5 text-sm font-medium ring-1 transition-colors',
                cat === c ? 'bg-ink-900 text-white ring-ink-900' : 'bg-white text-ink-600 ring-ink-200 hover:ring-ink-300',
              )}
            >
              {c ?? 'All'}
            </button>
          ))}
        </div>
      )}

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
      ) : unexpectedShape ? (
        <Card className="p-6">
          <p className="mb-3 text-sm text-ink-600">The events service answered with an unexpected shape. Here is the raw response:</p>
          <JsonView value={data} className="max-h-96" />
        </Card>
      ) : shown.length === 0 ? (
        <Card>
          <EmptyState icon={<SlidersHorizontal className="size-6" />} title={events.length ? 'No events match your filters' : 'No events yet'}
            action={events.length ? <Button variant="secondary" size="sm" onClick={() => { setQ(''); setCat(null); setHideSoldOut(false); }}>Clear filters</Button> : undefined}>
            {events.length ? 'Try another search or category.' : 'Nothing has been published yet. Check back soon.'}
          </EmptyState>
        </Card>
      ) : (
        <>
          <p className="mb-4 text-sm text-ink-500">{shown.length} {shown.length === 1 ? 'event' : 'events'}</p>
          <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
            {shown.map((e, i) => (
              <EventCard key={e.id ?? i} event={e} onOpen={() => setSelected(e)} />
            ))}
          </div>
        </>
      )}

      <EventDrawer event={selected} onClose={() => setSelected(null)} onChanged={reload} />
    </>
  );
}

export function EventCard({ event: e, onOpen }: { event: EventView; onOpen: () => void }) {
  const d = e.start ? new Date(e.start) : null;
  const soldOut = isSoldOut(e);
  const cancelled = isCancelled(e);
  const low = e.ticketsLeft !== null && e.capacity ? e.ticketsLeft / e.capacity < 0.15 && e.ticketsLeft > 0 : false;
  return (
    <button
      onClick={onOpen}
      className="group fade-in flex flex-col overflow-hidden rounded-2xl border border-ink-100 bg-white text-left shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-lg hover:shadow-ink-900/[0.07] focus-visible:-translate-y-0.5"
    >
      <div className={cx('relative h-36 bg-gradient-to-br p-4', posterFor(e.category ?? e.title))}>
        <div className="absolute inset-0 opacity-30 mix-blend-overlay [background:repeating-linear-gradient(115deg,transparent_0_14px,rgba(255,255,255,.18)_14px_15px)]" />
        {d && (
          <div className="relative inline-flex flex-col items-center rounded-xl bg-white/95 px-3 py-1.5 text-center shadow-sm">
            <span className="text-[11px] font-bold uppercase tracking-wider text-brand-600">{d.toLocaleString(undefined, { month: 'short' })}</span>
            <span className="text-xl font-bold leading-none text-ink-900">{d.getDate()}</span>
          </div>
        )}
        {e.category && <span className="absolute right-4 top-4 rounded-full bg-black/25 px-2.5 py-1 text-xs font-medium text-white backdrop-blur">{e.category}</span>}
        {(soldOut || cancelled) && (
          <span className="absolute bottom-4 left-4 rounded-md bg-ink-950/80 px-2 py-1 text-xs font-bold uppercase tracking-wider text-white">
            {cancelled ? 'Cancelled' : 'Sold out'}
          </span>
        )}
      </div>
      <div className="flex flex-1 flex-col p-5">
        <h3 className="text-[17px] font-semibold leading-snug text-ink-900 group-hover:text-brand-700">{e.title}</h3>
        <div className="mt-2 space-y-1 text-sm text-ink-500">
          {(e.venueName || e.city) && (
            <p className="flex items-center gap-1.5"><MapPin className="size-3.5 shrink-0" /> {[e.venueName, e.city].filter(Boolean).join(' · ')}</p>
          )}
          {d && <p className="flex items-center gap-1.5"><Clock className="size-3.5 shrink-0" /> {formatDate(d)}</p>}
        </div>
        <div className="mt-auto flex items-end justify-between pt-4">
          <div>
            {e.price !== null && (
              <p className="text-sm text-ink-500">
                {e.price === 0 ? <span className="font-semibold text-ink-900">Free</span> : <>From <span className="font-semibold text-ink-900">{formatMoney(e.price, e.currency)}</span></>}
              </p>
            )}
          </div>
          {low && <span className="text-xs font-semibold text-amber-700">Only {e.ticketsLeft} left</span>}
        </div>
      </div>
    </button>
  );
}

const SHOWN_KEYS = new Set(['event_id', 'eventId', 'id', 'title', 'name', 'description', 'starts_at', 'start_time', 'startTime', 'date', 'venue', 'price_from', 'price', 'currency', 'category', 'status', 'tickets_left', 'capacity']);

function EventDrawer({ event: e, onClose, onChanged }: { event: EventView | null; onClose: () => void; onChanged: () => void }) {
  const { token } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const [qty, setQty] = useState(1);
  const [section, setSection] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reserved, setReserved] = useState<string | null>(null);

  const close = () => {
    setQty(1);
    setSection(null);
    setReserved(null);
    onClose();
  };
  if (!e) return null;
  // Theatres sell each seating section at its own price: the buyer picks one.
  const sectioned = e.prices.length > 1;
  const chosen = sectioned ? e.prices.find((p) => p.section === section) ?? null : null;
  const concluded = isConcluded(e.status, e.start);
  const blocked = isSoldOut(e) || isCancelled(e) || concluded;
  const unitPrice = chosen ? chosen.price : e.prices.length === 1 ? e.prices[0].price : e.price;
  const max = Math.max(1, Math.min(10, (chosen ? chosen.left : e.ticketsLeft) ?? 10));
  const extra = Object.entries(e.raw).filter(([k, v]) => !SHOWN_KEYS.has(k) && !/(_id|Id)$/.test(k) && v !== null && typeof v !== 'object');

  async function reserve() {
    if (!e?.id) return;
    setBusy(true);
    try {
      await api('POST', '/reservations', { body: { event_id: e.id, quantity: qty, ...(chosen && { section: chosen.section }) } });
      setReserved(e.id);
      toast({ tone: 'success', title: 'Reservation confirmed', detail: `${qty} × ${e.title}` });
      onChanged();
    } catch (err) {
      const { title, detail } = describeError(err, 'G3 Ticketing');
      toast({ tone: 'error', title, detail });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer
      open
      onClose={close}
      title={e.title}
      subtitle={[e.category, e.venueName].filter(Boolean).join(' · ')}
      footer={
        reserved ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-medium text-emerald-700">You’re going. Your tickets are ready.</p>
            <Button onClick={() => navigate('/tickets')} icon={<Ticket className="size-4" />}>View tickets</Button>
          </div>
        ) : !token ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm text-ink-500">Sign in to reserve tickets.</p>
            <Button onClick={() => navigate('/login', { state: { from: location.pathname } })}>Sign in</Button>
          </div>
        ) : blocked ? (
          <p className="text-sm font-medium text-ink-500">{isCancelled(e) ? 'This event was cancelled.' : concluded ? 'This event has taken place.' : 'This event is sold out.'}</p>
        ) : sectioned && !chosen ? (
          <p className="text-sm font-medium text-ink-500">Choose where you want to sit to reserve.</p>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex items-center rounded-lg ring-1 ring-ink-200">
                <button className="p-2.5 text-ink-500 hover:text-ink-900 disabled:opacity-40" onClick={() => setQty((q) => Math.max(1, q - 1))} disabled={qty <= 1} aria-label="Fewer tickets"><Minus className="size-4" /></button>
                <span className="w-8 text-center text-sm font-semibold tabular-nums" aria-live="polite">{qty}</span>
                <button className="p-2.5 text-ink-500 hover:text-ink-900 disabled:opacity-40" onClick={() => setQty((q) => Math.min(max, q + 1))} disabled={qty >= max} aria-label="More tickets"><Plus className="size-4" /></button>
              </div>
              {unitPrice !== null && <p className="text-sm text-ink-500">Total <span className="font-semibold text-ink-900">{formatMoney(unitPrice * qty, e.currency)}</span></p>}
            </div>
            <Button onClick={reserve} loading={busy} disabled={!e.id} icon={<Ticket className="size-4" />}>Reserve</Button>
          </div>
        )
      }
    >
      <div className={cx('mb-6 h-28 rounded-xl bg-gradient-to-br', posterFor(e.category ?? e.title))} />
      <dl className="grid grid-cols-2 gap-4 text-sm">
        {e.start && <Info icon={<CalendarDays className="size-4" />} label="When" value={formatDate(e.start)} />}
        {(e.venueName || e.city) && <Info icon={<MapPin className="size-4" />} label="Where" value={[e.venueName, e.city].filter(Boolean).join(', ')} />}
        {e.price !== null && <Info label="Price from" value={e.price === 0 ? 'Free' : formatMoney(e.price, e.currency)} />}
        {e.ticketsLeft !== null && <Info label="Availability" value={`${e.ticketsLeft.toLocaleString()}${e.capacity ? ` of ${e.capacity.toLocaleString()}` : ''} left`} />}
      </dl>
      {e.status && <div className="mt-4"><StatusBadge value={e.status} /></div>}
      {sectioned && (
        <fieldset className="mt-6">
          <legend className="mb-2 text-sm font-semibold text-ink-900">Where do you want to sit?</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {e.prices.map((p) => {
              const full = p.left === 0;
              return (
                <label key={p.section} className={cx('flex cursor-pointer items-center justify-between gap-3 rounded-xl p-3.5 ring-1 transition-colors', section === p.section ? 'bg-brand-50 ring-brand-300' : 'ring-ink-100 hover:bg-ink-50', full && 'cursor-not-allowed opacity-50')}>
                  <span className="flex items-center gap-2.5">
                    <input type="radio" name="section" value={p.section} checked={section === p.section} disabled={full || blocked} onChange={() => { setSection(p.section); setQty(1); }} className="size-4 accent-brand-600" />
                    <span>
                      <span className="block text-sm font-semibold text-ink-900">{p.section}</span>
                      <span className="block text-xs text-ink-500">{full ? 'Sold out' : p.left !== null ? `${p.left.toLocaleString()} left` : ''}</span>
                    </span>
                  </span>
                  <span className="text-sm font-semibold text-ink-900">{p.price === 0 ? 'Free' : formatMoney(p.price, e.currency)}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      )}
      {e.description && <p className="mt-6 leading-relaxed text-ink-700">{e.description}</p>}
      {extra.length > 0 && (
        <dl className="mt-6 divide-y divide-ink-100 rounded-xl ring-1 ring-ink-100">
          {extra.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-4 px-4 py-2.5 text-sm">
              <dt className="text-ink-500">{humanizeKey(k)}</dt>
              <dd className="truncate font-medium text-ink-800">{formatValue(k, v, e.raw)}</dd>
            </div>
          ))}
        </dl>
      )}
      {token && e.id && <EventReviews eventId={e.id} concluded={concluded} hasPlace={!!e.venueName} />}
      {!token && (
        <p className="mt-8 text-sm text-ink-500">
          <Link to="/login" state={{ from: location.pathname }} className="font-semibold text-brand-700 hover:underline">Sign in</Link> to read and write reviews.
        </p>
      )}
    </Drawer>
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

function EventReviews({ eventId, concluded, hasPlace }: { eventId: string; concluded: boolean; hasPlace: boolean }) {
  const { data, error, loading, reload } = useApi<unknown>(`/reviews?event_id=${encodeURIComponent(eventId)}`);
  const reviews = (asList(data) ?? []).filter((r) => !r.event_id || r.event_id === eventId);

  return (
    <section className="mt-8">
      <h3 className="mb-3 text-sm font-semibold text-ink-900">Reviews</h3>
      {loading && !data ? (
        <Skeleton className="h-16" />
      ) : error ? (
        <ErrorState compact error={error} owner="G1 Reviews" onRetry={reload} />
      ) : reviews.length === 0 ? (
        <p className="text-sm text-ink-500">No reviews yet.{concluded ? ' Be the first.' : ''}</p>
      ) : (
        <ul className="space-y-3">
          {reviews.map((r, i) => (
            <li key={String(r.review_id ?? i)} className="rounded-xl bg-ink-50 p-3.5">
              <div className="flex items-center justify-between">
                <Stars value={Number(r.rating) || 0} />
                <span className="text-xs text-ink-400">{String(r.author_name ?? '')}</span>
              </div>
              {typeof r.place_rating === 'number' && (
                <p className="mt-1 flex items-center gap-1.5 text-xs text-ink-500">Place <Stars value={r.place_rating} /></p>
              )}
              {typeof r.comment === 'string' && r.comment && <p className="mt-1.5 text-sm text-ink-700">{r.comment}</p>}
            </li>
          ))}
        </ul>
      )}
      {concluded ? (
        <div className="mt-4 rounded-xl p-3.5 ring-1 ring-ink-100">
          <p className="mb-2 text-sm font-medium text-ink-700">Been there? Rate it</p>
          <ReviewForm eventId={eventId} hasPlace={hasPlace} onDone={reload} />
        </div>
      ) : (
        <p className="mt-4 text-sm text-ink-500">You can review this event and its place once it has taken place.</p>
      )}
    </section>
  );
}

/** Pick 1 to 5 stars. */
function StarPicker({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) {
  const [hover, setHover] = useState(0);
  return (
    <div className="flex items-center gap-3">
      <span className="w-20 text-sm text-ink-600">{label}</span>
      <div className="flex gap-1" onMouseLeave={() => setHover(0)} role="radiogroup" aria-label={`${label} rating`}>
        {[1, 2, 3, 4, 5].map((n) => (
          <button key={n} type="button" role="radio" aria-checked={value === n} aria-label={`${label}: ${n} star${n > 1 ? 's' : ''}`} onMouseEnter={() => setHover(n)} onClick={() => onChange(n)} className="p-0.5">
            <Star className={cx('size-6 transition-colors', (hover || value) >= n ? 'fill-amber-400 text-amber-400' : 'text-ink-300')} />
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * A review of a concluded event: a rating for the event and one for its place, and a comment
 * (POST /reviews { event_id, rating, place_rating, comment } · G1 Reviews).
 */
export function ReviewForm({ eventId, hasPlace, onDone }: { eventId: string; hasPlace: boolean; onDone?: () => void }) {
  const toast = useToast();
  const [rating, setRating] = useState(0);
  const [placeRating, setPlaceRating] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = rating > 0 && (!hasPlace || placeRating > 0);

  async function submit() {
    setBusy(true);
    try {
      await api('POST', '/reviews', { body: { event_id: eventId, rating, ...(hasPlace && { place_rating: placeRating }), comment } });
      toast({ tone: 'success', title: 'Thanks for your review' });
      setRating(0);
      setPlaceRating(0);
      setComment('');
      onDone?.();
    } catch (err) {
      const { title, detail } = describeError(err, 'G1 Reviews');
      toast({ tone: 'error', title, detail });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <StarPicker label="The event" value={rating} onChange={setRating} />
      {hasPlace && <StarPicker label="The place" value={placeRating} onChange={setPlaceRating} />}
      {rating > 0 && (
        <div className="fade-in space-y-3 pt-1">
          <textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={3} maxLength={1000} placeholder="What stood out? (optional)" aria-label="Comment"
            className="block w-full rounded-lg px-3 py-2 text-sm ring-1 ring-inset ring-ink-200 placeholder:text-ink-400 focus:outline-none focus:ring-2 focus:ring-brand-500" />
          <Button size="sm" onClick={submit} loading={busy} disabled={!ready}>Post review</Button>
        </div>
      )}
    </div>
  );
}

export function Stars({ value }: { value: number }) {
  return (
    <span className="flex" aria-label={`${value} out of 5`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star key={n} className={cx('size-4', value >= n ? 'fill-amber-400 text-amber-400' : 'text-ink-300')} />
      ))}
    </span>
  );
}
