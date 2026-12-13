import { useState } from 'react';
import { Link } from 'react-router';
import { CreditCard, Download, FileText, QrCode, Star, Ticket, Undo2 } from 'lucide-react';
import { ReviewForm, ReviewList } from '../components/Reviews';
import { Checkout, type PayRequest } from '../components/Checkout';
import { whenLabel } from '../lib/events';
import { RETURN_WINDOW_HOURS, canReturn, money, ticketEnded, type G3Page, type G3Ticket, type Invoice, type VenueCharge } from '../lib/tickets';
import { api, describeError, downloadBlob } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatMoney, shortId } from '../lib/format';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { Button, Card, Drawer, EmptyState, ErrorState, PageHeader, Skeleton, StatusBadge, Tabs, cx } from '../components/ui';

// ---------------- My tickets (G3 Ticketing) ----------------
// GET /tickets/me: the caller's tickets with their event and venue. A VALID ticket can be returned up to
// 48 hours before the event (POST /tickets/{id}/return); G3 Billing then refunds it with a credit note.
// After the event G3 marks the tickets EXPIRED; their holders can review the event and its venue (G1).
export function TicketsPage() {
  return (
    <>
      <PageHeader eyebrow="G3 Ticketing" title="My tickets" description={`Your tickets. You can return one up to ${RETURN_WINDOW_HOURS} hours before the event, and review the events you went to.`} actions={<Link to="/events"><Button variant="secondary" icon={<Ticket className="size-4" />}>Find events</Button></Link>} />
      <TicketWallet />
    </>
  );
}

const TICKET_PAGE = 100;

function TicketWallet() {
  const [page, setPage] = useState(1);
  const { data, error, loading, reload } = useApi<G3Page<G3Ticket>>(`/tickets/me?page=${page}&pageSize=${TICKET_PAGE}`);
  const toast = useToast();
  const [returning, setReturning] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<G3Ticket | null>(null);
  const [now] = useState(() => Date.now());

  async function giveBack(t: G3Ticket) {
    const price = formatMoney(money(t.price), t.currency);
    if (!confirm(`Return your ${t.ticketType.name} ticket for “${t.event.title}”? ${price} will be refunded.`)) return;
    setReturning(t.ticketId);
    try {
      await api('POST', `/tickets/${encodeURIComponent(t.ticketId)}/return`);
      toast({ tone: 'success', title: 'Ticket returned', detail: `${price} will be refunded shortly; the credit note appears in Billing.` });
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
  const items = Array.isArray(data?.items) ? data.items : [];
  if (items.length === 0) {
    return (
      <Card>
        <EmptyState icon={<Ticket className="size-6" />} title="No tickets yet" action={<Link to="/events"><Button size="sm">Browse events</Button></Link>}>
          Tickets show up here once you’ve paid for a reservation.
        </EmptyState>
      </Card>
    );
  }
  const start = (t: G3Ticket) => t.event.startDateTime;
  const upcoming = items.filter((t) => t.status === 'VALID' && !ticketEnded(t, now)).sort((a, b) => start(a).localeCompare(start(b)));
  const past = items.filter((t) => (t.status === 'VALID' || t.status === 'EXPIRED') && ticketEnded(t, now)).sort((a, b) => start(b).localeCompare(start(a)));
  const gone = items.filter((t) => t.status === 'RETURNED' || t.status === 'CANCELLED');
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / TICKET_PAGE));

  const card = (t: G3Ticket) => {
    const ended = ticketEnded(t, now);
    const active = t.status === 'VALID' || t.status === 'EXPIRED';
    const where = [t.venue.name, t.venue.city].filter(Boolean).join(' · ');
    return (
      <div key={t.ticketId} className={cx('ticket-notch fade-in flex overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-ink-100', !active && 'opacity-70')}>
        <div className="flex flex-1 flex-col p-5">
          <p className="text-xs font-semibold uppercase tracking-wider text-brand-600">{!active ? t.status.toLowerCase() : ended ? 'Past event' : 'Admit one'}</p>
          <Link to={`/events?event=${encodeURIComponent(t.event.eventId)}`} className="mt-1 text-lg font-semibold leading-snug text-ink-900 hover:underline">{t.event.title}</Link>
          <p className="mt-1 text-sm text-ink-500">{whenLabel(t.event)}</p>
          {where && <p className="text-sm text-ink-500">{where}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs font-medium text-ink-500">
            {t.status !== 'VALID' && <StatusBadge value={t.status} />}
            <span>{t.ticketType.name}</span>
            <span>{formatMoney(money(t.price), t.currency)}</span>
          </div>
          {active && (
            <div className="mt-auto flex flex-wrap items-center gap-2 pt-4">
              {canReturn(t, now) && <Button size="sm" variant="secondary" icon={<Undo2 className="size-3.5" />} loading={returning === t.ticketId} onClick={() => giveBack(t)}>Return ticket</Button>}
              {!ended && !canReturn(t, now) && <span className="text-xs text-ink-500">Returns closed {RETURN_WINDOW_HOURS} h before the event</span>}
              {ended && <Button size="sm" variant="secondary" icon={<Star className="size-3.5" />} onClick={() => setReviewing(t)}>Write a review</Button>}
            </div>
          )}
        </div>
        <div className="flex w-28 flex-col items-center justify-center gap-2 border-l-2 border-dashed border-ink-100 bg-ink-25 p-3">
          <QrCode className="size-12 text-ink-800" aria-hidden />
          <span className="font-mono text-[10px] text-ink-500">{shortId(t.ticketId)}</span>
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
      {gone.length > 0 && (
        <details className="mt-8">
          <summary className="cursor-pointer text-sm font-semibold text-ink-900">Returned and cancelled ({gone.length})</summary>
          <div className="mt-3 grid gap-4 md:grid-cols-2">{gone.map(card)}</div>
        </details>
      )}
      {pages > 1 && (
        <div className="mt-8 flex items-center justify-center gap-3">
          <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
          <span className="text-sm text-ink-500">Page {page} of {pages}</span>
          <Button size="sm" variant="secondary" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</Button>
        </div>
      )}
      <Drawer open={!!reviewing} onClose={() => setReviewing(null)} title={`Review “${reviewing?.event.title ?? ''}”`} subtitle="POST /reviews · G1 Reviews">
        {reviewing && <ReviewForm eventId={reviewing.event.eventId} hasVenue={!!reviewing.venue.placeId} onDone={() => setReviewing(null)} />}
      </Drawer>
    </>
  );
}

// ---------------- Billing (G3 Billing) ----------------
// Invoices and credit notes (refunds) from GET /invoices/me, each also as a PDF. Promoters see and pay what
// they owe for the places they booked (GET /venue-charges, POST /venue-charges/{id}/payments); admins see all.
export function BillingPage() {
  const { hasRole } = useAuth();
  const canSeeCharges = hasRole('promoter', 'admin');
  const [tab, setTab] = useState<'invoices' | 'charges'>('invoices');
  return (
    <>
      <PageHeader eyebrow="G3 Billing" title="Billing" description="Your invoices, and credit notes for refunds. Promoters also pay for the places they book here." />
      {canSeeCharges && (
        <div className="mb-5">
          <Tabs value={tab} onChange={setTab} items={[{ value: 'invoices', label: 'Invoices' }, { value: 'charges', label: 'Venue charges' }]} />
        </div>
      )}
      {tab === 'charges' && canSeeCharges ? <VenueCharges /> : <Invoices />}
    </>
  );
}

const INVOICE_PAGE = 50;

function Invoices() {
  const [page, setPage] = useState(1);
  const { data, error, loading, reload } = useApi<G3Page<Invoice>>(`/invoices/me?page=${page}&pageSize=${INVOICE_PAGE}`);
  const toast = useToast();
  const [downloading, setDownloading] = useState<string | null>(null);

  async function pdf(inv: Invoice) {
    setDownloading(inv.invoiceId);
    try {
      const blob = await downloadBlob(`/invoices/${encodeURIComponent(inv.invoiceId)}`, 'application/pdf');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${inv.number || inv.invoiceId}.pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      const { title, detail } = describeError(e, 'G3 Billing');
      toast({ tone: 'error', title, detail });
    } finally {
      setDownloading(null);
    }
  }

  if (loading && data === undefined) return <Skeleton className="h-48" />;
  if (error) return <Card><ErrorState error={error} owner="G3 Billing" onRetry={reload} /></Card>;
  const items = Array.isArray(data?.items) ? data.items : [];
  if (items.length === 0) {
    return <Card><EmptyState icon={<FileText className="size-6" />} title="No invoices yet">An invoice is issued when you pay for tickets.</EmptyState></Card>;
  }
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / INVOICE_PAGE));
  return (
    <Card className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-left text-xs font-semibold uppercase tracking-wider text-ink-500">
          <tr><th className="px-5 py-3">Number</th><th className="px-5 py-3">Type</th><th className="px-5 py-3">For</th><th className="px-5 py-3">Date</th><th className="px-5 py-3 text-right">Total</th><th className="px-5 py-3" /></tr>
        </thead>
        <tbody>
          {items.map((inv) => {
            const credit = inv.type === 'CREDIT_NOTE';
            return (
              <tr key={inv.invoiceId} className="border-t border-ink-100">
                <td className="px-5 py-3 font-mono text-xs">{inv.number}</td>
                <td className="px-5 py-3">{credit ? <StatusBadge value="Credit note" /> : 'Invoice'}</td>
                <td className="px-5 py-3 text-ink-600">{inv.purpose === 'VENUE_RENTAL' ? 'Venue rental' : 'Tickets'}</td>
                <td className="px-5 py-3 text-ink-600">{formatDate(inv.issuedAt)}</td>
                <td className={cx('px-5 py-3 text-right font-semibold tabular-nums', credit && 'text-emerald-700')}>{credit ? '−' : ''}{formatMoney(money(inv.total), inv.currency)}</td>
                <td className="px-5 py-3 text-right">
                  <Button size="sm" variant="ghost" icon={<Download className="size-3.5" />} loading={downloading === inv.invoiceId} onClick={() => pdf(inv)}>PDF</Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {pages > 1 && (
        <div className="flex items-center justify-center gap-3 border-t border-ink-100 p-3">
          <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
          <span className="text-sm text-ink-500">Page {page} of {pages}</span>
          <Button size="sm" variant="secondary" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</Button>
        </div>
      )}
    </Card>
  );
}

function VenueCharges() {
  const { hasRole } = useAuth();
  const toast = useToast();
  const { data, error, loading, reload } = useApi<G3Page<VenueCharge>>('/venue-charges?page=1&pageSize=100');
  const [paying, setPaying] = useState<VenueCharge | null>(null);
  const canPay = hasRole('promoter');

  async function pay({ body, idempotencyKey }: PayRequest) {
    await api('POST', `/venue-charges/${encodeURIComponent(paying!.chargeId)}/payments`, { body, headers: { 'Idempotency-Key': idempotencyKey } });
    toast({ tone: 'success', title: 'Venue paid', detail: 'The invoice is in your invoices.' });
    setPaying(null);
    reload();
  }

  if (loading && data === undefined) return <Skeleton className="h-48" />;
  if (error) return <Card><ErrorState error={error} owner="G3 Billing" onRetry={reload} /></Card>;
  const items = Array.isArray(data?.items) ? data.items : [];
  if (items.length === 0) {
    return <Card><EmptyState icon={<CreditCard className="size-6" />} title="No venue charges">A charge appears when a place is booked for one of your events.</EmptyState></Card>;
  }
  return (
    <>
      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs font-semibold uppercase tracking-wider text-ink-500">
            <tr><th className="px-5 py-3">Event</th><th className="px-5 py-3">Last day</th><th className="px-5 py-3">Status</th><th className="px-5 py-3 text-right">Amount</th><th className="px-5 py-3 text-right">Due</th><th className="px-5 py-3" /></tr>
          </thead>
          <tbody>
            {items.map((c) => (
              <tr key={c.chargeId} className="border-t border-ink-100">
                <td className="px-5 py-3"><EventTitle id={c.eventId} /></td>
                <td className="px-5 py-3 text-ink-600">{formatDate(c.lastDay, { time: false })}</td>
                <td className="px-5 py-3"><StatusBadge value={c.status} /></td>
                <td className="px-5 py-3 text-right tabular-nums">
                  {formatMoney(money(c.amount), 'EUR')}
                  {money(c.credit) > 0 && <span className="block text-xs text-emerald-700">−{formatMoney(money(c.credit), 'EUR')} already paid</span>}
                </td>
                <td className="px-5 py-3 text-right font-semibold tabular-nums">{c.status === 'PENDING' ? formatMoney(money(c.amountDue), 'EUR') : '—'}</td>
                <td className="px-5 py-3 text-right">
                  {c.status === 'PENDING' && canPay && <Button size="sm" icon={<CreditCard className="size-3.5" />} onClick={() => setPaying(c)}>Pay</Button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Drawer open={!!paying} onClose={() => setPaying(null)} title="Pay for the venue" subtitle="POST /venue-charges/{id}/payments · G3 Billing">
        {paying && (
          <>
            <p className="mb-4 text-sm text-ink-600"><EventTitle id={paying.eventId} />Booked until {formatDate(paying.lastDay, { time: false })}.</p>
            <Checkout amount={paying.amountDue} onPay={pay} />
          </>
        )}
      </Drawer>
    </>
  );
}

/** An event's title from G2 (GET /events/{id}, public), or a short id if G2 can't tell. */
function EventTitle({ id }: { id: string }) {
  const { data } = useApi<{ title?: string }>(`/events/${encodeURIComponent(id)}`);
  return <span className="block font-medium text-ink-900">{data?.title || `Event ${shortId(id)}`}</span>;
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
