import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Building2, CalendarRange, EyeOff, Eye, Pencil, Plus, Search, Star, Store, Trash2 } from 'lucide-react';
import { Stars } from './EventsPage';
import { ReviewsDrawer } from '../components/Reviews';
import { api, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatMoney } from '../lib/format';
import { useToast } from '../lib/toast';
import { asList, useApi } from '../lib/useApi';
import {
  VENUE_TYPES, amount, cityOf, dayOf, rememberVenue, rememberedVenues, toAmount, typeLabel,
  type Booking, type Venue, type VenueDetails,
} from '../lib/venues';
import { Badge, Button, Card, Drawer, EmptyState, ErrorState, Field, PageHeader, Select, Skeleton, StatusBadge } from '../components/ui';

// Venues live in Places (G5). Anyone signed in can search the Listed ones; a venue manager submits venues
// and manages their own: details, listing, removal and bookings. Admins have no special rights in Places.

const daysLabel = (first: string, last: string) =>
  first === last ? formatDate(`${first}T12:00:00`, { time: false }) : `${formatDate(`${first}T12:00:00`, { time: false })} – ${formatDate(`${last}T12:00:00`, { time: false })}`;

/** One venue, as G5 describes it. */
export function VenueCard({ v, actions, children }: { v: Venue; actions?: ReactNode; children?: ReactNode }) {
  const price = amount(v.pricePerDay);
  const equipment = Array.isArray(v.equipment) ? v.equipment : [];
  const rooms = Array.isArray(v.rooms) ? v.rooms : [];
  return (
    <li className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-ink-100">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 font-semibold text-ink-900">
            {v.name}
            {v.listed === false && <Badge tone="bg-amber-50 text-amber-900 ring-amber-200">Unlisted</Badge>}
          </p>
          <p className="text-sm text-ink-500">
            {[typeLabel(v.type), cityOf(v), v.capacity ? `${Number(v.capacity).toLocaleString()} people` : '', v.area ? `${Number(v.area).toLocaleString()} m²` : '',
              `${v.roomCount ?? rooms.length} room${(v.roomCount ?? rooms.length) === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}
          </p>
          {v.address && <p className="text-xs text-ink-400">{[v.address.street, [v.address.postalCode, v.address.city].filter(Boolean).join(' ')].filter(Boolean).join(', ')}</p>}
          {rooms.length > 0 && <p className="mt-1 text-xs text-ink-500">Rooms: {rooms.map((r) => `${r.name} (${Number(r.capacity).toLocaleString()})`).join(', ')}</p>}
          {equipment.length > 0 && <p className="text-xs text-ink-500">Equipment: {equipment.map((x) => `${x.item} × ${x.quantity}`).join(', ')}</p>}
        </div>
        {price !== null && (
          <p className="shrink-0 text-right text-sm font-semibold text-ink-900">
            {formatMoney(price, 'EUR')}<span className="block text-xs font-normal text-ink-500">per day</span>
          </p>
        )}
      </div>
      <div className="mt-2 flex items-center gap-2">
        {typeof v.rating === 'number' ? <><Stars value={Math.round(v.rating)} /><span className="text-xs text-ink-500">{v.rating.toFixed(1)}</span></> : <span className="text-xs text-ink-500">Not rated yet</span>}
      </div>
      {children}
      {actions && <div className="mt-3 flex flex-wrap gap-2">{actions}</div>}
    </li>
  );
}

// ---------------- Venues: search the Listed venues ----------------
export function VenuesPage() {
  const { hasRole } = useAuth();
  const [f, setF] = useState({ city: '', type: '', minCapacity: '' });
  const [query, setQuery] = useState('');
  const [reviewing, setReviewing] = useState<{ title: string; query: string } | null>(null);
  const { data, error, loading, reload } = useApi<unknown>(`/venues${query}`);
  const venues = (asList(data) ?? []) as unknown as Venue[];
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));

  function search(e: FormEvent) {
    e.preventDefault();
    const q = new URLSearchParams();
    if (f.city.trim()) q.set('city', f.city.trim());
    if (f.type) q.set('type', f.type);
    if (Number(f.minCapacity) >= 1) q.set('minCapacity', String(Math.floor(Number(f.minCapacity))));
    setQuery(q.size ? `?${q}` : '');
  }

  return (
    <>
      <PageHeader
        eyebrow="G5 Places"
        title="Venues"
        description={hasRole('promoter') ? 'Listed venues, with their ratings and reviews. To book one, start a new event in the Event studio.' : 'Listed venues, with their ratings and reviews.'}
        actions={hasRole('venue-manager') ? <Link to="/my-venues"><Button variant="secondary" icon={<Store className="size-4" />}>My venues</Button></Link> : undefined}
      />
      <form onSubmit={search} className="mb-5 grid gap-3 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
        <Field label="City" value={f.city} onChange={set('city')} placeholder="Porto" />
        <Select label="Type" value={f.type} onChange={set('type')}>
          <option value="">Any type</option>
          {VENUE_TYPES.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}
        </Select>
        <Field label="At least (people)" type="number" min={1} value={f.minCapacity} onChange={set('minCapacity')} />
        <Button type="submit" icon={<Search className="size-4" />}>Search</Button>
      </form>
      {loading && data === undefined ? (
        <div className="grid gap-3 md:grid-cols-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-36" />)}</div>
      ) : error ? (
        <Card><ErrorState error={error} owner="G5 Places" onRetry={reload} /></Card>
      ) : venues.length === 0 ? (
        <Card><EmptyState icon={<Building2 className="size-6" />} title="No venues found">{query ? 'Try another city, type or size.' : 'Venue managers add the venues.'}</EmptyState></Card>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2">
          {venues.map((v) => (
            <VenueCard key={v.id} v={v} actions={
              <Button size="sm" variant="secondary" icon={<Star className="size-3.5" />} onClick={() => setReviewing({ title: `Reviews · ${v.name}`, query: `venue_id=${encodeURIComponent(v.id)}` })}>
                Reviews
              </Button>
            } />
          ))}
        </ul>
      )}
      <ReviewsDrawer target={reviewing} onClose={() => setReviewing(null)} />
    </>
  );
}

// ---------------- My venues: for venue managers ----------------
// G5 has no "my venues" list and its search returns only Listed venues. So this page takes the caller's
// venues from the search (venueManagerId = their id) and also reads, one by one, the venues this browser
// saw them submit, so an Unlisted venue doesn't disappear.
export function MyVenuesPage() {
  const { claims } = useAuth();
  const me = String(claims?.sub ?? '');
  const toast = useToast();
  const [venues, setVenues] = useState<Venue[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState<Venue | 'new' | null>(null);
  const [bookingsOf, setBookingsOf] = useState<Venue | null>(null);
  const [reviewing, setReviewing] = useState<{ title: string; query: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!me) return;
    setError(null);
    try {
      const listed = ((asList(await api<unknown>('GET', '/venues')) ?? []) as unknown as Venue[]).filter((v) => v.venueManagerId === me);
      const known = new Set(listed.map((v) => v.id));
      const others = await Promise.all(rememberedVenues(me).filter((id) => !known.has(id)).map(async (id) => {
        try {
          return await api<Venue>('GET', `/venues/${encodeURIComponent(id)}`);
        } catch {
          rememberVenue(me, id, false); // removed, or no longer readable
          return null;
        }
      }));
      const mine = [...listed, ...others.filter((v): v is Venue => !!v && v.venueManagerId === me)];
      mine.forEach((v) => rememberVenue(me, v.id));
      setVenues(mine.sort((a, b) => a.name.localeCompare(b.name)));
    } catch (e) {
      setError(e);
    }
  }, [me]);
  useEffect(() => { load(); }, [load]);

  async function act(v: Venue, what: 'unlist' | 'relist' | 'remove') {
    if (what === 'remove' && !confirm(`Remove “${v.name}” from Places? This can’t be undone.`)) return;
    if (what === 'unlist' && !confirm(`Unlist “${v.name}”? It leaves search and takes no new bookings; its bookings stand.`)) return;
    setBusy(`${what}:${v.id}`);
    try {
      if (what === 'remove') await api('DELETE', `/venues/${encodeURIComponent(v.id)}`);
      else await api('POST', `/venues/${encodeURIComponent(v.id)}/${what}`);
      if (what === 'remove') rememberVenue(me, v.id, false);
      toast({ tone: 'success', title: what === 'remove' ? 'Venue removed' : what === 'unlist' ? 'Venue unlisted' : 'Venue listed again', detail: v.name });
      load();
    } catch (e) {
      const { title, detail } = describeError(e, 'G5 Places');
      toast({ tone: 'error', title, detail });
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="G5 Places"
        title="My venues"
        description="The venues you manage in Places: their details, whether they’re listed in search, and their bookings."
        actions={<Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Submit a venue</Button>}
      />
      {error ? (
        <Card><ErrorState error={error} owner="G5 Places" onRetry={load} /></Card>
      ) : venues === null ? (
        <div className="grid gap-3 md:grid-cols-2">{[0, 1].map((i) => <Skeleton key={i} className="h-40" />)}</div>
      ) : venues.length === 0 ? (
        <Card>
          <EmptyState icon={<Store className="size-6" />} title="No venues yet" action={<Button size="sm" onClick={() => setEditing('new')}>Submit a venue</Button>}>
            Submit your first venue: promoters find it in search as soon as it’s listed.
          </EmptyState>
        </Card>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2">
          {venues.map((v) => (
            <VenueCard key={v.id} v={v} actions={
              <>
                <Button size="sm" variant="secondary" icon={<CalendarRange className="size-3.5" />} onClick={() => setBookingsOf(v)}>Bookings</Button>
                <Button size="sm" variant="secondary" icon={<Pencil className="size-3.5" />} onClick={() => setEditing(v)}>Edit</Button>
                {v.listed
                  ? <Button size="sm" variant="secondary" icon={<EyeOff className="size-3.5" />} loading={busy === `unlist:${v.id}`} onClick={() => act(v, 'unlist')}>Unlist</Button>
                  : <Button size="sm" variant="secondary" icon={<Eye className="size-3.5" />} loading={busy === `relist:${v.id}`} onClick={() => act(v, 'relist')}>List again</Button>}
                <Button size="sm" variant="secondary" icon={<Star className="size-3.5" />} onClick={() => setReviewing({ title: `Reviews · ${v.name}`, query: `venue_id=${encodeURIComponent(v.id)}` })}>Reviews</Button>
                <Button size="sm" variant="secondary" icon={<Trash2 className="size-3.5" />} loading={busy === `remove:${v.id}`} onClick={() => act(v, 'remove')}>Remove</Button>
              </>
            } />
          ))}
        </ul>
      )}
      <VenueFormDrawer
        venue={editing}
        onClose={() => setEditing(null)}
        onSaved={(id) => { if (id) rememberVenue(me, id); setEditing(null); load(); }}
      />
      <BookingsDrawer venue={bookingsOf} onClose={() => setBookingsOf(null)} />
      <ReviewsDrawer target={reviewing} onClose={() => setReviewing(null)} />
    </>
  );
}

// ---------------- Submit or edit a venue (POST /venues, PATCH /venues/{id}) ----------------
type Form = Record<'name' | 'street' | 'postalCode' | 'city' | 'latitude' | 'longitude' | 'capacity' | 'area' | 'pricePerDay' | 'type' | 'images' | 'equipment' | 'rooms', string>;
const BLANK: Form = { name: '', street: '', postalCode: '', city: '', latitude: '', longitude: '', capacity: '', area: '', pricePerDay: '', type: 'auditorium', images: '', equipment: '', rooms: '' };

const toForm = (v: Venue): Form => ({
  name: v.name, street: v.address?.street ?? '', postalCode: v.address?.postalCode ?? '', city: v.address?.city ?? '',
  latitude: String(v.coordinates?.latitude ?? ''), longitude: String(v.coordinates?.longitude ?? ''),
  capacity: String(v.capacity ?? ''), area: String(v.area ?? ''), pricePerDay: String(amount(v.pricePerDay) ?? ''), type: v.type,
  images: (v.images ?? []).join('\n'),
  equipment: (v.equipment ?? []).map((x) => `${x.item}, ${x.quantity}`).join('\n'),
  rooms: (v.rooms ?? []).map((r) => `${r.name}, ${r.capacity}, ${r.area}, ${r.layoutImage}`).join('\n'),
});

/** The form as G5's VenueDetails, or the first problem found in it. */
function toDetails(f: Form): VenueDetails | string {
  const lines = (t: string) => t.split('\n').map((x) => x.trim()).filter(Boolean);
  const equipment = [];
  for (const l of lines(f.equipment)) {
    const m = /^(.+?)\s*,\s*(\d+)$/.exec(l);
    if (!m || Number(m[2]) < 1) return `Equipment “${l}”: write the item, a comma and how many, such as “projector, 2”.`;
    equipment.push({ item: m[1], quantity: Number(m[2]) });
  }
  const rooms = [];
  for (const l of lines(f.rooms)) {
    const p = l.split(',').map((x) => x.trim());
    const [name, cap, area, image] = [p.slice(0, -3).join(', '), Number(p.at(-3)), Number(p.at(-2)), p.at(-1) ?? ''];
    if (p.length < 4 || !name || !Number.isInteger(cap) || cap < 1 || !(area > 0) || !/^https?:\/\//.test(image)) {
      return `Room “${l}”: write the name, people, area in m² and the layout image address, separated by commas.`;
    }
    rooms.push({ name, capacity: cap, area, layoutImage: image });
  }
  const images = lines(f.images);
  if (images.some((x) => !/^https?:\/\/\S+$/.test(x))) return 'Each image must be an address starting with https://';
  return {
    name: f.name.trim(),
    address: { street: f.street.trim(), postalCode: f.postalCode.trim(), city: f.city.trim() },
    coordinates: { latitude: Number(f.latitude), longitude: Number(f.longitude) },
    capacity: Math.floor(Number(f.capacity)), area: Number(f.area), pricePerDay: toAmount(Number(f.pricePerDay) || 0), type: f.type,
    images, equipment, rooms,
  };
}

function VenueFormDrawer({ venue, onClose, onSaved }: { venue: Venue | 'new' | null; onClose: () => void; onSaved: (id?: string) => void }) {
  const toast = useToast();
  const editing = venue && venue !== 'new' ? venue : null;
  const [f, setF] = useState<Form>(BLANK);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const set = (k: keyof Form) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  useEffect(() => {
    setF(editing ? toForm(editing) : BLANK);
    setErr(null);
  }, [venue]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(e: FormEvent) {
    e.preventDefault();
    const details = toDetails(f);
    if (typeof details === 'string') return setErr(new Error(details));
    setBusy(true);
    setErr(null);
    try {
      if (!editing) {
        const created = await api<Venue>('POST', '/venues', { body: details });
        toast({ tone: 'success', title: 'Venue submitted', detail: `${details.name} is listed and can be booked.` });
        onSaved(created?.id);
      } else {
        // PATCH sends only what changed; a list is replaced whole.
        const before = toDetails(toForm(editing)) as VenueDetails;
        const changes = Object.fromEntries(Object.entries(details).filter(([k, val]) => JSON.stringify(val) !== JSON.stringify(before[k as keyof VenueDetails])));
        if (!Object.keys(changes).length) {
          toast({ tone: 'info', title: 'Nothing changed' });
          return onSaved();
        }
        await api('PATCH', `/venues/${encodeURIComponent(editing.id)}`, { body: changes });
        toast({ tone: 'success', title: 'Venue updated', detail: changes.pricePerDay ? 'The new price applies to new bookings only.' : details.name });
        onSaved();
      }
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer
      open={!!venue}
      onClose={onClose}
      title={editing ? `Edit “${editing.name}”` : 'Submit a venue'}
      subtitle={editing ? 'PATCH /venues/{id} · G5 Places' : 'POST /venues · G5 Places'}
      footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="venue-form" loading={busy} icon={<Building2 className="size-4" />}>{editing ? 'Save changes' : 'Submit venue'}</Button></div>}
    >
      <form id="venue-form" onSubmit={submit} className="space-y-4">
        {!!err && <ErrorState compact error={err} owner="G5 Places" />}
        <Field label="Name" required value={f.name} onChange={set('name')} placeholder="Coliseu do Porto" />
        <Field label="Street" required value={f.street} onChange={set('street')} placeholder="Rua de Passos Manuel 137" />
        <div className="grid grid-cols-2 gap-4">
          <Field label="Postal code" required value={f.postalCode} onChange={set('postalCode')} placeholder="4000-385" />
          <Field label="City" required value={f.city} onChange={set('city')} placeholder="Porto" />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Latitude" type="number" step="any" min={-90} max={90} required value={f.latitude} onChange={set('latitude')} placeholder="41.1466" />
          <Field label="Longitude" type="number" step="any" min={-180} max={180} required value={f.longitude} onChange={set('longitude')} placeholder="-8.6058" />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <Select label="Type" value={f.type} onChange={set('type')}>
            {VENUE_TYPES.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}
          </Select>
          <Field label="Price per day (€)" type="number" min={0} step="0.01" required value={f.pricePerDay} onChange={set('pricePerDay')} />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Capacity (people)" type="number" min={1} required value={f.capacity} onChange={set('capacity')} />
          <Field label="Area (m²)" type="number" min={0.01} step="any" required value={f.area} onChange={set('area')} />
        </div>
        <TextArea label="Rooms (optional)" value={f.rooms} onChange={set('rooms')} placeholder={'Sala Suggia, 1238, 1200, https://example.org/suggia.png'}
          hint="One per line: name, people, area in m², layout image address. Rooms describe the venue; the venue is booked whole." />
        <TextArea label="Equipment (optional)" value={f.equipment} onChange={set('equipment')} placeholder={'projector, 2\nmicrophone, 10'} hint="One per line: item, how many." />
        <TextArea label="Images (optional)" value={f.images} onChange={set('images')} placeholder="https://example.org/photo.jpg" hint="One address per line." />
      </form>
    </Drawer>
  );
}

function TextArea({ label, hint, value, onChange, placeholder }: { label: string; hint?: string; value: string; placeholder?: string; onChange: (e: { target: { value: string } }) => void }) {
  const id = `ta-${label.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-ink-700">{label}</label>
      <textarea id={id} rows={3} value={value} onChange={onChange} placeholder={placeholder}
        className="block w-full rounded-lg px-3.5 py-2.5 font-mono text-xs shadow-sm ring-1 ring-inset ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500" />
      {hint && <p className="mt-1.5 text-xs text-ink-500">{hint}</p>}
    </div>
  );
}

// ---------------- A venue's bookings (GET /venues/{id}/bookings) ----------------
function BookingsDrawer({ venue, onClose }: { venue: Venue | null; onClose: () => void }) {
  return (
    <Drawer open={!!venue} onClose={onClose} title={venue ? `Bookings · ${venue.name}` : ''} subtitle="GET /venues/{id}/bookings · G5 Places">
      {venue && <BookingList venue={venue} />}
    </Drawer>
  );
}

function BookingList({ venue }: { venue: Venue }) {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<unknown>(`/venues/${encodeURIComponent(venue.id)}/bookings`);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const today = dayOf(new Date());
  const all = (asList(data) ?? []) as unknown as Booking[];
  const upcoming = all.filter((b) => b.lastDay >= today);
  const ended = all.filter((b) => b.lastDay < today).reverse();

  async function cancel(b: Booking) {
    const reason = prompt('Cancel this booking? The promoter and G2 Events are told, with your reason.\n\nReason (optional):', '');
    if (reason === null) return;
    setCancelling(b.id);
    try {
      const q = reason.trim() ? `?reason=${encodeURIComponent(reason.trim().slice(0, 500))}` : '';
      await api('DELETE', `/venues/${encodeURIComponent(venue.id)}/bookings/${encodeURIComponent(b.id)}${q}`);
      toast({ tone: 'success', title: 'Booking cancelled', detail: daysLabel(b.firstDay, b.lastDay) });
      reload();
    } catch (e) {
      const { title, detail } = describeError(e, 'G5 Places');
      toast({ tone: 'error', title, detail });
    } finally {
      setCancelling(null);
    }
  }

  if (loading && data === undefined) return <Skeleton className="h-24" />;
  if (error) return <ErrorState compact error={error} owner="G5 Places" onRetry={reload} />;
  if (all.length === 0) return <p className="text-sm text-ink-500">No bookings yet. Promoters book the venue when they publish an event.</p>;
  const item = (b: Booking, past: boolean) => (
    <li key={b.id} className="rounded-xl p-3.5 ring-1 ring-ink-100">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-ink-900">{daysLabel(b.firstDay, b.lastDay)}</p>
          <EventName id={b.eventId} />
        </div>
        <div className="shrink-0 text-right">
          <p className="text-sm font-semibold text-ink-900">{formatMoney(amount(b.amount) ?? 0, 'EUR')}</p>
          {past && <StatusBadge value="ended" />}
        </div>
      </div>
      {!past && <div className="mt-2"><Button size="sm" variant="secondary" loading={cancelling === b.id} onClick={() => cancel(b)}>Cancel booking</Button></div>}
    </li>
  );
  return (
    <div className="space-y-5">
      {upcoming.length > 0 && <section><h3 className="mb-2 text-sm font-semibold text-ink-900">Upcoming</h3><ul className="space-y-2">{upcoming.map((b) => item(b, false))}</ul></section>}
      {ended.length > 0 && <section><h3 className="mb-2 text-sm font-semibold text-ink-900">Ended</h3><ul className="space-y-2">{ended.map((b) => item(b, true))}</ul></section>}
    </div>
  );
}

/** The event's title from G2 (GET /events/{id}), or its id if G2 can't tell. */
function EventName({ id }: { id: string }) {
  const { data } = useApi<Record<string, unknown>>(`/events/${encodeURIComponent(id)}`);
  const title = data && typeof data === 'object' ? String(data.title ?? data.name ?? '') : '';
  return <p className="truncate text-xs text-ink-500">{title || `Event ${id.slice(0, 8)}…`}</p>;
}
