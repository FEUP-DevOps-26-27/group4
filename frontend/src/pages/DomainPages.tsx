import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { Building2, CalendarPlus, CreditCard, Plus, QrCode, Ticket } from 'lucide-react';
import { api, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatMoney, shortId } from '../lib/format';
import { useToast } from '../lib/toast';
import { asList, useApi } from '../lib/useApi';
import { ResourceView, RecordDrawer } from '../components/ResourceView';
import { Button, Card, Drawer, EmptyState, ErrorState, Field, PageHeader, Select, Skeleton, StatusBadge, Tabs } from '../components/ui';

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
  const [open, setOpen] = useState<Row | null>(null);
  const rows = asList(data);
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
  const sorted = [...rows].sort((a, b) => s(a.starts_at ?? a.event_date).localeCompare(s(b.starts_at ?? b.event_date)));
  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        {sorted.map((t, i) => {
          const id = s(t.ticket_id ?? t.id ?? t.code);
          const title = s(t.event_title ?? t.event_name ?? t.title ?? (t.event as Row | undefined)?.title) || 'Ticket';
          const when = s(t.starts_at ?? t.event_date ?? t.date);
          const past = when && new Date(when).getTime() < Date.now();
          return (
            <button key={id || i} onClick={() => setOpen(t)} className="ticket-notch fade-in flex overflow-hidden rounded-2xl bg-white text-left shadow-sm ring-1 ring-ink-100 transition-shadow hover:shadow-md">
              <div className="flex-1 p-5">
                <p className="text-xs font-semibold uppercase tracking-wider text-brand-600">{past ? 'Past event' : 'Admit one'}</p>
                <h3 className="mt-1 text-lg font-semibold leading-snug text-ink-900">{title}</h3>
                {when && <p className="mt-1 text-sm text-ink-500">{formatDate(when)}</p>}
                <div className="mt-4 flex items-center gap-2">
                  {t.status !== undefined && <StatusBadge value={s(t.status)} />}
                  {t.seat !== undefined && <span className="text-xs font-medium text-ink-500">Seat {s(t.seat)}</span>}
                </div>
              </div>
              <div className="flex w-28 flex-col items-center justify-center gap-2 border-l-2 border-dashed border-ink-100 bg-ink-25 p-3">
                <QrCode className="size-12 text-ink-800" aria-hidden />
                <span className="font-mono text-[10px] text-ink-500">{shortId(id)}</span>
              </div>
            </button>
          );
        })}
      </div>
      <RecordDrawer row={open} owner="G3 Ticketing" onClose={() => setOpen(null)} />
    </>
  );
}

// ---------------- Billing (G3 Billing) ----------------
export function BillingPage() {
  const { hasRole } = useAuth();
  const toast = useToast();
  const canSeeCharges = hasRole('venue-manager', 'admin');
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
      <PageHeader eyebrow="G1 Reviews" title="Reviews" description="What people are saying about recent events. To write a review, open an event in Discover." actions={<Link to="/events"><Button variant="secondary">Go to events</Button></Link>} />
      <ResourceView path="/reviews" owner="G1 Reviews" emptyTitle="No reviews yet" emptyText="Reviews appear once attendees rate an event." />
    </>
  );
}

// ---------------- Promoter studio (G2) ----------------
export function PromoterPage() {
  const toast = useToast();
  const [tab, setTab] = useState<'mine' | 'promoters'>('mine');
  const [creating, setCreating] = useState(false);
  const [version, setVersion] = useState(0);
  const [cancelling, setCancelling] = useState<string | null>(null);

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
        title="Promoter studio"
        description="Publish events and keep track of the ones you run."
        actions={<Button icon={<CalendarPlus className="size-4" />} onClick={() => setCreating(true)}>New event</Button>}
      />
      <div className="mb-5">
        <Tabs value={tab} onChange={setTab} items={[{ value: 'mine', label: 'My events' }, { value: 'promoters', label: 'Promoters' }]} />
      </div>
      {tab === 'mine' ? (
        <ResourceView
          path="/me/events"
          owner="G2 Events"
          version={version}
          emptyTitle="You haven’t published any events"
          emptyText="Create your first event and it will appear in the public catalogue."
          emptyAction={<Button size="sm" onClick={() => setCreating(true)}>New event</Button>}
          actions={(row, reload) =>
            /cancel/i.test(s(row.status)) ? null : (
              <Button size="sm" variant="secondary" loading={cancelling === s(row.event_id ?? row.id)} onClick={() => cancel(row, reload)}>Cancel event</Button>
            )
          }
        />
      ) : (
        <ResourceView path="/promoters" owner="G2 Events" emptyTitle="No promoters" />
      )}
      <CreateEventDrawer open={creating} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); setVersion((v) => v + 1); setTab('mine'); }} />
    </>
  );
}

function CreateEventDrawer({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const toast = useToast();
  const venues = useApi<unknown>(open ? '/venues' : null);
  const venueList = asList(venues.data) ?? [];
  const [f, setF] = useState({ title: '', category: '', starts_at: '', venue_id: '', price_from: '', capacity: '', description: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('POST', '/events', {
        body: {
          title: f.title.trim(), category: f.category.trim() || undefined, description: f.description.trim() || undefined,
          starts_at: f.starts_at ? new Date(f.starts_at).toISOString() : undefined, venue_id: f.venue_id || undefined,
          price_from: f.price_from ? Number(f.price_from) : undefined, capacity: f.capacity ? Number(f.capacity) : undefined,
        },
      });
      toast({ tone: 'success', title: 'Event published', detail: f.title });
      setF({ title: '', category: '', starts_at: '', venue_id: '', price_from: '', capacity: '', description: '' });
      onCreated();
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="New event"
      subtitle="POST /events · G2 Events"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="new-event" loading={busy}>Publish event</Button>
        </div>
      }
    >
      <form id="new-event" onSubmit={submit} className="space-y-4">
        {!!err && <ErrorState compact error={err} owner="G2 Events" />}
        <Field label="Title" required value={f.title} onChange={set('title')} placeholder="Summer Sessions" />
        <div className="grid grid-cols-2 gap-4">
          <Field label="Category" value={f.category} onChange={set('category')} placeholder="Jazz" />
          <Field label="Starts" type="datetime-local" required value={f.starts_at} onChange={set('starts_at')} />
        </div>
        <Select label="Venue" value={f.venue_id} onChange={set('venue_id')}>
          <option value="">{venues.loading ? 'Loading venues…' : venues.error ? 'Venues unavailable' : 'Choose a venue'}</option>
          {venueList.map((v) => (
            <option key={s(v.venue_id ?? v.id)} value={s(v.venue_id ?? v.id)}>{s(v.name)}{v.city ? ` · ${s(v.city)}` : ''}</option>
          ))}
        </Select>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Price from (€)" type="number" min={0} step="0.5" value={f.price_from} onChange={set('price_from')} />
          <Field label="Capacity" type="number" min={1} value={f.capacity} onChange={set('capacity')} hint="Defaults to the venue’s capacity" />
        </div>
        <div>
          <label htmlFor="desc" className="mb-1.5 block text-sm font-medium text-ink-700">Description</label>
          <textarea id="desc" rows={4} value={f.description} onChange={set('description')} className="block w-full rounded-lg px-3.5 py-2.5 text-sm shadow-sm ring-1 ring-inset ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500" />
        </div>
      </form>
    </Drawer>
  );
}

// ---------------- Venues (G5) ----------------
export function VenuesPage() {
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [version, setVersion] = useState(0);
  const [f, setF] = useState({ name: '', city: '', capacity: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('POST', '/venues', { body: { name: f.name.trim(), city: f.city.trim() || undefined, capacity: f.capacity ? Number(f.capacity) : undefined } });
      toast({ tone: 'success', title: 'Venue added', detail: f.name });
      setF({ name: '', city: '', capacity: '' });
      setCreating(false);
      setVersion((v) => v + 1);
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader eyebrow="G5 Venues" title="Venues" description="Spaces available for events on the platform." actions={<Button icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>Add venue</Button>} />
      <ResourceView path="/venues" owner="G5 Venues" version={version} emptyTitle="No venues yet" emptyAction={<Button size="sm" onClick={() => setCreating(true)}>Add venue</Button>} />
      <Drawer
        open={creating}
        onClose={() => setCreating(false)}
        title="Add venue"
        subtitle="POST /venues · G5 Venues"
        footer={<div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setCreating(false)}>Cancel</Button><Button type="submit" form="new-venue" loading={busy} icon={<Building2 className="size-4" />}>Add venue</Button></div>}
      >
        <form id="new-venue" onSubmit={submit} className="space-y-4">
          {!!err && <ErrorState compact error={err} owner="G5 Venues" />}
          <Field label="Name" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <div className="grid grid-cols-2 gap-4">
            <Field label="City" value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} />
            <Field label="Capacity" type="number" min={1} value={f.capacity} onChange={(e) => setF({ ...f, capacity: e.target.value })} />
          </div>
        </form>
      </Drawer>
    </>
  );
}
