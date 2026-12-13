import { useState } from 'react';
import { Link } from 'react-router';
import { CreditCard, QrCode, Star, Ticket, Undo2 } from 'lucide-react';
import { ReviewForm, ReviewList } from '../components/Reviews';
import { isConcluded } from '../lib/events';
import { api, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatMoney, shortId } from '../lib/format';
import { useToast } from '../lib/toast';
import { asList, useApi } from '../lib/useApi';
import { ResourceView, RecordDrawer } from '../components/ResourceView';
import { Button, Card, Drawer, EmptyState, ErrorState, PageHeader, Skeleton, StatusBadge, Tabs, cx } from '../components/ui';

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
