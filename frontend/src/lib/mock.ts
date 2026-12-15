/**
 * In-browser demo backend, used when no VITE_API_URL is configured.
 *
 * The Users routes copy the real service (users-service/src/app.js): same validation, status codes and
 * problem+json bodies. Events (G2), tickets and billing (G3), reviews (G1) and venues (G5) follow those
 * groups' published APIs. G3's payment provider is a test one: a token starting with "tok_decline" is refused.
 * State is kept in localStorage so it survives reloads; "Reset demo data" on the System page clears it.
 */
import { b64urlEncode, decodeJwt, rolesFromClaims } from './jwt';
import { JWT_AUDIENCE } from './config';
import { VENUE_TYPES, daysBetween, rememberVenue, toAmount } from './venues';
import { CATEGORIES, STATUSES, validNif } from './events';

// v9: events follow G2's event-service.yaml (DRAFT → place → PUBLISHED → COMPLETED or CANCELLED) and
// promoters register with G2's promoter service. Ticket types and prices live in G3 (ticketing
// openapi.json): the promoter sets them, attendees reserve. Venues and bookings follow G5's openapi.yaml;
// G2 books the place for the event's days. Reviews follow G1. v10: tickets, payments, invoices (with
// credit notes) and venue charges follow G3's APIs. Older saved demo data is discarded (see getDb).
const KEY = 'dcn-mock-db-v10';
const OLD_KEYS = ['dcn-mock-db-v1', 'dcn-mock-db-v2', 'dcn-mock-db-v3', 'dcn-mock-db-v4', 'dcn-mock-db-v5', 'dcn-mock-db-v6', 'dcn-mock-db-v7', 'dcn-mock-db-v8', 'dcn-mock-db-v9'];
const ISSUER = 'https://demo.gateway.local';
/** Same list, order and rules as users-service/src/lib.js. */
const ROLES = ['client', 'promoter', 'venue-manager', 'admin'];
const normalizeRoles = (roles: string[]) => ROLES.filter((r) => r === 'client' || roles.includes(r));
const DEMO_IP = '127.0.0.1';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Row = Record<string, unknown>;
interface MockUser {
  user_id: string;
  name: string;
  email: string;
  password_hash: string;
  roles: string[];
  disabled: boolean;
  created_at: string;
  updated_at: string;
}
interface AuditRow {
  id: number;
  at: string;
  action: string;
  actor_id: string | null;
  actor_email: string | null;
  target_id: string | null;
  target_email: string | null;
  ip: string | null;
  details: Row;
}
interface Db {
  users: MockUser[];
  events: Row[];
  promoters: Row[];
  ticketTypes: Row[];
  venues: Row[];
  bookings: Row[];
  reservations: Row[];
  tickets: Row[];
  invoices: Row[];
  payments: Row[];
  reviews: Row[];
  venueCharges: Row[];
  audit: AuditRow[];
}

export const DEMO_ACCOUNTS = [
  { label: 'Client', email: 'client@demo.dev', password: 'demo-client-1' },
  { label: 'Promoter', email: 'promoter@demo.dev', password: 'demo-promoter-1' },
  { label: 'Venue manager', email: 'venues@demo.dev', password: 'demo-venues-1' },
  { label: 'Admin', email: 'admin@demo.dev', password: 'demo-admin-1' },
];

async function sha256(s: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('dcn-demo:' + s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

const uuid = () => crypto.randomUUID();
/** The local calendar day (YYYY-MM-DD) of a date, as a date input shows it. */
const localDay = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
/** G1's aggregate of some reviews: average (one decimal, null when none), count and reviews per star. */
const aggregate = (reviews: Record<string, unknown>[]) => {
  const distribution: Record<string, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of reviews) distribution[String(r.rating)]++;
  const average = reviews.length ? Math.round((reviews.reduce((s, r) => s + Number(r.rating), 0) / reviews.length) * 10) / 10 : null;
  return { average, count: reviews.length, distribution, stampedAt: new Date().toISOString() };
};
const eventReviews = (db: { reviews: Record<string, unknown>[] }, eventId: unknown) => db.reviews.filter((r) => r.target === 'EVENT' && r.eventId === eventId);
const venueReviews = (db: { reviews: Record<string, unknown>[] }, venueId: unknown) => db.reviews.filter((r) => r.target === 'VENUE' && r.venueId === venueId);
const GENERAL = 'General admission';
/** Has the event ended? G2 marks a PUBLISHED event COMPLETED once its end time has passed. */
const concluded = (e: Row) =>
  e.status === 'COMPLETED' || (e.status === 'PUBLISHED' && new Date(String(e.endDateTime)).getTime() < Date.now());
const started = (e: Row) => new Date(String(e.startDateTime)).getTime() < Date.now();
/** An event as G2 returns it (the booking id and the cancellation reason stay inside G2). */
const EVENT_FIELDS = ['eventId', 'promoterId', 'title', 'description', 'category', 'minAge', 'maxTickets', 'status', 'placeId', 'placeName', 'city', 'startDateTime', 'endDateTime'];
const eventView = (e: Row) => Object.fromEntries(EVENT_FIELDS.map((k) => [k, e[k] ?? null]));
/** G2's page of events. */
const pageOf = (rows: Row[], page: number, limit: number) => ({ items: rows.slice((page - 1) * limit, page * limit).map(eventView), total: rows.length, page, limit });
/** G2's page and limit query parameters (defaults 1 and 20, limit at most 100). */
function paging(q: URLSearchParams, errors: Row[]) {
  const page = q.get('page') === null ? 1 : Number(q.get('page'));
  const limit = q.get('limit') === null ? 20 : Number(q.get('limit'));
  if (!Number.isInteger(page) || page < 1) errors.push({ path: 'page', message: 'must be a whole number, 1 or more' });
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) errors.push({ path: 'limit', message: 'must be a whole number from 1 to 100' });
  return { page, limit };
}
/** G2 ends events on a schedule: a PUBLISHED event whose end has passed becomes COMPLETED. */
function completeEnded(db: Db) {
  let changed = false;
  for (const e of db.events) {
    if (e.status === 'PUBLISHED' && concluded(e)) {
      e.status = 'COMPLETED';
      // G3 hears EventCompleted: the event's valid tickets become EXPIRED.
      for (const t of db.tickets) if (t.eventId === e.eventId && t.status === 'VALID') t.status = 'EXPIRED';
      changed = true;
    }
  }
  return changed;
}
/** Ticket types as G3 keeps them: price in euros; taken = sold − returned + held. */
const typesOf = (db: { ticketTypes: Row[] }, eventId: unknown) => db.ticketTypes.filter((t) => t.eventId === eventId);
const takenOf = (t: Row) => Number(t.sold) - Number(t.returned) + Number(t.held);
const availableOf = (t: Row) => Math.max(0, Number(t.quantity) - takenOf(t));

// ---------------- Tickets and billing (G3) ----------------
const HOLD_MS = 10 * 60e3;
const RETURN_WINDOW_MS = 48 * 3600e3;
const pick = (r: Row, fields: string[]) => Object.fromEntries(fields.map((k) => [k, r[k] ?? null]));
const RESERVATION_FIELDS = ['reservationId', 'eventId', 'status', 'expiresAt', 'items', 'total', 'currency', 'ticketIds'];
const PAYMENT_FIELDS = ['paymentId', 'purpose', 'reservationId', 'chargeId', 'status', 'amount', 'amountRefunded', 'currency', 'invoiceId', 'createdAt'];
const INVOICE_FIELDS = ['invoiceId', 'number', 'type', 'purpose', 'relatesTo', 'paymentId', 'refundId', 'billingDetails', 'total', 'currency', 'issuedAt'];
const CHARGE_FIELDS = ['chargeId', 'bookingId', 'eventId', 'lastDay', 'amount', 'credit', 'amountDue', 'status', 'replacesChargeId', 'createdAt'];
/** A ticket as G3 returns it: with its event, venue and ticket type. */
function ticketView(db: Db, t: Row) {
  const e = db.events.find((x) => x.eventId === t.eventId) ?? {};
  const v = db.venues.find((x) => x.id === e.placeId);
  const a = v?.address as Row | undefined;
  const tt = db.ticketTypes.find((x) => x.ticketTypeId === t.ticketTypeId);
  return {
    ticketId: t.ticketId, reservationId: t.reservationId, status: t.status,
    event: { eventId: t.eventId, title: e.title ?? '', startDateTime: e.startDateTime ?? null, endDateTime: e.endDateTime ?? null },
    venue: { placeId: e.placeId ?? null, name: v?.name ?? e.placeName ?? null, address: a ? `${a.street}, ${a.postalCode} ${a.city}` : null, city: a?.city ?? e.city ?? null },
    ticketType: { ticketTypeId: t.ticketTypeId, name: tt?.name ?? '' },
    price: t.price, currency: 'EUR',
  };
}
/** Gives a reservation's held tickets back to their ticket types. */
function releaseHold(db: Db, r: Row) {
  for (const i of r.items as Row[]) {
    const t = db.ticketTypes.find((x) => x.ticketTypeId === i.ticketTypeId);
    if (t) t.held = Math.max(0, Number(t.held) - Number(i.quantity));
  }
}
/** G3's jobs: holds end after 10 minutes, and unpaid venue charges expire after the booking's last day. */
function expireHolds(db: Db) {
  let changed = false;
  for (const r of db.reservations) {
    if (r.status !== 'HELD' || new Date(String(r.expiresAt)).getTime() > Date.now()) continue;
    releaseHold(db, r);
    r.status = 'EXPIRED';
    changed = true;
  }
  for (const c of db.venueCharges) {
    if (c.status === 'PENDING' && String(c.lastDay) < todayDay()) {
      c.status = 'EXPIRED';
      changed = true;
    }
  }
  return changed;
}
/** G3 Billing numbers invoices (FT) and credit notes (NC) by year. */
function issueInvoice(db: Db, f: { userId: unknown; type: 'INVOICE' | 'CREDIT_NOTE'; purpose: 'TICKETS' | 'VENUE_RENTAL'; relatesTo?: unknown; paymentId: unknown; refundId?: unknown; billingDetails: unknown; total: string }, at = new Date().toISOString()) {
  const n = db.invoices.filter((i) => i.type === f.type).length + 1;
  const inv: Row = {
    invoiceId: uuid(), number: `${f.type === 'INVOICE' ? 'FT' : 'NC'} ${new Date(at).getFullYear()}/${String(n).padStart(4, '0')}`,
    type: f.type, purpose: f.purpose, relatesTo: f.relatesTo ?? null, paymentId: f.paymentId, refundId: f.refundId ?? null,
    billingDetails: f.billingDetails, total: f.total, currency: 'EUR', issuedAt: at, userId: f.userId,
  };
  db.invoices.push(inv);
  return inv;
}
/** Refunds one ticket: the payment's refunded amount grows and a credit note is issued against its invoice. */
function refundTicket(db: Db, t: Row) {
  const pay = db.payments.find((p) => p.reservationId === t.reservationId && p.purpose === 'TICKETS');
  if (!pay) return;
  pay.amountRefunded = toAmount(Number(pay.amountRefunded) + Number(t.price));
  const inv = db.invoices.find((i) => i.invoiceId === pay.invoiceId);
  issueInvoice(db, {
    userId: t.userId, type: 'CREDIT_NOTE', purpose: 'TICKETS', relatesTo: pay.invoiceId, paymentId: pay.paymentId,
    refundId: uuid(), billingDetails: inv?.billingDetails ?? null, total: String(t.price),
  });
}
/** G3 hears EventCancelled: the event's valid tickets are cancelled and refunded, and open holds end. */
function cancelEventTickets(db: Db, eventId: unknown) {
  for (const t of db.tickets) {
    if (t.eventId === eventId && t.status === 'VALID') {
      t.status = 'CANCELLED';
      refundTicket(db, t);
    }
  }
  for (const r of db.reservations) {
    if (r.eventId === eventId && r.status === 'HELD') {
      releaseHold(db, r);
      r.status = 'CANCELLED';
    }
  }
}
/**
 * G3 Billing hears of a booking (from G5) and charges the promoter for it. A rebooking replaces the
 * event's earlier charge; what was already paid for that one counts as credit.
 */
function chargeBooking(db: Db, e: Row, booking: Row) {
  const prev = db.venueCharges.find((c) => c.eventId === e.eventId && (c.status === 'PENDING' || c.status === 'PAID'));
  const credit = prev?.status === 'PAID' ? Number(prev.amount) : 0;
  if (prev) prev.status = 'REPLACED';
  const amount = Number(booking.amount);
  const due = Math.max(0, amount - credit);
  db.venueCharges.push({
    chargeId: uuid(), promoterId: e.promoterId, bookingId: booking.id, eventId: e.eventId, lastDay: booking.lastDay,
    amount: toAmount(amount), credit: toAmount(Math.min(credit, amount)), amountDue: toAmount(due),
    status: due === 0 ? 'PAID' : 'PENDING', replacesChargeId: prev?.chargeId ?? null, createdAt: new Date().toISOString(),
  });
}
/** The booking was cancelled: an unpaid charge for the event is cancelled. */
function cancelCharges(db: Db, eventId: unknown) {
  for (const c of db.venueCharges) if (c.eventId === eventId && c.status === 'PENDING') c.status = 'CANCELLED';
}
/** A one-page PDF with some lines of text (G3 serves invoices as PDFs). */
function pdfOf(lines: string[]) {
  const ascii = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, (c) => '\\' + c);
  const content = `BT /F1 12 Tf 50 790 Td 18 TL ${lines.map((l) => `(${ascii(l)}) '`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}
const daysFromNow = (d: number, hour = 20) => {
  const t = new Date();
  t.setDate(t.getDate() + d);
  t.setHours(hour, 0, 0, 0);
  return t.toISOString();
};

async function seed(): Promise<Db> {
  const mk = async (name: string, email: string, password: string, roles: string[], joinedDaysAgo: number): Promise<MockUser> => ({
    user_id: uuid(), name, email, password_hash: await sha256(password), roles, disabled: false,
    created_at: daysFromNow(-joinedDaysAgo, 10), updated_at: daysFromNow(-joinedDaysAgo, 10),
  });
  const [client, promoter, venueMgr, admin, visitor] = await Promise.all([
    mk('Alex Client', DEMO_ACCOUNTS[0].email, DEMO_ACCOUNTS[0].password, ['client'], 40),
    mk('Paula Promoter', DEMO_ACCOUNTS[1].email, DEMO_ACCOUNTS[1].password, ['client', 'promoter'], 60),
    mk('Vera Venues', DEMO_ACCOUNTS[2].email, DEMO_ACCOUNTS[2].password, ['client', 'venue-manager'], 70),
    mk('Ada Admin', DEMO_ACCOUNTS[3].email, DEMO_ACCOUNTS[3].password, ['client', 'admin'], 90),
    mk('Vic Visitor', 'vic@demo.dev', 'demo-visitor-1', ['client'], 12),
  ]);
  // Places (G5), in G5's format. Every venue belongs to the venue manager who submitted it. Teatro Rivoli
  // is Unlisted: out of search and taking no new bookings, while its existing bookings stand.
  const layout = (n: string) => `https://example.org/layouts/${n.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.png`;
  const place = (
    name: string, street: string, postalCode: string, city: string, coords: [number, number], type: string,
    capacity: number, area: number, price: number, rooms: [string, number, number][] = [], equipment: [string, number][] = [], listed = true,
  ): Row => ({
    id: uuid(), venueManagerId: venueMgr.user_id, listed, name,
    address: { street, postalCode, city }, coordinates: { latitude: coords[0], longitude: coords[1] },
    capacity, area, pricePerDay: toAmount(price), type, images: [],
    equipment: equipment.map(([item, quantity]) => ({ item, quantity })),
    rooms: rooms.map(([n, c, a]) => ({ name: n, capacity: c, area: a, layoutImage: layout(n) })),
  });
  const venues: Row[] = [
    place('Coliseu do Porto', 'Rua de Passos Manuel 137', '4000-385', 'Porto', [41.1466, -8.6058], 'auditorium', 3000, 2600, 4200, [], [['stage lights', 40], ['sound system', 1]]),
    place('Casa da Música', 'Avenida da Boavista 604-610', '4149-071', 'Porto', [41.1589, -8.6306], 'auditorium', 1238, 22000, 3100,
      [['Sala Suggia', 1238, 1200], ['Sala 2', 300, 350], ['Sala Cibermúsica', 100, 200]], [['grand piano', 2], ['sound system', 3]]),
    place('MEO Arena', 'Rossio dos Olivais', '1990-231', 'Lisboa', [38.7685, -9.094], 'pavilion', 20000, 22000, 18000, [], [['LED screen', 4]]),
    place('Teatro Rivoli', 'Praça D. João I', '4000-295', 'Porto', [41.1475, -8.6096], 'auditorium', 880, 1800, 1500,
      [['Grande Auditório', 880, 900], ['Pequeno Auditório', 160, 220]], [], false),
    place('Alfândega do Porto', 'Rua Nova da Alfândega', '4050-430', 'Porto', [41.1424, -8.6211], 'conference centre', 2500, 36000, 5200,
      [['Sala do Arquivo', 900, 1100], ['Sala Porto', 400, 500], ['Sala Douro', 200, 260]], [['projector', 6], ['microphone', 20]]),
    place('Jardins do Palácio de Cristal', 'Rua de Dom Manuel II', '4050-346', 'Porto', [41.148, -8.6256], 'open-air', 8000, 80000, 2600),
    place('Centro de Congressos de Lisboa', 'Praça das Indústrias 1', '1300-307', 'Lisboa', [38.6985, -9.196], 'conference centre', 6000, 30000, 7400,
      [['Auditório I', 1600, 1500], ['Auditório II', 600, 650]], [['projector', 12], ['interpretation booth', 4]]),
  ];
  // G2's events, in G2's format. G2 booked each event's place with G5 for the event's days (bookings of
  // past events have ended); the booking id stays inside G2. Ticket types and prices live in G3: in a
  // theatre the promoter sells the stalls (60% of the seats) at 1.5 times the base price and the balcony
  // at the base price.
  const bookings: Row[] = [];
  const ticketTypes: Row[] = [];
  const ev = (title: string, category: string, v: number, days: number, price: number, cap: number, left: number, description: string, tiers = false, minAge: number | null = null): Row => {
    const venue = venues[v];
    const startDateTime = daysFromNow(days);
    const endDateTime = daysFromNow(days, 23);
    const e: Row = {
      eventId: uuid(), promoterId: promoter.user_id, title, description, category, minAge, maxTickets: cap,
      status: days < 0 ? 'COMPLETED' : 'PUBLISHED', placeId: venue.id, placeName: venue.name, city: (venue.address as Row).city,
      startDateTime, endDateTime,
    };
    const day = localDay(startDateTime);
    const b: Row = { id: uuid(), eventId: e.eventId, promoterId: promoter.user_id, venueId: venue.id, firstDay: day, lastDay: day, amount: venue.pricePerDay };
    bookings.push(b);
    e.bookingId = b.id;
    const levels: [string, number, number][] = tiers
      ? [['Plateia', Math.round(price * 1.5), Math.round(cap * 0.6)], ['Balcão', price, cap - Math.round(cap * 0.6)]]
      : [[GENERAL, price, cap]];
    for (const [name, p, quantity] of levels) {
      const sold = Math.min(quantity, Math.round(((cap - left) * quantity) / cap));
      ticketTypes.push({ ticketTypeId: uuid(), eventId: e.eventId, name, price: p, quantity, sold, returned: 0, held: 0 });
    }
    return e;
  };
  const events = [
    ev('Northern Lights Orchestra', 'MUSIC', 1, 6, 28, 1238, 412, 'An evening of Nordic symphonic works, from Sibelius to Grieg, performed by a 70-piece orchestra.'),
    ev('Midnight Circuit', 'MUSIC', 2, 12, 45, 20000, 6400, 'Four DJs, one stage and a light show built for the arena. Doors open at 21:00.', false, 18),
    ev('Fado ao Vivo', 'MUSIC', 3, 3, 22, 880, 0, 'Traditional fado with guitarra portuguesa, in an intimate theatre setting.', true),
    ev('Indie Weekender — Day 1', 'MUSIC', 0, 20, 35, 3000, 1730, 'Six bands across one long night. The first of two festival days.', true),
    ev('Comedy Night: Unscripted', 'THEATER', 3, 9, 18, 880, 96, 'Improvised stand-up built from audience suggestions.', true, 16),
    ev('Jazz at the Hall', 'MUSIC', 1, 27, 30, 1238, 640, 'A trio and a big band share the bill for an evening of standards and new work.'),
    ev('Rock the Coliseu', 'MUSIC', 0, 41, 40, 3000, 2210, 'Three decades of Portuguese rock, played by the people who wrote it.', true),
    ev('Tech Summit Keynotes', 'CONFERENCE', 2, 55, 120, 20000, 15200, 'A day of keynotes on distributed systems, cloud and AI.'),
    // Ended events, so there is something to review.
    ev('Fado de Outono', 'MUSIC', 0, -30, 20, 3000, 0, 'An autumn night of fado, with three generations of fadistas.', true),
    ev('Winter Strings', 'MUSIC', 1, -12, 25, 1238, 0, 'A string quartet plays Haydn and Shostakovich.'),
    ev('Porto Tech Day', 'CONFERENCE', 4, -45, 60, 2500, 0, 'Talks and workshops across six rooms.'),
  ];
  // G1 reviews, as G1 stores them: each rates an ended event (target EVENT) or the venue it took place in
  // (target VENUE; G1 learns the venue from the "event completed" message).
  const review = (e: Row, author: MockUser, target: 'EVENT' | 'VENUE', rating: number, content: string | null, daysAgo: number): Row => ({
    reviewId: uuid(), eventId: e.eventId, target, venueId: target === 'VENUE' ? e.placeId : null,
    userId: author.user_id, rating, content, createdAt: daysFromNow(-daysAgo, 12), updatedAt: null,
  });
  const [fado, strings, techDay] = events.slice(-3);
  // A draft of the demo promoter, still without a place: to try choosing one and publishing.
  events.push({
    eventId: uuid(), promoterId: promoter.user_id, title: 'Summer Sessions', category: 'MUSIC', minAge: null, maxTickets: 2000,
    description: 'Open-air afternoon concerts by the river, with local bands and food trucks.',
    status: 'DRAFT', placeId: null, placeName: null, city: null, startDateTime: daysFromNow(70, 17), endDateTime: daysFromNow(70, 23),
  });
  // The demo promoter's profile in G2's promoter service (a valid NIF).
  const promoters: Row[] = [{ promoterId: promoter.user_id, taxId: '501964843', contactEmail: promoter.email }];
  const reviews: Row[] = [
    review(fado, client, 'EVENT', 5, 'Goosebumps from start to finish.', 29),
    review(fado, client, 'VENUE', 4, null, 29),
    review(fado, visitor, 'EVENT', 4, 'Great voices.', 28),
    review(fado, visitor, 'VENUE', 3, 'The upper balcony gets warm.', 28),
    review(strings, visitor, 'EVENT', 4, 'Slightly long intermission, lovely programme.', 11),
    review(strings, visitor, 'VENUE', 5, 'Beautiful acoustics.', 11),
    review(techDay, client, 'EVENT', 4, 'Well organised.', 44),
    review(techDay, client, 'VENUE', 4, 'The smaller rooms filled up fast.', 44),
    review(techDay, visitor, 'EVENT', 3, 'Good talks, but too few seats in the workshops.', 44),
  ].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  // The client's tickets, in G3's format: two paid ones for an upcoming theatre show (to try returning one)
  // and one for an ended concert they have not reviewed yet (to try reviewing). Each purchase is a
  // confirmed reservation, its payment and its invoice.
  const reservations: Row[] = [];
  const tickets: Row[] = [];
  const invoices: Row[] = [];
  const payments: Row[] = [];
  let invoiceNo = 0;
  const invoice = (userId: string, purpose: string, paymentId: string, billingDetails: Row, total: string, at: string): Row => {
    const inv: Row = {
      invoiceId: uuid(), number: `FT ${new Date(at).getFullYear()}/${String(++invoiceNo).padStart(4, '0')}`, type: 'INVOICE', purpose,
      relatesTo: null, paymentId, refundId: null, billingDetails, total, currency: 'EUR', issuedAt: at, userId,
    };
    invoices.push(inv);
    return inv;
  };
  const clientBilling = { name: client.name, address: 'Rua de Santa Catarina 100, 4000-450 Porto' };
  const buy = (e: Row, name: string, qty: number, daysAgo: number) => {
    const tt = ticketTypes.find((t) => t.eventId === e.eventId && t.name === name)!;
    tt.sold = Number(tt.sold) + qty;
    const at = daysFromNow(-daysAgo, 10);
    const price = toAmount(Number(tt.price));
    const total = toAmount(qty * Number(tt.price));
    const reservationId = uuid();
    const ticketIds = Array.from({ length: qty }, () => uuid());
    reservations.push({
      reservationId, userId: client.user_id, eventId: e.eventId, status: 'CONFIRMED', expiresAt: new Date(new Date(at).getTime() + HOLD_MS).toISOString(),
      items: [{ ticketTypeId: tt.ticketTypeId, quantity: qty, unitPrice: price }], total, currency: 'EUR', ticketIds, createdAt: at,
    });
    for (const ticketId of ticketIds) {
      tickets.push({ ticketId, reservationId, userId: client.user_id, eventId: e.eventId, ticketTypeId: tt.ticketTypeId, status: e.status === 'COMPLETED' ? 'EXPIRED' : 'VALID', price });
    }
    const paymentId = uuid();
    const inv = invoice(client.user_id, 'TICKETS', paymentId, clientBilling, total, at);
    payments.push({
      paymentId, userId: client.user_id, purpose: 'TICKETS', reservationId, chargeId: null, status: 'CAPTURED',
      amount: total, amountRefunded: '0.00', currency: 'EUR', invoiceId: inv.invoiceId, createdAt: at,
    });
  };
  buy(strings, GENERAL, 1, 20);
  buy(events[6], 'Balcão', 2, 5);
  // G3 Billing: what the promoter owes for the places G2 booked (the amount of G5's booking). One is
  // unpaid, one paid.
  const promoterBilling = { name: promoter.name, taxNumber: '501964843', address: 'Avenida dos Aliados 1, 4000-064 Porto' };
  const charge = (e: Row, paidDaysAgo: number | null): Row => {
    const b = bookings.find((x) => x.id === e.bookingId)!;
    const amount = toAmount(Number(b.amount));
    const c: Row = {
      chargeId: uuid(), promoterId: e.promoterId, bookingId: b.id, eventId: e.eventId, lastDay: b.lastDay, amount, credit: '0.00',
      amountDue: amount, status: paidDaysAgo === null ? 'PENDING' : 'PAID', replacesChargeId: null, createdAt: daysFromNow(-30, 9),
    };
    if (paidDaysAgo !== null) {
      const at = daysFromNow(-paidDaysAgo, 9);
      const paymentId = uuid();
      const inv = invoice(promoter.user_id, 'VENUE_RENTAL', paymentId, promoterBilling, amount, at);
      payments.push({
        paymentId, userId: promoter.user_id, purpose: 'VENUE_RENTAL', reservationId: null, chargeId: c.chargeId, status: 'CAPTURED',
        amount, amountRefunded: '0.00', currency: 'EUR', invoiceId: inv.invoiceId, createdAt: at,
      });
    }
    return c;
  };
  const venueCharges: Row[] = [charge(events[3], null), charge(events[0], 3)];
  const entry = (id: number, days: number, action: string, actor: MockUser | null, target: MockUser, details: Row = {}): AuditRow => ({
    id, at: daysFromNow(-days, 11), action, actor_id: actor?.user_id ?? null, actor_email: actor?.email ?? null,
    target_id: target.user_id, target_email: target.email, ip: DEMO_IP, details,
  });
  const audit: AuditRow[] = [
    entry(1, 60, 'auth.register', promoter, promoter),
    entry(2, 59, 'admin.roles_changed', admin, promoter, { before: ['client'], after: ['client', 'promoter'] }),
    entry(3, 40, 'auth.register', client, client),
    entry(4, 12, 'auth.register', visitor, visitor),
    { ...entry(5, 2, 'auth.login_failed', null, client, { reason: 'bad_password' }) },
    entry(6, 2, 'auth.login', client, client),
  ];
  return {
    users: [client, promoter, venueMgr, admin, visitor], events, promoters, ticketTypes, venues, bookings, reviews, venueCharges,
    reservations, tickets, invoices, payments, audit,
  };
}

let dbPromise: Promise<Db> | null = null;
function getDb(): Promise<Db> {
  dbPromise ??= (async () => {
    for (const k of OLD_KEYS) localStorage.removeItem(k);
    const saved = localStorage.getItem(KEY);
    if (saved) {
      try {
        return JSON.parse(saved) as Db;
      } catch {
        /* reseed */
      }
    }
    const db = await seed();
    localStorage.setItem(KEY, JSON.stringify(db));
    // "My venues" finds Unlisted venues by the ids this browser saw submitted (G5's search skips them), so
    // the demo acts as if the demo venue manager had submitted the sample venues here.
    for (const v of db.venues) rememberVenue(String(v.venueManagerId), String(v.id));
    return db;
  })();
  return dbPromise;
}
const save = (db: Db) => localStorage.setItem(KEY, JSON.stringify(db));

export function resetMockDb() {
  localStorage.removeItem(KEY);
  dbPromise = null;
}

function addAudit(db: Db, action: string, actor: MockUser | null, target: { user_id?: string; email: string } | null, details: Row = {}) {
  const id = (db.audit.at(-1)?.id ?? 0) + 1;
  db.audit.push({
    id, at: new Date().toISOString(), action, actor_id: actor?.user_id ?? null, actor_email: actor?.email ?? null,
    target_id: target?.user_id ?? null, target_email: target?.email ?? null, ip: DEMO_IP, details,
  });
}

// ---------------- HTTP helpers ----------------
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-demo-backend': 'true', ...headers },
  });
const problem = (status: number, title: string, detail: string) =>
  new Response(JSON.stringify({ type: 'about:blank', title, status, detail }), {
    status,
    headers: { 'content-type': 'application/problem+json', 'x-demo-backend': 'true' },
  });
/** A problem with its own type, as G5 sends them ("/problems/days-taken"). */
const typedProblem = (status: number, type: string, title: string, detail?: string) =>
  new Response(JSON.stringify({ type: `/problems/${type}`, title, status, ...(detail && { detail }) }), {
    status,
    headers: { 'content-type': 'application/problem+json', 'x-demo-backend': 'true' },
  });
const gatewayUnauthorized = () => json(401, { message: 'Unauthorized' });
/** G1's problem bodies carry a code (VALIDATION_ERROR, NOT_ATTENDEE, ...). */
const g1Problem = (status: number, code: string, title: string, detail?: string) =>
  new Response(JSON.stringify({ title, status, code, ...(detail && { detail }) }), {
    status,
    headers: { 'content-type': 'application/problem+json', 'x-demo-backend': 'true' },
  });
const gatewayNotFound = () => json(404, { message: 'Not Found' });
/** G2's problems: a type, a title, the status, maybe a detail and the invalid fields. */
const g2Problem = (status: number, type: string, title: string, detail?: string, errors?: Row[]) =>
  new Response(JSON.stringify({ type: `/problems/${type}`, title, status, ...(detail && { detail }), ...(errors && { errors }) }), {
    status,
    headers: { 'content-type': 'application/problem+json', 'x-demo-backend': 'true' },
  });
const g2Invalid = (errors: Row[]) =>
  g2Problem(422, 'validation-error', 'Invalid request', errors.map((e) => `${e.path} ${e.message}`).join('; '), errors);
const g2NotFound = () => g2Problem(404, 'event-not-found', 'Event not found');
const noContent = () => new Response(null, { status: 204, headers: { 'x-demo-backend': 'true' } });
const publicUser = (u: MockUser) => ({ user_id: u.user_id, name: u.name, email: u.email, roles: u.roles });
const adminUser = (u: MockUser) => ({ ...publicUser(u), disabled: u.disabled, created_at: u.created_at, updated_at: u.updated_at });
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------- Places (G5) rules, from G5's openapi.yaml ----------------
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT = /^(0|[1-9][0-9]*)\.[0-9]{2}$/;
const todayDay = () => localDay(new Date().toISOString());
/** A venue as G5 returns it: with roomCount, and its rating once there is one (G5 reads it from G1). */
const venueView = (db: Db, v: Row): Row => {
  const { average: rating } = aggregate(venueReviews(db, v.id));
  return { ...v, roomCount: (v.rooms as unknown[]).length, ...(rating !== null && { rating }) };
};
/** The days of the venue's bookings that fall from first to last, leaving one booking out if asked. */
function takenDays(db: Db, venueId: unknown, first: string, last: string, except?: unknown) {
  const out = new Set<string>();
  for (const b of db.bookings) {
    if (b.venueId !== venueId || b.id === except) continue;
    for (const d of daysBetween(String(b.firstDay), String(b.lastDay))) if (d >= first && d <= last) out.add(d);
  }
  return [...out].sort();
}
/**
 * G5's requestBooking, as G2 calls it: books a Listed venue for an event's days. With replacesBookingId it
 * is a Rebooking: the old booking is cancelled and the new one made together, and the old one's days don't
 * count. Answers the new booking, or G5's problem.
 */
function requestBooking(db: Db, r: { eventId: unknown; promoterId: unknown; venueId: unknown; firstDay: string; lastDay: string }, replacesBookingId?: unknown): Row | Response {
  const v = db.venues.find((x) => x.id === r.venueId);
  if (!v) return typedProblem(422, 'unknown-venue', 'No such Venue');
  if (!ISO_DAY.test(r.firstDay) || !ISO_DAY.test(r.lastDay) || r.lastDay < r.firstDay || r.firstDay < todayDay()) {
    return problem(400, 'Bad Request', 'firstDay must be today or later, and lastDay not before it');
  }
  const old = replacesBookingId === undefined ? undefined : db.bookings.find((b) => b.id === replacesBookingId && b.eventId === r.eventId);
  if (replacesBookingId !== undefined && !old) return typedProblem(422, 'unknown-booking', 'No such Booking for this Event');
  if (old && String(old.lastDay) < todayDay()) return typedProblem(409, 'booking-ended', 'The Booking has ended');
  if (!old && db.bookings.some((b) => b.eventId === r.eventId)) return typedProblem(409, 'event-already-booked', 'The Event already has a Booking');
  if (!v.listed) return typedProblem(409, 'venue-unlisted', 'The Venue is Unlisted');
  const taken = takenDays(db, v.id, r.firstDay, r.lastDay, old?.id);
  if (taken.length) return typedProblem(409, 'days-taken', 'The days are taken', `A Booking of the Venue covers ${taken[0]}.`);
  if (old) db.bookings = db.bookings.filter((b) => b !== old);
  const b: Row = { id: uuid(), ...r, amount: toAmount(daysBetween(r.firstDay, r.lastDay).length * Number(v.pricePerDay)) };
  db.bookings.push(b);
  return b;
}
/** Checks a VenueSubmission (every detail required) or VenueChanges (at least one); null when valid. */
function checkVenueDetails(b: unknown, submission: boolean): string | null {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'the body must be a JSON object';
  const o = b as Row;
  const keys = ['name', 'address', 'coordinates', 'capacity', 'area', 'pricePerDay', 'type', 'images', 'equipment', 'rooms'];
  const extra = Object.keys(o).find((k) => !keys.includes(k));
  if (extra) return `unknown property: ${extra}`;
  if (submission) {
    const missing = keys.find((k) => o[k] === undefined);
    if (missing) return `${missing} is required`;
  } else if (!Object.keys(o).length) return 'give at least one detail to change';
  const isUrl = (x: unknown) => typeof x === 'string' && /^https?:\/\/\S+$/.test(x);
  const posInt = (x: unknown) => Number.isInteger(x) && Number(x) >= 1;
  const posNum = (x: unknown) => typeof x === 'number' && x > 0;
  const a = o.address as Row | undefined;
  const c = o.coordinates as Row | undefined;
  if (o.name !== undefined && !isStr(o.name, 200)) return 'name must be text';
  if (a !== undefined && (!a || typeof a !== 'object' || !isStr(a.street, 200) || !isStr(a.postalCode, 20) || !isStr(a.city, 100))) return 'address needs street, postalCode and city';
  if (c !== undefined && (!c || typeof c !== 'object' || typeof c.latitude !== 'number' || Math.abs(c.latitude) > 90 || typeof c.longitude !== 'number' || Math.abs(c.longitude) > 180)) {
    return 'coordinates need latitude (-90 to 90) and longitude (-180 to 180)';
  }
  if (o.capacity !== undefined && !posInt(o.capacity)) return 'capacity must be a whole number of at least 1';
  if (o.area !== undefined && !posNum(o.area)) return 'area must be a number above 0';
  if (o.pricePerDay !== undefined && !(typeof o.pricePerDay === 'string' && AMOUNT.test(o.pricePerDay))) return 'pricePerDay must be an amount such as "800.00"';
  if (o.type !== undefined && !VENUE_TYPES.includes(o.type as never)) return `type must be one of: ${VENUE_TYPES.join(', ')}`;
  if (o.images !== undefined && !(Array.isArray(o.images) && o.images.every(isUrl))) return 'images must be a list of addresses (https://…)';
  if (o.equipment !== undefined && !(Array.isArray(o.equipment) && (o.equipment as Row[]).every((x) => x && isStr(x.item, 100) && posInt(x.quantity)))) {
    return 'equipment must be a list of { item, quantity }';
  }
  if (o.rooms !== undefined && !(Array.isArray(o.rooms) && (o.rooms as Row[]).every((x) => x && isStr(x.name, 100) && posInt(x.capacity) && posNum(x.area) && isUrl(x.layoutImage)))) {
    return 'rooms must be a list of { name, capacity, area, layoutImage }';
  }
  return null;
}

function signToken(u: MockUser) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'none', typ: 'JWT', kid: 'demo' };
  const claims = { roles: u.roles.join(','), sub: u.user_id, iss: ISSUER, aud: JWT_AUDIENCE, iat: now, exp: now + 3600 };
  return `${b64urlEncode(JSON.stringify(header))}.${b64urlEncode(JSON.stringify(claims))}.demo-signature`;
}

/** Same checks the gateway's JWT authorizer makes (minus the signature, which the demo cannot verify). */
function authenticate(req: Request) {
  const h = req.headers.get('authorization') ?? '';
  const m = /^Bearer (.+)$/.exec(h);
  if (!m) return null;
  const d = decodeJwt(m[1]);
  if (!d) return null;
  const { claims } = d;
  if (claims.iss !== ISSUER || claims.aud !== JWT_AUDIENCE) return null;
  if (!claims.exp || claims.exp * 1000 < Date.now()) return null;
  return { id: claims.sub, roles: rolesFromClaims(claims) };
}

// ---------------- Router ----------------
export async function mockFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request('http://mock' + url, init);
  await sleep(180 + Math.random() * 320);
  if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const u = new URL(req.url);
  const path = u.pathname.replace(/\/+$/, '') || '/';
  const method = req.method.toUpperCase();
  const seg = path.split('/').filter(Boolean);
  let body: Row = {};
  if (method !== 'GET' && method !== 'DELETE') {
    const text = await req.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        return problem(400, 'Bad Request', 'invalid JSON body');
      }
    }
  }
  const db = await getDb();

  // ---- Users service (G4): mirrors users-service/src/app.js ----
  if (path === '/.well-known/openid-configuration' && method === 'GET') {
    return json(200, {
      issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json`, response_types_supported: ['id_token'],
      subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
    });
  }
  if (path === '/.well-known/jwks.json' && method === 'GET') {
    return json(200, { keys: [{ kty: 'RSA', kid: 'demo', alg: 'RS256', use: 'sig', n: 'demo-key-not-for-verification', e: 'AQAB' }] });
  }
  if (path === '/users/register' && method === 'POST') {
    const { name, email, password } = body as { name?: unknown; email?: unknown; password?: unknown };
    if (!isStr(name, 200)) return problem(400, 'Bad Request', 'name is required');
    if (!isStr(email, 254) || !EMAIL_RE.test(email)) return problem(400, 'Bad Request', 'valid email is required');
    if (typeof password !== 'string' || password.length < 8 || new TextEncoder().encode(password).length > 72) {
      return problem(400, 'Bad Request', 'password must be 8-72 bytes');
    }
    if (db.users.some((x) => x.email.toLowerCase() === email.trim().toLowerCase())) {
      return problem(409, 'Conflict', 'email already registered');
    }
    const now = new Date().toISOString();
    const user: MockUser = {
      user_id: uuid(), name: name.trim(), email: email.trim(), password_hash: await sha256(password), roles: ['client'], disabled: false,
      created_at: now, updated_at: now,
    };
    db.users.push(user);
    addAudit(db, 'auth.register', user, user);
    save(db);
    return json(201, publicUser(user), { location: `/users/${user.user_id}` });
  }
  if (path === '/users/login' && method === 'POST') {
    const { email, password } = body as { email?: unknown; password?: unknown };
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      return problem(400, 'Bad Request', 'email and password are required');
    }
    const user = db.users.find((x) => x.email.toLowerCase() === email.trim().toLowerCase());
    const ok = user && user.password_hash === (await sha256(password));
    if (!user || !ok || user.disabled) {
      const reason = !user ? 'unknown_email' : !ok ? 'bad_password' : 'account_disabled';
      addAudit(db, 'auth.login_failed', null, user ?? { email: email.trim() }, { reason });
      save(db);
      return problem(401, 'Unauthorized', 'invalid credentials');
    }
    addAudit(db, 'auth.login', user, user);
    save(db);
    return json(200, { access_token: signToken(user), token_type: 'Bearer', expires_in: 3600 });
  }
  if (path === '/users' && method === 'GET') {
    // Real service requires X-Service-Key, which a browser never holds.
    return problem(401, 'Unauthorized', 'service key required');
  }

  // ---- Events (G2): the public reads ----
  // GET /events searches PUBLISHED events; GET /events/{id} is public too, except a DRAFT, which only its
  // promoter sees (the gateway passes the token along when there is one).
  const completed = completeEnded(db);
  const expired = expireHolds(db);
  if (completed || expired) save(db);
  if (path === '/events' && method === 'GET') {
    const q = u.searchParams;
    const errors: Row[] = [];
    const { page, limit } = paging(q, errors);
    const category = q.get('category');
    if (category && !(CATEGORIES as readonly string[]).includes(category)) errors.push({ path: 'category', message: `must be one of ${CATEGORIES.join(', ')}` });
    const from = q.get('from');
    const to = q.get('to');
    if (from && isNaN(Date.parse(from))) errors.push({ path: 'from', message: 'must be an ISO date-time' });
    if (to && isNaN(Date.parse(to))) errors.push({ path: 'to', message: 'must be an ISO date-time' });
    if (errors.length) return g2Invalid(errors);
    const city = q.get('city')?.trim().toLowerCase();
    const after = from ? new Date(from).toISOString() : null;
    const before = to ? new Date(to).toISOString() : null;
    const rows = db.events
      .filter((e) => e.status === 'PUBLISHED' && (!category || e.category === category) && (!city || String(e.city ?? '').toLowerCase() === city))
      .filter((e) => (!after || String(e.startDateTime) >= after) && (!before || String(e.startDateTime) <= before))
      .sort((a, b) => String(a.startDateTime).localeCompare(String(b.startDateTime)));
    return json(200, pageOf(rows, page, limit));
  }
  if (seg[0] === 'events' && seg.length === 2 && method === 'GET') {
    const e = db.events.find((x) => x.eventId === seg[1]);
    if (!e || (e.status === 'DRAFT' && e.promoterId !== authenticate(req)?.id)) return g2NotFound();
    return json(200, eventView(e));
  }
  if (path === '/bookings' || path.startsWith('/bookings/') || path === '/internal' || path.startsWith('/internal/')) {
    return gatewayNotFound();
  }

  // ---- Reviews and ratings (G1), as in G1's openapi.json ----
  if (seg[0] === 'reviews' || seg[0] === 'ratings') return g1Reviews(db, req, method, seg, u.searchParams, body);

  // ---- Everything below sits behind the JWT authorizer ----
  const known = ['users', 'admin', 'events', 'promoters', 'me', 'venues', 'reservations', 'tickets', 'ticketing', 'payments', 'invoices', 'venue-charges'];
  if (!known.includes(seg[0] ?? '')) return gatewayNotFound();
  // Like the gateway: /admin/{proxy+} exists only for GET and PATCH.
  if (seg[0] === 'admin' && (seg.length < 2 || !['GET', 'PATCH'].includes(method))) return gatewayNotFound();
  const caller = authenticate(req);
  if (!caller) return gatewayUnauthorized();
  const has = (r: string) => caller.roles.includes(r);
  const isActiveAdmin = (u: MockUser) => u.roles.includes('admin') && !u.disabled;
  const activeAdmins = () => db.users.filter(isActiveAdmin);
  /** Like requireAdmin in the real service: the token must say admin AND the account must still be one. */
  const currentAdmin = () => {
    if (!has('admin')) return null;
    const me = db.users.find((x) => x.user_id === caller.id);
    return me && isActiveAdmin(me) ? me : null;
  };

  // ---- Admin (G4 Users): mirrors the /admin routes of users-service/src/app.js ----
  if (seg[0] === 'admin') {
    const admin = currentAdmin();
    if (!admin) return problem(403, 'Forbidden', 'admin role required');
    const p = u.searchParams;
    if (path === '/admin/users' && method === 'GET') {
      const q = (p.get('q') ?? '').trim().toLowerCase();
      const role = p.get('role');
      const status = p.get('status');
      if (role !== null && !ROLES.includes(role)) return problem(400, 'Bad Request', `role must be one of: ${ROLES.join(', ')}`);
      if (status !== null && !['active', 'disabled'].includes(status)) return problem(400, 'Bad Request', 'status must be active or disabled');
      const limit = Math.min(100, Math.max(1, Number.parseInt(p.get('limit') ?? '', 10) || 25));
      const offset = Math.max(0, Number.parseInt(p.get('offset') ?? '', 10) || 0);
      const all = db.users
        .filter((x) => !q || x.name.toLowerCase().includes(q) || x.email.toLowerCase().includes(q))
        .filter((x) => !role || x.roles.includes(role))
        .filter((x) => status === null || x.disabled === (status === 'disabled'))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      return json(200, { items: all.slice(offset, offset + limit).map(adminUser), total: all.length, limit, offset });
    }
    if (seg[1] === 'users' && seg.length === 3) {
      const target = UUID_RE.test(seg[2]) ? db.users.find((x) => x.user_id === seg[2]) : undefined;
      if (method === 'GET') return target ? json(200, adminUser(target)) : problem(404, 'Not Found', 'user not found');
      const { disabled, reason } = body as { disabled?: unknown; reason?: unknown };
      if (typeof disabled !== 'boolean') return problem(400, 'Bad Request', 'disabled (true or false) is required');
      if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) {
        return problem(400, 'Bad Request', 'reason must be text of at most 500 characters');
      }
      if (disabled && seg[2] === admin.user_id) return problem(409, 'Conflict', 'you cannot suspend your own account');
      if (!target) return problem(404, 'Not Found', 'user not found');
      if (target.disabled === disabled) return json(200, adminUser(target));
      if (disabled && isActiveAdmin(target) && activeAdmins().length <= 1) return problem(409, 'Conflict', 'this is the last active admin');
      target.disabled = disabled;
      target.updated_at = new Date().toISOString();
      addAudit(db, disabled ? 'admin.account_disabled' : 'admin.account_enabled', admin, target,
        typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : {});
      save(db);
      return json(200, adminUser(target));
    }
    if (path === '/admin/audit' && method === 'GET') {
      const category = p.get('category');
      const action = p.get('action');
      const userId = p.get('user');
      const q = (p.get('q') ?? '').trim().toLowerCase();
      if (category !== null && !['admin', 'auth', 'account', 'system', 'log'].includes(category)) return problem(400, 'Bad Request', 'invalid category');
      if (userId !== null && !UUID_RE.test(userId)) return problem(400, 'Bad Request', 'user must be an account ID');
      const before = p.get('before') === null ? Infinity : Number(p.get('before'));
      const limit = Math.min(200, Math.max(1, Number.parseInt(p.get('limit') ?? '', 10) || 50));
      const rows = [...db.audit].reverse()
        .filter((e) => e.id < before)
        .filter((e) => !category || e.action.startsWith(category + '.'))
        .filter((e) => !action || e.action === action)
        .filter((e) => !userId || e.target_id === userId || e.actor_id === userId)
        .filter((e) => !q || [e.actor_email, e.target_email].some((x) => x?.toLowerCase().includes(q)));
      const items = rows.slice(0, limit);
      return json(200, { items, next_before: rows.length > limit ? items[items.length - 1].id : null });
    }
    if (path === '/admin/stats' && method === 'GET') {
      const dayAgo = Date.now() - 864e5;
      const recent = db.audit.filter((e) => Date.parse(e.at) > dayAgo);
      const disabledCount = db.users.filter((x) => x.disabled).length;
      return json(200, {
        users: {
          total: db.users.length, active: db.users.length - disabledCount, disabled: disabledCount,
          new_24h: db.users.filter((x) => Date.parse(x.created_at) > dayAgo).length,
          new_7d: db.users.filter((x) => Date.parse(x.created_at) > Date.now() - 7 * 864e5).length,
        },
        roles: {
          client: db.users.length, promoter: db.users.filter((x) => x.roles.includes('promoter')).length,
          'venue-manager': db.users.filter((x) => x.roles.includes('venue-manager')).length, admin: activeAdmins().length,
        },
        sign_ins_24h: {
          succeeded: recent.filter((e) => e.action === 'auth.login').length,
          failed: recent.filter((e) => e.action === 'auth.login_failed').length,
        },
      });
    }
    return problem(404, 'Not Found', 'no such route');
  }

  // /users/{id}, /users/{id}/roles
  if (seg[0] === 'users' && seg.length >= 2) {
    const id = seg[1];
    if (seg.length === 2 && method === 'GET') {
      if (caller.id !== id) return problem(403, 'Forbidden', 'not the account owner');
      const user = UUID_RE.test(id) ? db.users.find((x) => x.user_id === id) : undefined;
      return user ? json(200, publicUser(user)) : problem(404, 'Not Found', 'user not found');
    }
    if (seg.length === 2 && method === 'PATCH') {
      if (caller.id !== id) return problem(403, 'Forbidden', 'not the account owner');
      const { name, email } = body as { name?: unknown; email?: unknown };
      if (name === undefined && email === undefined) return problem(400, 'Bad Request', 'name or email required');
      if (name !== undefined && !isStr(name, 200)) return problem(400, 'Bad Request', 'invalid name');
      if (email !== undefined && (!isStr(email, 254) || !EMAIL_RE.test(email))) return problem(400, 'Bad Request', 'invalid email');
      const user = db.users.find((x) => x.user_id === id && !x.disabled);
      if (!user) return problem(404, 'Not Found', 'user not found');
      if (typeof email === 'string' && db.users.some((x) => x !== user && x.email.toLowerCase() === email.trim().toLowerCase())) {
        return problem(409, 'Conflict', 'email already registered');
      }
      const changes: Row = {};
      if (typeof name === 'string' && name.trim() !== user.name) changes.name = { before: user.name, after: name.trim() };
      if (typeof email === 'string' && email.trim() !== user.email) changes.email = { before: user.email, after: email.trim() };
      if (typeof name === 'string') user.name = name.trim();
      if (typeof email === 'string') user.email = email.trim();
      user.updated_at = new Date().toISOString();
      if (Object.keys(changes).length) addAudit(db, 'account.updated', user, user, changes);
      save(db);
      return json(200, publicUser(user));
    }
    if (seg.length === 3 && seg[2] === 'roles' && method === 'PATCH') {
      const admin = currentAdmin();
      if (!admin) return problem(403, 'Forbidden', 'admin role required');
      const roles = (body as { roles?: unknown }).roles;
      if (!Array.isArray(roles) || !roles.every((r) => typeof r === 'string' && ROLES.includes(r))) {
        return problem(400, 'Bad Request', `roles must be a list of: ${ROLES.join(', ')}`);
      }
      if (!UUID_RE.test(id)) return problem(404, 'Not Found', 'user not found');
      const next = normalizeRoles(roles as string[]);
      if (id === admin.user_id && !next.includes('admin')) {
        return problem(409, 'Conflict', 'you cannot remove your own admin role; ask another admin');
      }
      const user = db.users.find((x) => x.user_id === id);
      if (!user) return problem(404, 'Not Found', 'user not found');
      if (user.roles.join() === next.join()) return json(200, publicUser(user));
      if (!next.includes('admin') && isActiveAdmin(user) && activeAdmins().length <= 1) {
        return problem(409, 'Conflict', 'this is the last active admin; make someone else admin first');
      }
      const before = user.roles;
      user.roles = next;
      user.updated_at = new Date().toISOString();
      addAudit(db, 'admin.roles_changed', admin, user, { before, after: next });
      save(db);
      return json(200, publicUser(user));
    }
    return problem(404, 'Not Found', 'no such route');
  }

  // ---- Events (G2), as in G2's event-service.yaml ----
  // A promoter registers with G2's promoter service, creates an event as a DRAFT, books a place for it
  // (G2 asks G5 for places that fit, then books one: POST /bookings, service to service), publishes it,
  // and can then edit, postpone (G2 rebooks the place if the days change) or cancel it (G2 cancels the
  // booking). The demo does G5's part with G5's rules (requestBooking).
  const isPromoter = has('promoter');
  const profileOf = (id: unknown) => db.promoters.find((p) => p.promoterId === id);
  const notPromoterRole = () => g2Problem(403, 'forbidden', 'Forbidden', 'The promoter role is required');
  const parseTime = (v: unknown) => (typeof v === 'string' && !isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
  /** The checks G2 makes on an event's title, description, category, maxTickets and minAge. */
  const checkDetails = (b: Row, errors: Row[]) => {
    if (!isStr(b.title, 200)) errors.push({ path: 'title', message: 'is required (at most 200 characters)' });
    if (typeof b.description !== 'string' || b.description.length > 5000) errors.push({ path: 'description', message: 'is required (at most 5000 characters)' });
    if (!(CATEGORIES as readonly string[]).includes(String(b.category))) errors.push({ path: 'category', message: `must be one of ${CATEGORIES.join(', ')}` });
    if (!Number.isInteger(b.maxTickets) || (b.maxTickets as number) < 1) errors.push({ path: 'maxTickets', message: 'must be a whole number above 0' });
    if (b.minAge !== undefined && b.minAge !== null && (!Number.isInteger(b.minAge) || (b.minAge as number) < 0)) errors.push({ path: 'minAge', message: 'must be a whole number, 0 or more' });
  };
  const checkTimes = (start: string | null, end: string | null, names: [string, string], errors: Row[]) => {
    if (!start || new Date(start).getTime() <= Date.now()) errors.push({ path: names[0], message: 'must be an ISO date-time in the future' });
    if (!end || (start && end <= start)) errors.push({ path: names[1], message: 'must be an ISO date-time after the start' });
  };
  const capacityOf = (e: Row) => Number(db.venues.find((v) => v.id === e.placeId)?.capacity ?? 0);
  const daysOf = (start: unknown, end: unknown) => [localDay(String(start)), localDay(String(end))] as const;
  /** G3 Billing charges the promoter for each booking (it hears of bookings from G5). */
  const chargeFor = (e: Row, booking: Row) => chargeBooking(db, e, booking);
  /** G2 cancels the event's booking with G5 (DELETE /bookings/{id}), which frees its days. */
  const releaseBooking = (e: Row) => {
    db.bookings = db.bookings.filter((x) => !(x.id === e.bookingId && String(x.lastDay) >= todayDay()));
    cancelCharges(db, e.eventId);
  };

  if (seg[0] === 'events') {
    if (seg.length === 1 && method === 'POST') {
      if (!isPromoter) return notPromoterRole();
      if (!profileOf(caller.id)) return g2Problem(403, 'not-a-promoter', 'Not a promoter', 'Register with POST /promoters first');
      const errors: Row[] = [];
      checkDetails(body, errors);
      const start = parseTime(body.startDateTime);
      const end = parseTime(body.endDateTime);
      checkTimes(start, end, ['startDateTime', 'endDateTime'], errors);
      if (errors.length) return g2Invalid(errors);
      const e: Row = {
        eventId: uuid(), promoterId: caller.id, title: String(body.title).trim(), description: body.description, category: body.category,
        minAge: body.minAge ?? null, maxTickets: body.maxTickets, status: 'DRAFT', placeId: null, placeName: null, city: null,
        startDateTime: start, endDateTime: end,
      };
      db.events.push(e);
      save(db);
      return json(201, { eventId: e.eventId }, { location: `/events/${e.eventId}` });
    }
    const e = seg.length >= 2 ? db.events.find((x) => x.eventId === seg[1]) : undefined;
    if (!e) return seg.length === 1 ? problem(405, 'Method Not Allowed', `${method} /events is not supported`) : g2NotFound();
    const sub = seg[2];
    if (seg.length === 3 && sub === 'rating' && method === 'GET') {
      // G2 keeps each COMPLETED event's rating from G1's messages; {} before that.
      if (e.status !== 'COMPLETED') return json(200, {});
      const rs = eventReviews(db, e.eventId);
      const { average } = aggregate(rs);
      return json(200, { averageRating: average, reviewCount: rs.length, ...(u.searchParams.get('includeReviews') === 'true' && { reviews: rs }) });
    }
    const mine = e.promoterId === caller.id;
    if (e.status === 'DRAFT' && !mine) return g2NotFound();
    if (!isPromoter) return notPromoterRole();
    if (!mine) return g2Problem(403, 'not-event-owner', 'Forbidden', 'Only the event’s promoter can change it');
    const inState = (...ok: string[]) => (ok.includes(String(e.status)) ? null : g2Problem(409, 'invalid-event-state', 'Conflict', `The event is ${e.status}`));

    if (seg.length === 2 && method === 'PUT') {
      const wrong = inState('DRAFT', 'PUBLISHED');
      if (wrong) return wrong;
      const errors: Row[] = [];
      checkDetails(body, errors);
      if (errors.length) return g2Invalid(errors);
      if (body.placeId !== undefined && body.placeId !== null && body.placeId !== e.placeId) {
        return g2Problem(422, 'place-change-not-allowed', 'Invalid request', 'Change the place with PUT /events/{id}/place');
      }
      const max = body.maxTickets as number;
      if (e.placeId && max > capacityOf(e)) return g2Problem(409, 'capacity-exceeded', 'Conflict', `${e.placeName} holds ${capacityOf(e)} people`);
      const taken = typesOf(db, e.eventId).reduce((n, t) => n + takenOf(t), 0);
      if (max < taken) return g2Problem(409, 'below-tickets-taken', 'Conflict', `${taken} tickets are already sold or held`);
      Object.assign(e, { title: String(body.title).trim(), description: body.description, category: body.category, maxTickets: max, minAge: body.minAge ?? null });
      save(db);
      return noContent();
    }
    if (seg.length === 2 && method === 'DELETE') {
      const wrong = inState('DRAFT');
      if (wrong) return wrong;
      releaseBooking(e);
      db.events = db.events.filter((x) => x !== e);
      save(db);
      return noContent();
    }
    if (seg.length === 3 && sub === 'places' && method === 'GET') {
      // G2 asks G5 for Listed places that hold maxTickets and are free on the event's days.
      const wrong = inState('DRAFT');
      if (wrong) return wrong;
      const city = u.searchParams.get('city')?.trim().toLowerCase();
      const [first, last] = daysOf(e.startDateTime, e.endDateTime);
      return json(200, db.venues
        .filter((v) => v.listed && Number(v.capacity) >= Number(e.maxTickets) && (!city || String((v.address as Row).city).toLowerCase() === city))
        .filter((v) => takenDays(db, v.id, first, last, e.bookingId).length === 0)
        .map((v) => ({ placeId: v.id, name: v.name, city: (v.address as Row).city, capacity: v.capacity, rating: aggregate(venueReviews(db, v.id)).average })));
    }
    if (seg.length === 3 && sub === 'place' && method === 'PUT') {
      const wrong = inState('DRAFT');
      if (wrong) return wrong;
      const v = db.venues.find((x) => x.id === body.placeId);
      if (!v) return g2Problem(422, 'unknown-place', 'Invalid request', 'No such place');
      if (Number(v.capacity) < Number(e.maxTickets)) return g2Problem(409, 'capacity-exceeded', 'Conflict', `${v.name} holds ${v.capacity} people`);
      const [firstDay, lastDay] = daysOf(e.startDateTime, e.endDateTime);
      const booking = requestBooking(db, { eventId: e.eventId, promoterId: caller.id, venueId: v.id, firstDay, lastDay }, e.bookingId ?? undefined);
      if (booking instanceof Response) return booking;
      Object.assign(e, { placeId: v.id, placeName: v.name, city: (v.address as Row).city, bookingId: booking.id });
      chargeFor(e, booking);
      save(db);
      return json(200, { eventId: e.eventId, placeId: v.id, reservationId: booking.id, placeName: v.name, city: e.city });
    }
    if (seg.length === 3 && sub === 'publish' && method === 'POST') {
      const wrong = inState('DRAFT');
      if (wrong) return wrong;
      if (!e.placeId) return g2Problem(409, 'place-required', 'Conflict', 'Book a place before publishing');
      if (started(e)) return g2Problem(409, 'start-in-past', 'Conflict', 'The event has already started');
      if (capacityOf(e) < Number(e.maxTickets)) return g2Problem(409, 'capacity-exceeded', 'Conflict', `${e.placeName} holds ${capacityOf(e)} people`);
      e.status = 'PUBLISHED';
      save(db);
      return noContent();
    }
    if (seg.length === 3 && sub === 'postpone' && method === 'POST') {
      const wrong = inState('PUBLISHED');
      if (wrong) return wrong;
      const start = parseTime(body.newStartDateTime);
      const end = parseTime(body.newEndDateTime);
      const errors: Row[] = [];
      checkTimes(start, end, ['newStartDateTime', 'newEndDateTime'], errors);
      if (errors.length) return g2Invalid(errors);
      const [firstDay, lastDay] = daysOf(start, end);
      const [oldFirst, oldLast] = daysOf(e.startDateTime, e.endDateTime);
      let booking: Row | null = null;
      if (firstDay !== oldFirst || lastDay !== oldLast) {
        const b = requestBooking(db, { eventId: e.eventId, promoterId: e.promoterId, venueId: e.placeId, firstDay, lastDay }, e.bookingId);
        if (b instanceof Response) return b;
        booking = b;
        e.bookingId = b.id;
      }
      Object.assign(e, { startDateTime: start, endDateTime: end });
      if (booking) chargeFor(e, booking);
      save(db);
      return noContent();
    }
    if (seg.length === 3 && sub === 'cancel' && method === 'POST') {
      const wrong = inState('PUBLISHED');
      if (wrong) return wrong;
      if (!isStr(body.reason, 500)) return g2Invalid([{ path: 'reason', message: 'must be 1 to 500 characters' }]);
      releaseBooking(e);
      e.status = 'CANCELLED';
      e.cancelReason = String(body.reason).trim();
      cancelEventTickets(db, e.eventId);
      save(db);
      return noContent();
    }
    return problem(405, 'Method Not Allowed', `${method} ${path} is not supported`);
  }
  if (path === '/me/events' && method === 'GET') {
    if (!isPromoter) return notPromoterRole();
    const errors: Row[] = [];
    const { page, limit } = paging(u.searchParams, errors);
    const status = u.searchParams.get('status');
    if (status && !(STATUSES as readonly string[]).includes(status)) errors.push({ path: 'status', message: `must be one of ${STATUSES.join(', ')}` });
    if (errors.length) return g2Invalid(errors);
    const rows = db.events
      .filter((e) => e.promoterId === caller.id && (!status || e.status === status))
      .sort((a, b) => String(a.startDateTime).localeCompare(String(b.startDateTime)));
    return json(200, pageOf(rows, page, limit));
  }
  if (seg[0] === 'me') return problem(404, 'Not Found', 'try GET /me/events');

  // ---- Promoters (G2's promoter-service.yaml) ----
  if (seg[0] === 'promoters') {
    const checkProfile = () => {
      const errors: Row[] = [];
      if (typeof body.taxId !== 'string' || !validNif(body.taxId)) errors.push({ path: 'taxId', message: 'must be a valid Portuguese tax ID (NIF)' });
      if (!isStr(body.contactEmail, 254) || !EMAIL_RE.test(body.contactEmail)) errors.push({ path: 'contactEmail', message: 'must be a valid email' });
      return errors;
    };
    const taxIdOf = () => String(body.taxId).replace(/\s/g, '');
    if (seg.length === 1 && method === 'POST') {
      // Any signed-in user may register; creating events still needs the promoter role (G4 grants it).
      const errors = checkProfile();
      if (errors.length) return g2Invalid(errors);
      if (profileOf(caller.id)) return g2Problem(409, 'already-promoter', 'Already a promoter', 'This account is already registered as a promoter');
      if (db.promoters.some((p) => p.taxId === taxIdOf())) return g2Problem(409, 'tax-id-already-registered', 'Tax ID already registered', 'Another promoter has this tax ID');
      const p: Row = { promoterId: caller.id, taxId: taxIdOf(), contactEmail: String(body.contactEmail).trim() };
      db.promoters.push(p);
      save(db);
      return json(201, p, { location: `/promoters/${caller.id}` });
    }
    if (seg.length === 2 && seg[1] === 'me' && method === 'PUT') {
      const p = profileOf(caller.id);
      if (!p) return g2Problem(403, 'not-a-promoter', 'Not a promoter', 'Register with POST /promoters first');
      const errors = checkProfile();
      if (errors.length) return g2Invalid(errors);
      if (db.promoters.some((x) => x !== p && x.taxId === taxIdOf())) return g2Problem(409, 'tax-id-already-registered', 'Tax ID already registered', 'Another promoter has this tax ID');
      Object.assign(p, { taxId: taxIdOf(), contactEmail: String(body.contactEmail).trim() });
      save(db);
      return json(200, p);
    }
    if (seg.length === 2 && seg[1] !== 'me' && method === 'GET') {
      const p = profileOf(seg[1]);
      return p ? json(200, { contactEmail: p.contactEmail }) : g2Problem(404, 'promoter-not-found', 'Promoter not found');
    }
    return problem(405, 'Method Not Allowed', `${method} ${path} is not supported`);
  }

  // ---- Ticketing (G3), as in G3's ticketing openapi.json ----
  // G3 copies each event when G2 publishes it. The promoter sets its ticket types and prices; sales open
  // with the first type and close when the event is cancelled or completed. A reservation holds tickets
  // for 10 minutes while the attendee pays. The demo also issues the tickets and a due invoice at once,
  // in the earlier G3 proposal's shape, which the wallet and billing pages still read.
  const salesStatus = (e: Row) =>
    e.status === 'CANCELLED' ? 'CANCELLED' : concluded(e) ? 'COMPLETED' : typesOf(db, e.eventId).length ? 'OPEN' : 'NOT_OPEN';
  const g3Event = (id: unknown) => db.events.find((x) => x.eventId === id && x.status !== 'DRAFT');
  const unknownEvent = () => typedProblem(404, 'unknown-event', 'Unknown event', 'Ticketing has no such published event');
  const salesOf = (e: Row) => {
    const types = typesOf(db, e.eventId);
    return {
      eventId: e.eventId, salesStatus: salesStatus(e), maxTickets: e.maxTickets, taken: types.reduce((n, t) => n + takenOf(t), 0),
      ticketTypes: types.map((t) => ({
        ticketTypeId: t.ticketTypeId, name: t.name, price: toAmount(Number(t.price)), quantity: t.quantity,
        sold: t.sold, returned: t.returned, held: t.held, available: availableOf(t),
      })),
    };
  };
  if (seg[0] === 'ticketing') {
    if (seg[1] !== 'events' || seg.length !== 4) return problem(404, 'Not Found', 'no such route');
    const e = g3Event(seg[2]);
    if (!e) return unknownEvent();
    if (seg[3] === 'availability' && method === 'GET') {
      return json(200, {
        eventId: e.eventId, title: e.title, salesStatus: salesStatus(e), startDateTime: e.startDateTime, currency: 'EUR',
        ticketTypes: typesOf(db, e.eventId).map((t) => ({ ticketTypeId: t.ticketTypeId, name: t.name, price: toAmount(Number(t.price)), available: availableOf(t) })),
      });
    }
    const owner = () => (!has('promoter') ? problem(403, 'Forbidden', 'Requires the promoter role') : e.promoterId !== caller.id ? problem(403, 'Forbidden', 'Only the promoter of this event can do this') : null);
    if (seg[3] === 'sales' && method === 'GET') return owner() ?? json(200, salesOf(e));
    if (seg[3] === 'ticket-types' && method === 'PUT') {
      const denied = owner();
      if (denied) return denied;
      const st = salesStatus(e);
      if (st === 'CANCELLED' || st === 'COMPLETED') return typedProblem(409, 'sales-not-open', 'Sales are not open', `The event is ${st}`);
      const list = Array.isArray(body.ticketTypes) ? (body.ticketTypes as Row[]) : null;
      const valid = list && list.every((t) => t && isStr(t.name, 100) && typeof t.price === 'string' && AMOUNT.test(t.price) && Number.isInteger(t.quantity) && (t.quantity as number) >= 1);
      if (!list || !valid || new Set(list.map((t) => String(t.name))).size !== list.length) {
        return problem(400, 'Bad Request', 'ticketTypes: a list of { name, price: "25.00", quantity ≥ 1 } with different names');
      }
      const total = list.reduce((n, t) => n + Number(t.quantity), 0);
      if (total > Number(e.maxTickets)) return typedProblem(409, 'over-max-tickets', 'Over the event’s ticket limit', `The ticket types add up to ${total}; the event allows ${e.maxTickets}`);
      const current = typesOf(db, e.eventId);
      for (const t of current) {
        const wanted = list.find((w) => w.name === t.name);
        if (!wanted && (takenOf(t) > 0 || Number(t.sold) > 0)) return typedProblem(409, 'ticket-type-in-use', 'Ticket type in use', `"${t.name}" has tickets sold or held and cannot be removed`);
        if (!wanted) continue;
        if (takenOf(t) > Number(wanted.quantity)) return typedProblem(409, 'ticket-type-in-use', 'Ticket type in use', `"${t.name}" cannot go below its ${takenOf(t)} tickets sold or held`);
        if (Number(wanted.price) !== Number(t.price) && (Number(t.sold) > 0 || Number(t.held) > 0)) return typedProblem(409, 'ticket-type-in-use', 'Ticket type in use', `"${t.name}" has tickets sold or held, so its price cannot change`);
      }
      const next = list.map((w) => {
        const t = current.find((c) => c.name === w.name);
        return t ? { ...t, price: Number(w.price), quantity: w.quantity } : { ticketTypeId: uuid(), eventId: e.eventId, name: String(w.name).trim(), price: Number(w.price), quantity: w.quantity, sold: 0, returned: 0, held: 0 };
      });
      db.ticketTypes = db.ticketTypes.filter((t) => t.eventId !== e.eventId).concat(next);
      save(db);
      return json(200, salesOf(e));
    }
    return problem(405, 'Method Not Allowed', `${method} ${path} is not supported`);
  }
  // G3's paging: page from 1, pageSize 1 to 100 (default 20).
  const g3Paging = () => {
    const q = u.searchParams;
    const page = q.get('page') === null ? 1 : Number(q.get('page'));
    const pageSize = q.get('pageSize') === null ? 20 : Number(q.get('pageSize'));
    const ok = Number.isInteger(page) && page >= 1 && Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= 100;
    return { page, pageSize, ok };
  };
  const g3Page = (rows: Row[], page: number, pageSize: number, view: (r: Row) => unknown) =>
    ({ items: rows.slice((page - 1) * pageSize, page * pageSize).map(view), page, pageSize, total: rows.length });
  const badQuery = () => problem(400, 'Bad Request', 'page must be 1 or more and pageSize from 1 to 100');
  const notYours = (what: string) => problem(403, 'Forbidden', `The ${what} belongs to another user`);

  if (path === '/reservations' && method === 'POST') {
    // Body: { eventId, items: [{ ticketTypeId, quantity }] }. Holds the tickets for 10 minutes.
    const items = Array.isArray(body.items) ? (body.items as Row[]) : null;
    if (typeof body.eventId !== 'string' || !items || !items.length || items.some((i) => !i || typeof i.ticketTypeId !== 'string' || !Number.isInteger(i.quantity) || (i.quantity as number) < 1 || (i.quantity as number) > 10)) {
      return typedProblem(422, 'validation-error', 'Invalid reservation', 'eventId and items: [{ ticketTypeId, quantity 1–10 }]');
    }
    const e = g3Event(body.eventId);
    if (!e) return unknownEvent();
    const st = salesStatus(e);
    if (st !== 'OPEN' || started(e)) return typedProblem(409, 'sales-not-open', 'Sales are not open', `The event is ${started(e) && st === 'OPEN' ? 'under way' : st}`);
    const lines = items.map((i) => ({ item: i, type: typesOf(db, e.eventId).find((t) => t.ticketTypeId === i.ticketTypeId) }));
    const unknown = lines.find((l) => !l.type);
    if (unknown) return typedProblem(422, 'validation-error', 'Invalid reservation', `No ticket type ${unknown.item.ticketTypeId} for this event`);
    const short = lines.find((l) => availableOf(l.type!) < Number(l.item.quantity));
    if (short) return typedProblem(409, 'not-enough-tickets', 'Not enough tickets', `Only ${availableOf(short.type!)} "${short.type!.name}" ticket(s) left`);
    let total = 0;
    for (const { item, type } of lines) {
      type!.held = Number(type!.held) + Number(item.quantity);
      total += Number(item.quantity) * Number(type!.price);
    }
    const now = new Date();
    const r: Row = {
      reservationId: uuid(), userId: caller.id, eventId: e.eventId, status: 'HELD', expiresAt: new Date(now.getTime() + HOLD_MS).toISOString(),
      items: lines.map(({ item, type }) => ({ ticketTypeId: type!.ticketTypeId, quantity: item.quantity, unitPrice: toAmount(Number(type!.price)) })),
      total: toAmount(total), currency: 'EUR', ticketIds: [], createdAt: now.toISOString(),
    };
    db.reservations.push(r);
    save(db);
    return json(201, pick(r, RESERVATION_FIELDS), { location: `/reservations/${r.reservationId}` });
  }
  if (seg[0] === 'reservations' && seg.length === 2 && (method === 'GET' || method === 'DELETE')) {
    const r = db.reservations.find((x) => x.reservationId === seg[1]);
    if (!r) return problem(404, 'Not Found', 'Unknown reservation');
    if (r.userId !== caller.id) return notYours('reservation');
    if (method === 'GET') return json(200, pick(r, RESERVATION_FIELDS));
    if (r.status !== 'HELD') return typedProblem(409, 'reservation-not-held', 'Reservation not held', `The reservation is ${r.status}`);
    releaseHold(db, r);
    r.status = 'CANCELLED';
    save(db);
    return noContent();
  }
  if (path === '/tickets/me' && method === 'GET') {
    const { page, pageSize, ok } = g3Paging();
    if (!ok) return badQuery();
    const eventId = u.searchParams.get('eventId');
    const status = u.searchParams.get('status');
    const startOf = (t: Row) => String(db.events.find((e) => e.eventId === t.eventId)?.startDateTime ?? '');
    const rows = db.tickets
      .filter((t) => t.userId === caller.id && (!eventId || t.eventId === eventId) && (!status || t.status === status))
      .sort((a, b) => startOf(b).localeCompare(startOf(a)));
    return json(200, g3Page(rows, page, pageSize, (t) => ticketView(db, t)));
  }
  if (seg[0] === 'tickets' && seg.length >= 2 && seg[1] !== 'me') {
    const t = db.tickets.find((x) => x.ticketId === seg[1]);
    if (seg.length === 2 && method === 'GET') {
      if (!t) return problem(404, 'Not Found', 'Unknown ticket');
      return t.userId === caller.id ? json(200, ticketView(db, t)) : notYours('ticket');
    }
    if (seg.length === 3 && seg[2] === 'return' && method === 'POST') {
      // Up to 48 hours before the event; G3 Billing then refunds the price with a credit note.
      if (!t) return problem(404, 'Not Found', 'Unknown ticket');
      if (t.userId !== caller.id) return notYours('ticket');
      if (t.status !== 'VALID') return typedProblem(409, 'ticket-not-valid', 'Ticket not valid', `The ticket is ${t.status}`);
      const e = db.events.find((x) => x.eventId === t.eventId);
      if (e && new Date(String(e.startDateTime)).getTime() - Date.now() <= RETURN_WINDOW_MS) {
        return typedProblem(409, 'refund-window-closed', 'Refund window closed', 'Tickets can be returned up to 48 hours before the event starts');
      }
      t.status = 'RETURNED';
      const tt = db.ticketTypes.find((x) => x.ticketTypeId === t.ticketTypeId);
      if (tt) tt.returned = Number(tt.returned) + 1;
      refundTicket(db, t);
      save(db);
      return json(202, ticketView(db, t));
    }
  }

  // ---- Billing (G3), as in G3's billing openapi.json ----
  /** Billing details: name (1–200), address (1–500), taxNumber optional (1–50). Null when valid. */
  const billingDetailsOf = (v: unknown): Row | null => {
    const b = v as Row | null;
    if (!b || typeof b !== 'object' || !isStr(b.name, 200) || !isStr(b.address, 500)) return null;
    if (b.taxNumber !== undefined && !isStr(b.taxNumber, 50)) return null;
    return { name: String(b.name).trim(), address: String(b.address).trim(), ...(b.taxNumber !== undefined && { taxNumber: String(b.taxNumber).trim() }) };
  };
  const idempotencyKey = req.headers.get('idempotency-key');
  const replay = () => db.payments.find((p) => p.idempotencyKey === idempotencyKey && p.userId === caller.id);
  const declined = () => typedProblem(402, 'payment-declined', 'Payment declined', 'The card was declined. Try another card.');
  const checkPayBody = () => {
    if (!idempotencyKey) return problem(400, 'Bad Request', 'the Idempotency-Key header is required');
    if (typeof body.paymentToken !== 'string' || !body.paymentToken || body.paymentToken.length > 500 || !billingDetailsOf(body.billingDetails)) {
      return problem(400, 'Bad Request', 'paymentToken and billingDetails { name, address, taxNumber? } are required');
    }
    return null;
  };

  if (path === '/payments' && method === 'POST') {
    // Pays a HELD reservation. G3 authorises the amount, issues the tickets, captures it and invoices it.
    const bad = checkPayBody();
    if (bad) return bad;
    const again = replay();
    if (again) return json(202, pick(again, PAYMENT_FIELDS));
    if (typeof body.reservationId !== 'string') return problem(400, 'Bad Request', 'reservationId is required');
    const r = db.reservations.find((x) => x.reservationId === body.reservationId);
    if (!r) return typedProblem(422, 'unknown-reservation', 'Unknown reservation');
    if (r.userId !== caller.id) return notYours('reservation');
    if (r.status === 'CONFIRMED') return typedProblem(409, 'reservation-already-paid', 'Reservation already paid');
    if (r.status !== 'HELD') return typedProblem(409, 'reservation-not-held', 'Reservation not held', `The reservation is ${r.status}`);
    if (String(body.paymentToken).startsWith('tok_decline')) return declined();
    const at = new Date().toISOString();
    const ticketIds: string[] = [];
    for (const item of r.items as Row[]) {
      const tt = db.ticketTypes.find((x) => x.ticketTypeId === item.ticketTypeId);
      if (tt) {
        tt.held = Math.max(0, Number(tt.held) - Number(item.quantity));
        tt.sold = Number(tt.sold) + Number(item.quantity);
      }
      for (let i = 0; i < Number(item.quantity); i++) {
        const ticketId = uuid();
        ticketIds.push(ticketId);
        db.tickets.push({ ticketId, reservationId: r.reservationId, userId: caller.id, eventId: r.eventId, ticketTypeId: item.ticketTypeId, status: 'VALID', price: item.unitPrice });
      }
    }
    Object.assign(r, { status: 'CONFIRMED', ticketIds });
    const paymentId = uuid();
    const inv = issueInvoice(db, { userId: caller.id, type: 'INVOICE', purpose: 'TICKETS', paymentId, billingDetails: billingDetailsOf(body.billingDetails), total: String(r.total) }, at);
    const p: Row = {
      paymentId, userId: caller.id, idempotencyKey, purpose: 'TICKETS', reservationId: r.reservationId, chargeId: null, status: 'CAPTURED',
      amount: r.total, amountRefunded: '0.00', currency: 'EUR', invoiceId: inv.invoiceId, createdAt: at,
    };
    db.payments.push(p);
    save(db);
    return json(202, { ...pick(p, PAYMENT_FIELDS), status: 'AUTHORISED', invoiceId: null });
  }
  if (seg[0] === 'payments' && seg.length === 2 && method === 'GET') {
    const p = db.payments.find((x) => x.paymentId === seg[1]);
    if (!p) return problem(404, 'Not Found', 'Unknown payment');
    return p.userId === caller.id ? json(200, pick(p, PAYMENT_FIELDS)) : notYours('payment');
  }
  if (path === '/invoices/me' && method === 'GET') {
    const { page, pageSize, ok } = g3Paging();
    if (!ok) return badQuery();
    const type = u.searchParams.get('type');
    const purpose = u.searchParams.get('purpose');
    const rows = db.invoices
      .filter((i) => i.userId === caller.id && (!type || i.type === type) && (!purpose || i.purpose === purpose))
      .sort((a, b) => String(b.issuedAt).localeCompare(String(a.issuedAt)));
    return json(200, g3Page(rows, page, pageSize, (i) => pick(i, INVOICE_FIELDS)));
  }
  if (seg[0] === 'invoices' && seg.length === 2 && method === 'GET') {
    const inv = db.invoices.find((x) => x.invoiceId === seg[1]);
    if (!inv) return problem(404, 'Not Found', 'Unknown invoice');
    if (inv.userId !== caller.id) return notYours('invoice');
    if ((req.headers.get('accept') ?? '').includes('application/pdf')) {
      const b = inv.billingDetails as Row | null;
      const pdf = pdfOf([
        `${inv.type === 'INVOICE' ? 'Invoice' : 'Credit note'} ${inv.number}`, '',
        `Issued: ${String(inv.issuedAt).slice(0, 10)}`,
        `For: ${inv.purpose === 'TICKETS' ? 'Tickets' : 'Venue rental'}`,
        `Billed to: ${b?.name ?? ''}`, `Address: ${b?.address ?? ''}`, ...(b?.taxNumber ? [`Tax number: ${b.taxNumber}`] : []), '',
        `Total: EUR ${inv.total}`, '', 'Demo backend: not a real invoice.',
      ]);
      return new Response(pdf, { status: 200, headers: { 'content-type': 'application/pdf', 'x-demo-backend': 'true' } });
    }
    return json(200, pick(inv, INVOICE_FIELDS));
  }
  if (path === '/venue-charges' && method === 'GET') {
    // A promoter sees their own charges; an admin sees all.
    if (!has('promoter') && !has('admin')) return problem(403, 'Forbidden', 'Neither a promoter nor an admin');
    const { page, pageSize, ok } = g3Paging();
    if (!ok) return badQuery();
    const eventId = u.searchParams.get('eventId');
    const status = u.searchParams.get('status');
    const rows = db.venueCharges
      .filter((c) => (has('admin') || c.promoterId === caller.id) && (!eventId || c.eventId === eventId) && (!status || c.status === status))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return json(200, g3Page(rows, page, pageSize, (c) => pick(c, CHARGE_FIELDS)));
  }
  if (seg[0] === 'venue-charges' && seg.length === 3 && seg[2] === 'payments' && method === 'POST') {
    // Pays a venue charge at once and invoices it (G3 then tells Events).
    const bad = checkPayBody();
    if (bad) return bad;
    const again = replay();
    if (again) return json(201, pick(again, PAYMENT_FIELDS));
    if (!has('promoter')) return problem(403, 'Forbidden', 'Not a promoter');
    const c = db.venueCharges.find((x) => x.chargeId === seg[1]);
    if (!c) return problem(404, 'Not Found', 'Unknown venue charge');
    if (c.promoterId !== caller.id) return problem(403, 'Forbidden', 'Not the owner of the charge');
    if (c.status === 'PAID') return typedProblem(409, 'charge-already-paid', 'Charge already paid');
    if (c.status === 'EXPIRED') return typedProblem(409, 'charge-expired', 'Charge expired');
    if (c.status !== 'PENDING') return typedProblem(409, 'charge-cancelled', 'Charge cancelled', `The charge is ${c.status}`);
    if (String(body.paymentToken).startsWith('tok_decline')) return declined();
    const at = new Date().toISOString();
    const paymentId = uuid();
    const inv = issueInvoice(db, { userId: caller.id, type: 'INVOICE', purpose: 'VENUE_RENTAL', paymentId, billingDetails: billingDetailsOf(body.billingDetails), total: String(c.amountDue) }, at);
    const p: Row = {
      paymentId, userId: caller.id, idempotencyKey, purpose: 'VENUE_RENTAL', reservationId: null, chargeId: c.chargeId, status: 'CAPTURED',
      amount: c.amountDue, amountRefunded: '0.00', currency: 'EUR', invoiceId: inv.invoiceId, createdAt: at,
    };
    db.payments.push(p);
    c.status = 'PAID';
    save(db);
    return json(201, pick(p, PAYMENT_FIELDS));
  }

  // ---- Places (G5), as in G5's openapi.yaml ----
  // Any signed-in person can search Listed venues, read a venue and check its days. Only a venue manager
  // submits a venue, and only that venue's manager changes, unlists, relists or removes it, lists its
  // bookings or cancels one. Admins have no special rights in Places.
  if (seg[0] === 'venues') {
    const isVenueManager = has('venue-manager');
    if (seg.length === 1 && method === 'GET') {
      const p = u.searchParams;
      const [from, to, days] = [p.get('from'), p.get('to'), p.get('days')];
      const given = [from, to, days].filter((x) => x !== null).length;
      if (given !== 0 && given !== 3) return problem(400, 'Bad Request', 'from, to and days form one filter: give all three or none');
      let need = 0;
      if (given === 3) {
        if (!ISO_DAY.test(from!) || !ISO_DAY.test(to!) || to! < from!) return problem(400, 'Bad Request', 'from and to must be days (YYYY-MM-DD), to not before from');
        need = Number(days);
        if (!Number.isInteger(need) || need < 1 || need > daysBetween(from!, to!).length) return problem(400, 'Bad Request', 'days must be at least 1 and fit in the window');
      }
      const minCapacity = p.get('minCapacity');
      const maxPrice = p.get('maxPricePerDay');
      const minRating = p.get('minRating');
      const type = p.get('type');
      const city = (p.get('city') ?? '').trim().toLowerCase();
      if (minCapacity !== null && !(Number.isInteger(Number(minCapacity)) && Number(minCapacity) >= 1)) return problem(400, 'Bad Request', 'minCapacity must be a whole number of at least 1');
      if (maxPrice !== null && !AMOUNT.test(maxPrice)) return problem(400, 'Bad Request', 'maxPricePerDay must be an amount such as "800.00"');
      if (minRating !== null && isNaN(Number(minRating))) return problem(400, 'Bad Request', 'minRating must be a number');
      if (type !== null && !VENUE_TYPES.includes(type as never)) return problem(400, 'Bad Request', `type must be one of: ${VENUE_TYPES.join(', ')}`);
      /** The longest run of consecutive free days in the window. */
      const longestFree = (v: Row) => {
        const taken = new Set(takenDays(db, v.id, from!, to!));
        let best = 0;
        let run = 0;
        for (const d of daysBetween(from!, to!)) {
          run = taken.has(d) ? 0 : run + 1;
          best = Math.max(best, run);
        }
        return best;
      };
      return json(200, db.venues
        .filter((v) => v.listed)
        .map((v) => venueView(db, v))
        .filter((v) => minCapacity === null || Number(v.capacity) >= Number(minCapacity))
        .filter((v) => maxPrice === null || Number(v.pricePerDay) <= Number(maxPrice))
        .filter((v) => !city || String((v.address as Row).city).toLowerCase() === city)
        .filter((v) => minRating === null || (typeof v.rating === 'number' && v.rating >= Number(minRating)))
        .filter((v) => type === null || v.type === type)
        .filter((v) => !need || longestFree(v) >= need));
    }
    if (seg.length === 1 && method === 'POST') {
      if (!isVenueManager) return problem(403, 'Forbidden', 'only a venue manager can submit a venue');
      const err = checkVenueDetails(body, true);
      if (err) return problem(400, 'Bad Request', err);
      const v: Row = { id: uuid(), venueManagerId: caller.id, listed: true, ...(body as Row) };
      db.venues.push(v);
      save(db);
      return json(201, venueView(db, v));
    }
    const v = db.venues.find((x) => x.id === seg[1]);
    if (!v) return problem(404, 'Not Found', 'no venue has this id');
    const ownerOnly = () => (isVenueManager && v.venueManagerId === caller.id ? null : problem(403, 'Forbidden', 'only the venue manager of this venue can do this'));
    if (seg.length === 2 && method === 'GET') return json(200, venueView(db, v));
    if (seg.length === 2 && method === 'PATCH') {
      const denied = ownerOnly();
      if (denied) return denied;
      const err = checkVenueDetails(body, false);
      if (err) return problem(400, 'Bad Request', err);
      Object.assign(v, body as Row);
      save(db);
      return json(204, null);
    }
    if (seg.length === 2 && method === 'DELETE') {
      const denied = ownerOnly();
      if (denied) return denied;
      if (db.bookings.some((b) => b.venueId === v.id && String(b.lastDay) >= todayDay())) {
        return typedProblem(409, 'venue-has-bookings', 'The Venue has Bookings that have not ended');
      }
      db.venues = db.venues.filter((x) => x !== v);
      db.bookings = db.bookings.filter((b) => b.venueId !== v.id);
      save(db);
      return json(204, null);
    }
    if (seg.length === 3 && (seg[2] === 'unlist' || seg[2] === 'relist') && method === 'POST') {
      const denied = ownerOnly();
      if (denied) return denied;
      const listing = seg[2] === 'relist';
      if (v.listed === listing) return listing ? typedProblem(409, 'venue-listed', 'The Venue is Listed') : typedProblem(409, 'venue-unlisted', 'The Venue is Unlisted');
      v.listed = listing;
      save(db);
      return json(204, null);
    }
    if (seg.length === 3 && seg[2] === 'availability' && method === 'GET') {
      const first = u.searchParams.get('firstDay') ?? '';
      const last = u.searchParams.get('lastDay') ?? '';
      if (!ISO_DAY.test(first) || !ISO_DAY.test(last) || last < first) return problem(400, 'Bad Request', 'firstDay and lastDay are required (YYYY-MM-DD), lastDay not before firstDay');
      const takenDaysList = takenDays(db, v.id, first, last);
      return json(200, { available: takenDaysList.length === 0, takenDays: takenDaysList });
    }
    if (seg[2] === 'bookings') {
      const denied = ownerOnly();
      if (denied) return denied;
      if (seg.length === 3 && method === 'GET') {
        return json(200, db.bookings.filter((b) => b.venueId === v.id).sort((a, b) => String(a.firstDay).localeCompare(String(b.firstDay))));
      }
      if (seg.length === 4 && method === 'DELETE') {
        // Something unforeseen: the venue manager cancels a booking. G5 publishes "Booking cancelled" and
        // G2 cancels the event; the demo does that here.
        const b = db.bookings.find((x) => x.id === seg[3] && x.venueId === v.id);
        if (!b) return problem(404, 'Not Found', 'this venue has no booking with this id');
        if (String(b.lastDay) < todayDay()) return typedProblem(409, 'booking-ended', 'The Booking has ended');
        const reason = u.searchParams.get('reason') ?? '';
        if (reason.length > 500) return problem(400, 'Bad Request', 'reason must be at most 500 characters');
        db.bookings = db.bookings.filter((x) => x !== b);
        const e = db.events.find((x) => x.eventId === b.eventId);
        if (e && (e.status === 'PUBLISHED' || e.status === 'DRAFT')) {
          // A draft just loses its place; a published event is cancelled.
          if (e.status === 'DRAFT') Object.assign(e, { placeId: null, placeName: null, city: null, bookingId: null });
          else {
            e.status = 'CANCELLED';
            cancelEventTickets(db, e.eventId);
          }
          e.cancelReason = `The venue cancelled the booking${reason.trim() ? `: ${reason.trim()}` : ''}`;
        }
        for (const c of db.venueCharges) if (c.bookingId === b.id && c.status === 'PENDING') c.status = 'CANCELLED';
        save(db);
        return json(204, null);
      }
    }
    return problem(405, 'Method Not Allowed', `${method} ${path} is not supported`);
  }

  return problem(405, 'Method Not Allowed', `${method} ${path} is not supported by the demo backend`);
}

/**
 * G1 Reviews, as in G1's openapi.json. Reads are public; writes need a token (the gateway answers 401
 * without one). Errors are G1's problems, with a code.
 */
function g1Reviews(db: Db, req: Request, method: string, seg: string[], q: URLSearchParams, body: Row): Response {
  const bad = (detail: string) => g1Problem(400, 'VALIDATION_ERROR', 'Validation error', detail);
  const validRating = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 5;
  const validContent = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.length <= 2000);

  if (seg[0] === 'ratings') {
    if (method !== 'GET') return gatewayNotFound();
    if (seg[1] === 'events' && seg.length === 3) {
      if (!UUID_RE.test(seg[2])) return bad('eventId must be a UUID');
      return json(200, { ...aggregate(eventReviews(db, seg[2])), eventId: seg[2] });
    }
    if (seg[1] === 'venues' && seg.length === 2) {
      // Only venues with at least one review.
      const ids = [...new Set(db.reviews.filter((r) => r.target === 'VENUE').map((r) => String(r.venueId)))];
      return json(200, ids.map((venueId) => {
        const { average, count, stampedAt } = aggregate(venueReviews(db, venueId));
        return { venueId, average, count, stampedAt };
      }));
    }
    if (seg[1] === 'venues' && seg.length === 3) {
      if (!UUID_RE.test(seg[2])) return bad('venueId must be a UUID');
      return json(200, { ...aggregate(venueReviews(db, seg[2])), venueId: seg[2] });
    }
    return g1Problem(404, 'NOT_FOUND', 'Not Found');
  }

  // /reviews and /reviews/{reviewId}
  if (seg.length > 2) return g1Problem(404, 'NOT_FOUND', 'Not Found');
  const id = seg[1];
  if (method === 'GET' && !id) {
    for (const k of ['eventId', 'venueId', 'userId']) {
      const v = q.get(k);
      if (v && !UUID_RE.test(v)) return bad(`${k} must be a UUID`);
    }
    const target = q.get('target');
    if (target && target !== 'EVENT' && target !== 'VENUE') return bad('target must be EVENT or VENUE');
    const is = (k: string, v: unknown) => !q.get(k) || v === q.get(k);
    return json(200, db.reviews.filter((r) => is('eventId', r.eventId) && is('venueId', r.venueId) && is('userId', r.userId) && (!target || r.target === target)));
  }
  if (id && !UUID_RE.test(id)) return bad('reviewId must be a UUID');
  const found = id ? db.reviews.find((r) => r.reviewId === id) : undefined;
  if (method === 'GET') return found ? json(200, found) : g1Problem(404, 'REVIEW_NOT_FOUND', 'Review not found');

  // POST /reviews, PATCH and DELETE /reviews/{reviewId}; nothing else is routed.
  if (!(method === 'POST' && !id) && !((method === 'PATCH' || method === 'DELETE') && id)) return gatewayNotFound();
  const caller = authenticate(req);
  if (!caller) return gatewayUnauthorized();

  if (method === 'POST') {
    // Checks in G1's order: the body, the event (ended, not cancelled), one review per person and
    // target, and last whether the person had a ticket (G1 asks G3).
    if (typeof body.eventId !== 'string' || !UUID_RE.test(body.eventId)) return bad('eventId must be a UUID');
    if (body.target !== 'EVENT' && body.target !== 'VENUE') return bad('target must be EVENT or VENUE');
    if (!validRating(body.rating)) return bad('rating must be an integer from 1 to 5');
    if (!validContent(body.content)) return bad('content must be at most 2000 characters');
    const e = db.events.find((x) => x.eventId === body.eventId);
    if (e?.status === 'CANCELLED') return g1Problem(422, 'EVENT_CANCELLED', 'Event cancelled');
    if (!e || !concluded(e)) return g1Problem(422, 'EVENT_NOT_ENDED', 'Event not ended');
    if (db.reviews.some((r) => r.eventId === e.eventId && r.target === body.target && r.userId === caller.id)) {
      return g1Problem(409, 'ALREADY_REVIEWED', 'Already reviewed');
    }
    const attended = db.tickets.some((t) => t.userId === caller.id && t.eventId === e.eventId && (t.status === 'VALID' || t.status === 'EXPIRED'));
    if (!attended) return g1Problem(403, 'NOT_ATTENDEE', 'Not an attendee');
    const r: Row = {
      reviewId: uuid(), eventId: e.eventId, target: body.target,
      venueId: body.target === 'VENUE' ? (e.placeId ?? null) : null,
      userId: caller.id, rating: body.rating, content: (body.content as string | null | undefined) ?? null,
      createdAt: new Date().toISOString(), updatedAt: null,
    };
    db.reviews.unshift(r);
    save(db);
    return json(201, r);
  }

  if (!found) return g1Problem(404, 'REVIEW_NOT_FOUND', 'Review not found');
  if (method === 'PATCH') {
    // Only rating and content; content null removes the comment. The author only (admins can't edit).
    const extra = Object.keys(body).filter((k) => k !== 'rating' && k !== 'content');
    if (extra.length) return bad(`not allowed: ${extra.join(', ')}`);
    if (body.rating !== undefined && body.rating !== null && !validRating(body.rating)) return bad('rating must be an integer from 1 to 5');
    if (!validContent(body.content)) return bad('content must be at most 2000 characters');
    if (found.userId !== caller.id) return g1Problem(403, 'NOT_AUTHOR', 'Not the author');
    if (typeof body.rating === 'number') found.rating = body.rating;
    if ('content' in body) found.content = body.content ?? null;
    found.updatedAt = new Date().toISOString();
    save(db);
    return json(200, found);
  }
  // DELETE: the author, or an admin (moderation).
  if (found.userId !== caller.id && !caller.roles.includes('admin')) return g1Problem(403, 'NOT_AUTHOR', 'Not the author');
  db.reviews = db.reviews.filter((r) => r !== found);
  save(db);
  return new Response(null, { status: 204, headers: { 'x-demo-backend': 'true' } });
}
