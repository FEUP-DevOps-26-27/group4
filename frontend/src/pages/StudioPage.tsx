import { useEffect, useState, type FormEvent } from 'react';
import { BadgeCheck, CalendarClock, CalendarPlus, MapPin, Pencil, Plus, Send, Star, Ticket, Trash2, X } from 'lucide-react';
import { ApiError, api, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  CATEGORIES, categoryLabel, fromLocalInput, hasEnded, statusLabel, toLocalInput, validNif, whenLabel, whereLabel,
  type G2Event, type Page, type PlaceOffer, type Sales,
} from '../lib/events';
import { formatMoney } from '../lib/format';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { ReviewsDrawer, type ReviewsTarget } from '../components/Reviews';
import { Button, Callout, Card, Drawer, EmptyState, ErrorState, Field, PageHeader, Select, Skeleton, StatusBadge, Tabs } from '../components/ui';

// ---------------- Event studio (G2 Events + G2 Promoters, ticket types in G3) ----------------
// A promoter registers once (tax ID and contact email), then creates an event as a DRAFT, books a place
// for it (G2 asks G5 for places that fit), publishes it and sets its ticket types and prices in G3.
// A published event can be edited, postponed or cancelled; a completed one shows its reviews (G1).

type Tab = 'ALL' | 'DRAFT' | 'PUBLISHED' | 'COMPLETED' | 'CANCELLED';
const PAGE_SIZE = 20;

function useRun() {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  async function run(key: string, fn: () => Promise<unknown>, ok: string, owner = 'G2 Events') {
    setBusy(key);
    try {
      await fn();
      toast({ tone: 'success', title: ok });
      return true;
    } catch (e) {
      const { title, detail } = describeError(e, owner);
      toast({ tone: 'error', title, detail });
      return false;
    } finally {
      setBusy(null);
    }
  }
  return { busy, run };
}

export function EventStudioPage() {
  const { claims } = useAuth();
  const sub = claims?.sub ?? null;
  const profile = useApi<{ contactEmail?: string }>(sub ? `/promoters/${encodeURIComponent(sub)}` : null);
  const unregistered = profile.error instanceof ApiError && profile.error.status === 404;
  const registered = !!profile.data && !profile.error;

  const [tab, setTab] = useState<Tab>('ALL');
  const [page, setPage] = useState(1);
  const query = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
  if (tab !== 'ALL') query.set('status', tab);
  const list = useApi<Page<G2Event>>(registered ? `/me/events?${query}` : null);

  const [form, setForm] = useState<G2Event | 'new' | null>(null);
  const [placing, setPlacing] = useState<G2Event | null>(null);
  const [postponing, setPostponing] = useState<G2Event | null>(null);
  const [cancelling, setCancelling] = useState<G2Event | null>(null);
  const [pricing, setPricing] = useState<G2Event | null>(null);
  const [reviewing, setReviewing] = useState<ReviewsTarget | null>(null);
  const [editingProfile, setEditingProfile] = useState(false);
  const { busy, run } = useRun();

  const items = Array.isArray(list.data?.items) ? list.data.items : [];
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / (list.data?.limit || PAGE_SIZE)));
  const reload = list.reload;

  async function publish(e: G2Event) {
    if (await run(`publish-${e.eventId}`, () => api('POST', `/events/${encodeURIComponent(e.eventId)}/publish`), 'Event published')) {
      reload();
      setPricing(e);
    }
  }
  async function remove(e: G2Event) {
    if (!confirm(`Delete the draft “${e.title}”? This can’t be undone.`)) return;
    if (await run(`delete-${e.eventId}`, () => api('DELETE', `/events/${encodeURIComponent(e.eventId)}`), 'Draft deleted')) reload();
  }

  return (
    <>
      <PageHeader
        eyebrow="G2 Events"
        title="Event studio"
        description="Create events, book a place for them, publish them and set ticket prices. Postpone or cancel them, and read their reviews."
        actions={registered ? <Button icon={<CalendarPlus className="size-4" />} onClick={() => setForm('new')}>New event</Button> : undefined}
      />

      {profile.loading && !profile.data && !profile.error ? (
        <Skeleton className="h-24" />
      ) : unregistered || editingProfile ? (
        <PromoterForm
          editing={editingProfile}
          email={profile.data?.contactEmail}
          onCancel={editingProfile ? () => setEditingProfile(false) : undefined}
          onDone={() => { setEditingProfile(false); profile.reload(); }}
        />
      ) : profile.error ? (
        <Card><ErrorState error={profile.error} owner="G2 Promoters" onRetry={profile.reload} /></Card>
      ) : (
        <>
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <Tabs value={tab} onChange={(t) => { setTab(t); setPage(1); }} items={[
              { value: 'ALL', label: 'All' },
              { value: 'DRAFT', label: 'Drafts' },
              { value: 'PUBLISHED', label: 'Published' },
              { value: 'COMPLETED', label: 'Ended' },
              { value: 'CANCELLED', label: 'Cancelled' },
            ]} />
            <p className="flex items-center gap-2 text-sm text-ink-500">
              <BadgeCheck className="size-4 text-emerald-600" /> Promoter · {profile.data?.contactEmail}
              <button className="font-semibold text-brand-700 hover:underline" onClick={() => setEditingProfile(true)}>Edit</button>
            </p>
          </div>

          {list.loading && !list.data ? (
            <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-24" />)}</div>
          ) : list.error ? (
            <Card><ErrorState error={list.error} owner="G2 Events" onRetry={reload} /></Card>
          ) : items.length === 0 ? (
            <Card>
              <EmptyState icon={<CalendarPlus className="size-6" />} title={tab === 'ALL' ? 'No events yet' : `No ${statusLabel(tab).toLowerCase()} events`}
                action={tab === 'ALL' ? <Button size="sm" onClick={() => setForm('new')}>New event</Button> : undefined}>
                {tab === 'ALL' ? 'Start with a draft: title, dates and how many tickets. Then pick a place and publish.' : 'Nothing here.'}
              </EmptyState>
            </Card>
          ) : (
            <div className="space-y-3">
              {items.map((e) => {
                const ended = hasEnded(e);
                const live = e.status === 'PUBLISHED' && !ended;
                return (
                  <Card key={e.eventId} className="flex flex-col gap-4 p-5 lg:flex-row lg:items-center lg:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-semibold text-ink-900">{e.title}</h3>
                        <StatusBadge value={statusLabel(ended && e.status === 'PUBLISHED' ? 'COMPLETED' : e.status)} />
                      </div>
                      <p className="mt-1 text-sm text-ink-500">
                        {categoryLabel(e.category)} · {whenLabel(e)} · up to {e.maxTickets.toLocaleString()} tickets{e.minAge ? ` · ${e.minAge}+` : ''}
                      </p>
                      <p className="mt-0.5 flex items-center gap-1.5 text-sm text-ink-500">
                        <MapPin className="size-3.5" /> {whereLabel(e) || <span className="text-amber-700">No place booked yet</span>}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2 lg:justify-end">
                      {e.status === 'DRAFT' && (
                        <>
                          <Button size="sm" variant="secondary" icon={<MapPin className="size-3.5" />} onClick={() => setPlacing(e)}>{e.placeId ? 'Change place' : 'Choose place'}</Button>
                          <Button size="sm" variant="secondary" icon={<Pencil className="size-3.5" />} onClick={() => setForm(e)}>Edit</Button>
                          <Button size="sm" icon={<Send className="size-3.5" />} disabled={!e.placeId} title={e.placeId ? undefined : 'Book a place first'} loading={busy === `publish-${e.eventId}`} onClick={() => publish(e)}>Publish</Button>
                          <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} loading={busy === `delete-${e.eventId}`} onClick={() => remove(e)}>Delete</Button>
                        </>
                      )}
                      {live && (
                        <>
                          <Button size="sm" variant="secondary" icon={<Ticket className="size-3.5" />} onClick={() => setPricing(e)}>Tickets</Button>
                          <Button size="sm" variant="secondary" icon={<Pencil className="size-3.5" />} onClick={() => setForm(e)}>Edit</Button>
                          <Button size="sm" variant="secondary" icon={<CalendarClock className="size-3.5" />} onClick={() => setPostponing(e)}>Postpone</Button>
                          <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} onClick={() => setCancelling(e)}>Cancel</Button>
                        </>
                      )}
                      {(e.status === 'COMPLETED' || (e.status === 'PUBLISHED' && ended)) && (
                        <Button size="sm" variant="secondary" icon={<Star className="size-3.5" />} onClick={() => setReviewing({ title: `Reviews · ${e.title}`, scope: { event: e.eventId } })}>Reviews</Button>
                      )}
                    </div>
                  </Card>
                );
              })}
              {pages > 1 && (
                <div className="flex items-center justify-center gap-3 pt-3">
                  <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
                  <span className="text-sm text-ink-500">Page {page} of {pages}</span>
                  <Button size="sm" variant="secondary" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</Button>
                </div>
              )}
            </div>
          )}
        </>
      )}

      <EventFormDrawer
        event={form}
        onClose={() => setForm(null)}
        onSaved={(created) => { setForm(null); reload(); if (created) setPlacing(created); }}
      />
      <PlaceDrawer event={placing} onClose={() => setPlacing(null)} onDone={() => { setPlacing(null); reload(); }} />
      <PostponeDrawer event={postponing} onClose={() => setPostponing(null)} onDone={() => { setPostponing(null); reload(); }} />
      <CancelDrawer event={cancelling} onClose={() => setCancelling(null)} onDone={() => { setCancelling(null); reload(); }} />
      <TicketTypesDrawer event={pricing} onClose={() => setPricing(null)} />
      <ReviewsDrawer target={reviewing} onClose={() => setReviewing(null)} />
    </>
  );
}

/** Register as a promoter (POST /promoters) or update the profile (PUT /promoters/me). Both need a valid NIF. */
function PromoterForm({ editing, email, onCancel, onDone }: { editing: boolean; email?: string; onCancel?: () => void; onDone: () => void }) {
  const { user } = useAuth();
  const [taxId, setTaxId] = useState('');
  const [contactEmail, setContactEmail] = useState(email ?? user?.email ?? '');
  const [touched, setTouched] = useState(false);
  const { busy, run } = useRun();
  const nifError = touched && !validNif(taxId) ? 'Enter a valid Portuguese tax ID (NIF, 9 digits).' : null;

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    setTouched(true);
    if (!validNif(taxId)) return;
    const body = { taxId: taxId.replace(/\s/g, ''), contactEmail: contactEmail.trim() };
    const ok = await run('promoter', () => api(editing ? 'PUT' : 'POST', editing ? '/promoters/me' : '/promoters', { body }),
      editing ? 'Profile updated' : 'You’re registered as a promoter', 'G2 Promoters');
    if (ok) onDone();
  }

  return (
    <Card className="max-w-xl p-6">
      <h2 className="text-lg font-semibold text-ink-900">{editing ? 'Promoter profile' : 'Set up your promoter profile'}</h2>
      <p className="mt-1 text-sm text-ink-500">
        {editing ? 'Update your tax ID and the email attendees and venues can reach you at.' : 'Before your first event, G2 needs your tax ID (NIF) and a contact email. You only do this once.'}
      </p>
      <form onSubmit={submit} className="mt-5 space-y-4">
        <Field label="Tax ID (NIF)" inputMode="numeric" value={taxId} onChange={(e) => setTaxId(e.target.value)} onBlur={() => setTouched(true)} error={nifError} placeholder="123456789" required />
        <Field label="Contact email" type="email" value={contactEmail} onChange={(e) => setContactEmail(e.target.value)} required />
        <div className="flex gap-2">
          <Button type="submit" loading={busy === 'promoter'}>{editing ? 'Save' : 'Register'}</Button>
          {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>}
        </div>
      </form>
    </Card>
  );
}

/** New draft (POST /events) or edit (PUT /events/{id}: title, description, category, maxTickets, minAge). */
function EventFormDrawer({ event, onClose, onSaved }: { event: G2Event | 'new' | null; onClose: () => void; onSaved: (created: G2Event | null) => void }) {
  const editing = event && event !== 'new' ? event : null;
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<string>('MUSIC');
  const [maxTickets, setMaxTickets] = useState('100');
  const [minAge, setMinAge] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const { busy, run } = useRun();

  useEffect(() => {
    if (!event) return;
    setErr(null);
    if (event === 'new') {
      const s = new Date(Date.now() + 14 * 864e5);
      s.setHours(20, 0, 0, 0);
      setTitle(''); setDescription(''); setCategory('MUSIC'); setMaxTickets('100'); setMinAge('');
      setStart(toLocalInput(s)); setEnd(toLocalInput(new Date(s.getTime() + 3 * 3600e3)));
    } else {
      setTitle(event.title); setDescription(event.description ?? ''); setCategory(event.category);
      setMaxTickets(String(event.maxTickets)); setMinAge(event.minAge == null ? '' : String(event.minAge));
      setStart(toLocalInput(new Date(event.startDateTime))); setEnd(toLocalInput(new Date(event.endDateTime)));
    }
  }, [event]);

  if (!event) return null;
  const times = !editing && start && end && new Date(end) <= new Date(start) ? 'The end must be after the start.' : null;

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    if (times) return;
    const common = {
      title: title.trim(),
      description: description.trim(),
      category,
      maxTickets: Number(maxTickets),
      ...(minAge.trim() ? { minAge: Number(minAge) } : {}),
    };
    setErr(null);
    let created: G2Event | null = null;
    const ok = await run('save', async () => {
      try {
        if (editing) {
          await api('PUT', `/events/${encodeURIComponent(editing.eventId)}`, { body: { ...common, ...(editing.placeId ? { placeId: editing.placeId } : {}) } });
        } else {
          const startDateTime = fromLocalInput(start);
          const endDateTime = fromLocalInput(end);
          const r = await api<{ eventId: string }>('POST', '/events', { body: { ...common, startDateTime, endDateTime } });
          created = { ...common, eventId: r.eventId, promoterId: '', minAge: common.minAge ?? null, status: 'DRAFT', placeId: null, placeName: null, city: null, startDateTime, endDateTime } as G2Event;
        }
      } catch (e) {
        setErr(e);
        throw e;
      }
    }, editing ? 'Event saved' : 'Draft created');
    if (ok) onSaved(created);
  }

  return (
    <Drawer open onClose={onClose} title={editing ? `Edit · ${editing.title}` : 'New event'} subtitle={editing ? 'PUT /events/{id} · G2 Events' : 'Starts as a draft. Next you pick a place.'}
      footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Cancel</Button><Button type="submit" form="event-form" loading={busy === 'save'}>{editing ? 'Save' : 'Create draft'}</Button></div>}>
      <form id="event-form" onSubmit={submit} className="space-y-4">
        <Field label="Title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required />
        <div>
          <label htmlFor="ev-desc" className="mb-1.5 block text-sm font-medium text-ink-700">Description</label>
          <textarea id="ev-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={5000} rows={5} required
            className="w-full rounded-lg bg-white px-3 py-2 text-sm shadow-sm ring-1 ring-inset ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500" />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <Select label="Category" value={category} onChange={(e) => setCategory(e.target.value)}>
            {CATEGORIES.map((c) => <option key={c} value={c}>{categoryLabel(c)}</option>)}
          </Select>
          <Field label="Minimum age" type="number" min={0} value={minAge} onChange={(e) => setMinAge(e.target.value)} placeholder="All ages" />
        </div>
        <Field label="Tickets (most)" type="number" min={1} value={maxTickets} onChange={(e) => setMaxTickets(e.target.value)} required
          hint={editing?.placeId ? 'Must fit the booked place.' : 'The place you book must hold this many.'} />
        {editing ? (
          <p className="rounded-lg bg-ink-50 p-3 text-sm text-ink-600">{whenLabel(editing)}. {editing.status === 'PUBLISHED' ? 'To change the dates, postpone the event.' : 'To change the dates, delete this draft and create a new one.'}</p>
        ) : (
          <div className="grid grid-cols-2 gap-4">
            <Field label="Starts" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} required />
            <Field label="Ends" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} required error={times} />
          </div>
        )}
        {err ? <ErrorState compact error={err} owner="G2 Events" /> : null}
      </form>
    </Drawer>
  );
}

/** Places that fit a DRAFT (GET /events/{id}/places?city, from G5 via G2), then PUT /events/{id}/place. */
function PlaceDrawer({ event, onClose, onDone }: { event: G2Event | null; onClose: () => void; onDone: () => void }) {
  const [cityInput, setCityInput] = useState('');
  const [city, setCity] = useState('');
  const id = event?.eventId;
  useEffect(() => { setCityInput(''); setCity(''); }, [id]);
  const offers = useApi<PlaceOffer[]>(id ? `/events/${encodeURIComponent(id)}/places${city ? `?city=${encodeURIComponent(city)}` : ''}` : null);
  const { busy, run } = useRun();
  if (!event) return null;
  const list = Array.isArray(offers.data) ? offers.data : [];

  async function book(p: PlaceOffer) {
    if (await run(`place-${p.placeId}`, () => api('PUT', `/events/${encodeURIComponent(event!.eventId)}/place`, { body: { placeId: p.placeId } }), `Booked ${p.name}`)) onDone();
  }

  return (
    <Drawer open onClose={onClose} title={`Choose a place · ${event.title}`} subtitle={`${whenLabel(event)} · ${event.maxTickets.toLocaleString()} tickets`}>
      <form onSubmit={(e) => { e.preventDefault(); setCity(cityInput.trim()); }} className="mb-5 flex gap-2">
        <Field label="City" className="flex-1" value={cityInput} onChange={(e) => setCityInput(e.target.value)} placeholder="Any city" />
        <Button type="submit" variant="secondary" className="self-end">Search</Button>
      </form>
      {offers.loading && !offers.data ? (
        <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20" />)}</div>
      ) : offers.error ? (
        <ErrorState error={offers.error} owner="G2 Events" onRetry={offers.reload} />
      ) : list.length === 0 ? (
        <EmptyState icon={<MapPin className="size-6" />} title="No places fit">No free place holds {event.maxTickets.toLocaleString()} people on those days{city ? ` in ${city}` : ''}. Try another city, or fewer tickets.</EmptyState>
      ) : (
        <ul className="space-y-3">
          {list.map((p) => (
            <li key={p.placeId} className="flex items-center justify-between gap-3 rounded-xl p-4 ring-1 ring-ink-100">
              <div>
                <p className="font-semibold text-ink-900">{p.name}{event.placeId === p.placeId ? ' · booked' : ''}</p>
                <p className="text-sm text-ink-500">{p.city} · {p.capacity.toLocaleString()} people{typeof p.rating === 'number' ? ` · ★ ${p.rating.toFixed(1)}` : ''}</p>
              </div>
              <Button size="sm" disabled={event.placeId === p.placeId} loading={busy === `place-${p.placeId}`} onClick={() => book(p)}>Book</Button>
            </li>
          ))}
        </ul>
      )}
    </Drawer>
  );
}

/** POST /events/{id}/postpone { newStartDateTime, newEndDateTime }. G2 rebooks the place if the days change. */
function PostponeDrawer({ event, onClose, onDone }: { event: G2Event | null; onClose: () => void; onDone: () => void }) {
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const { busy, run } = useRun();
  useEffect(() => {
    if (!event) return;
    const s = new Date(event.startDateTime);
    const e = new Date(event.endDateTime);
    const week = 7 * 864e5;
    setStart(toLocalInput(new Date(s.getTime() + week)));
    setEnd(toLocalInput(new Date(e.getTime() + week)));
  }, [event]);
  if (!event) return null;
  const bad = start && end && new Date(end) <= new Date(start) ? 'The end must be after the start.' : start && new Date(start) <= new Date(event.startDateTime) ? 'Pick a later start.' : null;

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    if (bad) return;
    const body = { newStartDateTime: fromLocalInput(start), newEndDateTime: fromLocalInput(end) };
    if (await run('postpone', () => api('POST', `/events/${encodeURIComponent(event!.eventId)}/postpone`, { body }), 'Event postponed')) onDone();
  }

  return (
    <Drawer open onClose={onClose} title={`Postpone · ${event.title}`} subtitle={`Now ${whenLabel(event)}`}
      footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Back</Button><Button type="submit" form="postpone-form" loading={busy === 'postpone'}>Postpone</Button></div>}>
      <form id="postpone-form" onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-2 gap-4">
          <Field label="New start" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} required />
          <Field label="New end" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} required error={bad} />
        </div>
        <p className="text-sm text-ink-500">If the new days aren’t free at {event.placeName ?? 'the place'}, G2 refuses and the event keeps its dates. Ticket holders keep their tickets.</p>
      </form>
    </Drawer>
  );
}

/** POST /events/{id}/cancel { reason }. Attendees are refunded by G3 when it hears EventCancelled. */
function CancelDrawer({ event, onClose, onDone }: { event: G2Event | null; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const { busy, run } = useRun();
  useEffect(() => setReason(''), [event]);
  if (!event) return null;

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    if (await run('cancel', () => api('POST', `/events/${encodeURIComponent(event!.eventId)}/cancel`, { body: { reason: reason.trim() } }), 'Event cancelled')) onDone();
  }

  return (
    <Drawer open onClose={onClose} title={`Cancel · ${event.title}`} subtitle={whenLabel(event)}
      footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Back</Button><Button type="submit" form="cancel-form" variant="danger" loading={busy === 'cancel'}>Cancel event</Button></div>}>
      <form id="cancel-form" onSubmit={submit} className="space-y-4">
        <Callout tone="warn" title="This can’t be undone">Ticket holders will see the event as cancelled and the place is released.</Callout>
        <div>
          <label htmlFor="cancel-reason" className="mb-1.5 block text-sm font-medium text-ink-700">Reason</label>
          <textarea id="cancel-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} required
            className="w-full rounded-lg bg-white px-3 py-2 text-sm shadow-sm ring-1 ring-inset ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500" />
        </div>
      </form>
    </Drawer>
  );
}

type TypeRow = { name: string; price: string; quantity: string; taken: number };

/**
 * Ticket types and prices live in G3: PUT /ticketing/events/{id}/ticket-types replaces the whole list
 * ({ ticketTypes: [{ name, price: "25.00", quantity }] }); the quantities add up to at most maxTickets. A type
 * with tickets sold or held keeps its price, can't go below what is taken and can't be removed. The
 * current list comes from GET /ticketing/events/{id}/sales.
 */
function TicketTypesDrawer({ event, onClose }: { event: G2Event | null; onClose: () => void }) {
  const id = event?.eventId;
  const current = useApi<Sales>(id ? `/ticketing/events/${encodeURIComponent(id)}/sales` : null);
  const [rows, setRows] = useState<TypeRow[]>([]);
  const { busy, run } = useRun();

  useEffect(() => {
    if (!id) return;
    const types = current.data?.eventId === id ? current.data.ticketTypes : null;
    setRows(types?.length
      ? types.map((t) => ({ name: t.name, price: t.price, quantity: String(t.quantity), taken: t.sold - t.returned + t.held }))
      : [{ name: 'General admission', price: '20.00', quantity: String(event?.maxTickets ?? 100), taken: 0 }]);
  }, [id, current.data, event?.maxTickets]);

  if (!event) return null;
  const total = rows.reduce((n, r) => n + (Number(r.quantity) || 0), 0);
  const over = total > event.maxTickets;
  const set = (i: number, k: keyof TypeRow, v: string) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const notFound = current.error instanceof ApiError && current.error.status === 404;

  async function save(ev: FormEvent) {
    ev.preventDefault();
    if (over) return;
    const body = { ticketTypes: rows.map((r) => ({ name: r.name.trim(), price: Number(r.price).toFixed(2), quantity: Number(r.quantity) })) };
    if (await run('types', () => api('PUT', `/ticketing/events/${encodeURIComponent(event!.eventId)}/ticket-types`, { body }), 'Tickets on sale', 'G3 Ticketing')) {
      current.reload();
      onClose();
    }
  }

  return (
    <Drawer open onClose={onClose} title={`Tickets · ${event.title}`} subtitle="Ticket types and prices · G3 Ticketing"
      footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Close</Button><Button type="submit" form="types-form" loading={busy === 'types'} disabled={over || rows.length === 0}>Save</Button></div>}>
      {current.loading && !current.data && !current.error ? (
        <Skeleton className="h-40" />
      ) : current.error && !notFound ? (
        <ErrorState error={current.error} owner="G3 Ticketing" onRetry={current.reload} />
      ) : (
        <form id="types-form" onSubmit={save} className="space-y-4">
          {current.data?.ticketTypes?.length ? (
            <p className="text-sm text-ink-500">On sale now. Saving replaces the list. A type with tickets sold keeps its price and can’t be removed.</p>
          ) : (
            <p className="text-sm text-ink-500">Attendees can buy once you add at least one ticket type.</p>
          )}
          {rows.map((r, i) => (
            <div key={i} className="grid grid-cols-[1fr_6rem_6rem_auto] items-end gap-2">
              <Field label={i === 0 ? 'Name' : ' '} value={r.name} onChange={(e) => set(i, 'name', e.target.value)} readOnly={r.taken > 0} required
                hint={r.taken > 0 ? `${r.taken.toLocaleString()} sold or held` : undefined} />
              <Field label={i === 0 ? 'Price (€)' : ' '} type="number" min={0} step="0.01" value={r.price} onChange={(e) => set(i, 'price', e.target.value)} readOnly={r.taken > 0} required />
              <Field label={i === 0 ? 'Quantity' : ' '} type="number" min={Math.max(1, r.taken)} value={r.quantity} onChange={(e) => set(i, 'quantity', e.target.value)} required />
              <Button type="button" variant="ghost" size="sm" aria-label="Remove ticket type" disabled={rows.length === 1 || r.taken > 0} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}><Trash2 className="size-4" /></Button>
            </div>
          ))}
          <Button type="button" variant="secondary" size="sm" icon={<Plus className="size-3.5" />} onClick={() => setRows((rs) => [...rs, { name: '', price: '0.00', quantity: '1', taken: 0 }])}>Add type</Button>
          <p className={over ? 'text-sm font-medium text-rose-600' : 'text-sm text-ink-500'}>
            {total.toLocaleString()} of {event.maxTickets.toLocaleString()} tickets
            {rows.length > 0 && !over ? ` · from ${formatMoney(Math.min(...rows.map((r) => Number(r.price) || 0)))}` : ''}
            {over ? ' — more than the event allows.' : ''}
          </p>
        </form>
      )}
    </Drawer>
  );
}
