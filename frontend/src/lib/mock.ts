/**
 * In-browser demo backend, used when no VITE_API_URL is configured.
 *
 * The Users routes copy the real service (users-service/src/app.js): same validation, status codes and
 * problem+json bodies. The other groups' domains (events, ticketing, billing, reviews, venues) are
 * illustrative stand-ins, because their contracts live in other repositories.
 * State is kept in localStorage so it survives reloads; "Reset demo data" on the System page clears it.
 */
import { b64urlEncode, decodeJwt, rolesFromClaims } from './jwt';
import { JWT_AUDIENCE } from './config';
import { VENUE_TYPES, addDays, daysBetween, rememberVenue, toAmount } from './venues';

// v7: roles are client / promoter / venue-manager / admin. Venues and bookings follow G5's openapi.yaml:
// venue managers own venues; promoters find one with G5's search and G2 books it for the event's days.
// The promoter sets the event's ticket prices (one or more levels); tickets can be returned for a refund;
// reviews rate a concluded event and its place. Older saved demo data is discarded (see getDb).
const KEY = 'dcn-mock-db-v8';
const OLD_KEYS = ['dcn-mock-db-v1', 'dcn-mock-db-v2', 'dcn-mock-db-v3', 'dcn-mock-db-v4', 'dcn-mock-db-v5', 'dcn-mock-db-v6', 'dcn-mock-db-v7'];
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
/** An event's rating as G2 keeps it on its events ("rating", "review_count"). */
const ratingOf = (reviews: Record<string, unknown>[]) => {
  const { average, count } = aggregate(reviews);
  return { rating: average, review_count: count };
};
const GENERAL = 'General admission';
type Level = { section: string; price: number; seats: number };
type TicketPrice = Level & { left: number };
/**
 * An event's ticket prices, set by its promoter (G2): several levels, such as a theatre's stalls and
 * balcony, or a single "General admission". "left" is how many tickets each level still has.
 */
const ticketLevels = (levels: Level[], sold = 0): TicketPrice[] => {
  const total = levels.reduce((n, x) => n + x.seats, 0);
  return levels.map((x) => ({ ...x, left: Math.max(0, x.seats - Math.round((sold * x.seats) / total)) }));
};
/** Keeps price_from, capacity, tickets_left and the sold-out status in step with the event's ticket_prices. */
const syncTickets = (e: Record<string, unknown>) => {
  const tp = e.ticket_prices as TicketPrice[];
  e.price_from = Math.min(...tp.map((p) => p.price));
  e.capacity = tp.reduce((n, p) => n + p.seats, 0);
  e.tickets_left = tp.reduce((n, p) => n + p.left, 0);
  if (e.tickets_left === 0 && e.status === 'on_sale') e.status = 'sold_out';
  else if (Number(e.tickets_left) > 0 && e.status === 'sold_out') e.status = 'on_sale';
};
/** Has the event taken place? (ended, or its start time has passed; a cancelled event never takes place) */
const concluded = (e: Record<string, unknown>) =>
  e.status === 'ended' || (e.status !== 'cancelled' && new Date(String(e.starts_at)).getTime() < Date.now());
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
  // G2 booked each event's venue with G5 for the event's day (bookings of past events have ended).
  const bookings: Row[] = [];
  // In a theatre the promoter sells two levels: the stalls (60% of the seats) at 1.5 times the base price,
  // and the balcony at the base price.
  const ev = (title: string, category: string, v: number, days: number, price: number, cap: number, left: number, description: string, tiers = false): Row => {
    const venue = venues[v];
    const levels: Level[] = tiers
      ? [{ section: 'Plateia', price: Math.round(price * 1.5), seats: Math.round(cap * 0.6) }, { section: 'Balcão', price, seats: cap - Math.round(cap * 0.6) }]
      : [{ section: GENERAL, price, seats: cap }];
    const e: Row = {
      event_id: uuid(), title, category, description,
      starts_at: daysFromNow(days), days: 1, venue: { venue_id: venue.id, name: venue.name, city: (venue.address as Row).city },
      participants: cap, currency: 'EUR', ticket_prices: ticketLevels(levels, cap - left),
      status: days < 0 ? 'ended' : 'on_sale', promoter_id: promoter.user_id,
    };
    const day = localDay(String(e.starts_at));
    const b: Row = { id: uuid(), eventId: e.event_id, promoterId: promoter.user_id, venueId: venue.id, firstDay: day, lastDay: day, amount: venue.pricePerDay };
    bookings.push(b);
    e.booking_id = b.id;
    syncTickets(e);
    return e;
  };
  const events = [
    ev('Northern Lights Orchestra', 'Classical', 1, 6, 28, 1238, 412, 'An evening of Nordic symphonic works, from Sibelius to Grieg, performed by a 70-piece orchestra.'),
    ev('Midnight Circuit', 'Electronic', 2, 12, 45, 20000, 6400, 'Four DJs, one stage and a light show built for the arena. Doors open at 21:00.'),
    ev('Fado ao Vivo', 'Fado', 3, 3, 22, 880, 0, 'Traditional fado with guitarra portuguesa, in an intimate theatre setting.', true),
    ev('Indie Weekender — Day 1', 'Indie', 0, 20, 35, 3000, 1730, 'Six bands across one long night. The first of two festival days.', true),
    ev('Comedy Night: Unscripted', 'Comedy', 3, 9, 18, 880, 96, 'Improvised stand-up built from audience suggestions. Strictly 16+.', true),
    ev('Jazz at the Hall', 'Jazz', 1, 27, 30, 1238, 640, 'A trio and a big band share the bill for an evening of standards and new work.'),
    ev('Rock the Coliseu', 'Rock', 0, 41, 40, 3000, 2210, 'Three decades of Portuguese rock, played by the people who wrote it.', true),
    ev('Tech Summit Keynotes', 'Conference', 2, 55, 120, 20000, 15200, 'A day of keynotes on distributed systems, cloud and AI.'),
    // Concluded events, so there is something to review.
    ev('Fado de Outono', 'Fado', 0, -30, 20, 3000, 0, 'An autumn night of fado, with three generations of fadistas.', true),
    ev('Winter Strings', 'Classical', 1, -12, 25, 1238, 0, 'A string quartet plays Haydn and Shostakovich.'),
    ev('Porto Tech Day', 'Conference', 4, -45, 60, 2500, 0, 'Talks and workshops across six rooms.'),
  ];
  // G1 reviews, as G1 stores them: each rates an ended event (target EVENT) or the venue it took place in
  // (target VENUE; G1 learns the venue from the "event ended" message).
  const review = (e: Row, author: MockUser, target: 'EVENT' | 'VENUE', rating: number, content: string | null, daysAgo: number): Row => ({
    reviewId: uuid(), eventId: e.event_id, target, venueId: target === 'VENUE' ? (e.venue as Row).venue_id : null,
    userId: author.user_id, rating, content, createdAt: daysFromNow(-daysAgo, 12), updatedAt: null,
  });
  const [fado, strings, techDay] = events.slice(-3);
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
  // The client's tickets: two paid ones for an upcoming theatre show (to try returning one) and one for a
  // concluded concert they have not reviewed yet (to try reviewing).
  const reservations: Row[] = [];
  const tickets: Row[] = [];
  const invoices: Row[] = [];
  const payments: Row[] = [];
  const buy = (e: Row, section: string, qty: number, daysAgo: number) => {
    const tp = (e.ticket_prices as TicketPrice[]).find((p) => p.section === section)!;
    tp.left -= qty;
    syncTickets(e);
    const r: Row = {
      reservation_id: uuid(), event_id: e.event_id, event_title: e.title, starts_at: e.starts_at, section, quantity: qty,
      total: qty * tp.price, currency: 'EUR', status: 'confirmed', created_at: daysFromNow(-daysAgo, 10), user_id: client.user_id,
    };
    reservations.push(r);
    for (let i = 0; i < qty; i++) {
      tickets.push({
        ticket_id: uuid(), reservation_id: r.reservation_id, event_id: e.event_id, event_title: e.title, starts_at: e.starts_at,
        section, price: tp.price, currency: 'EUR', seat: `${section.slice(0, 2).toUpperCase()}-${110 + i}`, status: 'valid', user_id: client.user_id,
      });
    }
    const inv: Row = {
      invoice_id: uuid(), reservation_id: r.reservation_id, description: `${qty} × ${e.title} (${section})`, amount: r.total,
      currency: 'EUR', status: 'paid', issued_at: r.created_at, user_id: client.user_id,
    };
    invoices.push(inv);
    payments.push({ payment_id: uuid(), invoice_id: inv.invoice_id, amount: r.total, currency: 'EUR', method: 'card', status: 'succeeded', paid_at: r.created_at, user_id: client.user_id });
  };
  buy(events[6], 'Balcão', 2, 5);
  buy(strings, GENERAL, 1, 20);
  // G3 Billing: what promoters owe for the venues they booked (the amount of G5's booking).
  const charge = (e: Row, status: string, dueDays: number): Row => {
    const b = bookings.find((x) => x.id === e.booking_id)!;
    return {
      charge_id: uuid(), venue_id: b.venueId, venue_name: (e.venue as Row).name, event_id: e.event_id, booking_id: b.id, description: `Venue booking — ${e.title}`,
      amount: Number(b.amount), currency: 'EUR', status, due_date: daysFromNow(dueDays, 0), promoter_id: e.promoter_id,
    };
  };
  const venueCharges: Row[] = [charge(events[3], 'pending', 14), charge(events[0], 'paid', -3)];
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
    users: [client, promoter, venueMgr, admin, visitor], events, venues, bookings, reviews, venueCharges,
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

  // ---- Public catalogue ----
  if (path === '/events' && method === 'GET') {
    const q = (u.searchParams.get('q') ?? '').toLowerCase();
    const list = db.events
      .filter((e) => e.status !== 'ended')
      .filter((e) => !q || JSON.stringify(e).toLowerCase().includes(q))
      .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
    return json(200, list);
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
      if (category !== null && !['admin', 'auth', 'account', 'system'].includes(category)) return problem(400, 'Bad Request', 'invalid category');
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

  // ---- Events (G2) ----
  // A promoter finds a venue with G5's search (GET /venues?city&minCapacity&from&to&days) and its free days
  // (GET /venues/{id}/availability), then publishes the event on it. G2 books the venue with G5 for the
  // event's days (POST /bookings, service to service), rebooks it when the event is postponed and cancels
  // the booking when the event is cancelled. The demo does G5's part with G5's rules (requestBooking).
  const isPromoter = has('promoter');
  const isFuture = (iso: string) => new Date(iso).getTime() > Date.now();

  if (seg[0] === 'events') {
    if (seg.length === 1 && method === 'POST') {
      // Body: { title, category, description, venue_id, starts_at, days, ticket_prices: [{ section, price, seats }] }.
      // Instead of ticket_prices, one price for everyone: { price_from, participants }.
      if (!isPromoter) return problem(403, 'Forbidden', 'promoter role required');
      const b = body as Row;
      if (!isStr(b.title, 200)) return problem(400, 'Bad Request', 'title is required');
      if (typeof b.starts_at !== 'string' || isNaN(Date.parse(b.starts_at))) return problem(400, 'Bad Request', 'starts_at must be an ISO date');
      if (!isFuture(b.starts_at)) return problem(400, 'Bad Request', 'starts_at must be in the future');
      const venue = db.venues.find((v) => v.id === b.venue_id);
      if (!venue) return problem(400, 'Bad Request', 'venue_id is required: pick a venue from the search');
      const days = b.days === undefined ? 1 : Number(b.days);
      if (!Number.isInteger(days) || days < 1 || days > 30) return problem(400, 'Bad Request', 'days must be a whole number from 1 to 30');
      let levels: Level[];
      if (Array.isArray(b.ticket_prices)) {
        levels = (b.ticket_prices as Row[]).map((p) => ({ section: String(p?.section ?? '').trim(), price: Number(p?.price), seats: Number(p?.seats) }));
        if (!levels.length || levels.some((l) => !l.section || l.section.length > 50 || !(l.price >= 0) || !Number.isInteger(l.seats) || l.seats < 1)) {
          return problem(400, 'Bad Request', 'each ticket price needs a section name, a price of 0 or more and at least 1 seat');
        }
        if (new Set(levels.map((l) => l.section.toLowerCase())).size !== levels.length) return problem(400, 'Bad Request', 'each section name must be different');
      } else {
        const participants = b.participants === undefined ? Number(venue.capacity) : Number(b.participants);
        if (!Number.isInteger(participants) || participants < 1) return problem(400, 'Bad Request', 'participants must be a whole number above 0');
        levels = [{ section: GENERAL, price: Math.max(0, Number(b.price_from) || 0), seats: participants }];
      }
      const participants = levels.reduce((n, l) => n + l.seats, 0);
      if (participants > Number(venue.capacity)) return problem(409, 'Conflict', `the venue holds ${venue.capacity} people, and the tickets add up to ${participants}`);
      const firstDay = localDay(b.starts_at);
      const event_id = uuid();
      const booking = requestBooking(db, { eventId: event_id, promoterId: caller.id, venueId: venue.id, firstDay, lastDay: addDays(firstDay, days - 1) });
      if (booking instanceof Response) return booking;
      const e: Row = {
        event_id, title: b.title, category: b.category || 'Other', description: b.description || '',
        starts_at: new Date(b.starts_at).toISOString(), days,
        venue: { venue_id: venue.id, name: venue.name, city: (venue.address as Row).city },
        participants, currency: 'EUR', ticket_prices: ticketLevels(levels),
        status: 'on_sale', promoter_id: caller.id, booking_id: booking.id,
      };
      syncTickets(e);
      db.events.push(e);
      // G3 Billing would add this when it hears "Booking confirmed" from G5; the demo does it here.
      db.venueCharges.push({
        charge_id: uuid(), venue_id: venue.id, venue_name: venue.name, event_id, booking_id: booking.id, description: `Venue booking — ${e.title}`,
        amount: Number(booking.amount), currency: 'EUR', status: 'pending', due_date: e.starts_at, promoter_id: caller.id,
      });
      save(db);
      return json(201, e);
    }
    const e = db.events.find((x) => x.event_id === seg[1]);
    if (!e) return problem(404, 'Not Found', 'event not found');
    if (seg.length === 2 && method === 'GET') return json(200, e);
    if (seg.length === 2 && method === 'PATCH') {
      // Postpone: a later date at the same venue. G2 rebooks it with G5 (POST /bookings with replacesBookingId).
      if (e.promoter_id !== caller.id) return problem(403, 'Forbidden', 'not your event');
      if (['cancelled', 'ended'].includes(String(e.status))) return problem(409, 'Conflict', `the event is ${e.status}`);
      const { starts_at } = body as Row;
      if (typeof starts_at !== 'string' || isNaN(Date.parse(starts_at))) return problem(400, 'Bad Request', 'starts_at must be an ISO date');
      if (new Date(starts_at).getTime() <= new Date(String(e.starts_at)).getTime()) return problem(400, 'Bad Request', 'the new date must be later than the current one');
      const old = db.bookings.find((x) => x.id === e.booking_id);
      if (!old) return problem(409, 'Conflict', 'the event has no venue booking any more');
      const firstDay = localDay(starts_at);
      const booking = requestBooking(db, { eventId: e.event_id, promoterId: e.promoter_id, venueId: old.venueId, firstDay, lastDay: addDays(firstDay, (Number(e.days) || 1) - 1) }, old.id);
      if (booking instanceof Response) return booking;
      e.booking_id = booking.id;
      const ch = db.venueCharges.find((c) => c.event_id === e.event_id && c.status === 'pending');
      if (ch) Object.assign(ch, { booking_id: booking.id, amount: Number(booking.amount), due_date: new Date(starts_at).toISOString() });
      e.previous_starts_at ??= e.starts_at;
      e.starts_at = new Date(starts_at).toISOString();
      e.status = 'postponed';
      save(db);
      return json(200, e);
    }
    if (seg.length === 2 && method === 'DELETE') {
      // G2 cancels the venue booking with G5 (DELETE /bookings/{id}), which frees its days.
      if (e.promoter_id !== caller.id && !has('admin')) return problem(403, 'Forbidden', 'not your event');
      db.bookings = db.bookings.filter((x) => !(x.id === e.booking_id && String(x.lastDay) >= todayDay()));
      e.status = 'cancelled';
      save(db);
      return json(200, e);
    }
    return problem(405, 'Method Not Allowed', `${method} not supported here`);
  }
  if (seg[0] === 'me') {
    if (path === '/me/events' && method === 'GET') {
      // With each event's average rating (G2 can keep it by listening to G1's "reviews" exchange).
      return json(200, db.events.filter((e) => e.promoter_id === caller.id).map((e) => ({ ...e, ...ratingOf(eventReviews(db, e.event_id)) })));
    }
    return problem(404, 'Not Found', 'try GET /me/events');
  }
  if (path === '/promoters' && method === 'GET') {
    return json(200, db.users.filter((x) => x.roles.includes('promoter')).map((x) => ({
      promoter_id: x.user_id, name: x.name, events: db.events.filter((e) => e.promoter_id === x.user_id).length,
    })));
  }

  // ---- Ticketing (G3) ----
  if (path === '/reservations' && method === 'GET') return json(200, db.reservations.filter((r) => r.user_id === caller.id));
  if (path === '/reservations' && method === 'POST') {
    // Body: { event_id, quantity, section }. "section" picks one of the event's ticket_prices (theatres
    // have several); it can be left out when there is only one.
    const b = body as Row;
    const e = db.events.find((x) => x.event_id === b.event_id);
    if (!e) return problem(404, 'Not Found', 'event not found');
    const qty = Math.max(1, Math.min(10, Number(b.quantity) || 1));
    if (e.status === 'cancelled') return problem(409, 'Conflict', 'event was cancelled');
    if (concluded(e)) return problem(409, 'Conflict', 'the event has already taken place');
    const tps = e.ticket_prices as TicketPrice[];
    const tp = b.section === undefined && tps.length === 1 ? tps[0] : tps.find((p) => p.section === b.section);
    if (!tp) return problem(400, 'Bad Request', `section must be one of: ${tps.map((p) => p.section).join(', ')}`);
    if (tp.left < qty) return problem(409, 'Conflict', `only ${tp.left} ticket(s) left in ${tp.section}`);
    tp.left -= qty;
    syncTickets(e);
    const total = qty * tp.price;
    const r: Row = {
      reservation_id: uuid(), event_id: e.event_id, event_title: e.title, starts_at: e.starts_at, section: tp.section,
      quantity: qty, total, currency: 'EUR', status: 'confirmed', created_at: new Date().toISOString(), user_id: caller.id,
    };
    db.reservations.push(r);
    for (let i = 0; i < qty; i++) {
      db.tickets.push({
        ticket_id: uuid(), reservation_id: r.reservation_id, event_id: e.event_id, event_title: e.title, starts_at: e.starts_at,
        section: tp.section, price: tp.price, currency: 'EUR', seat: `${tp.section.slice(0, 2).toUpperCase()}-${Math.floor(Math.random() * 900 + 100)}`,
        status: 'valid', user_id: caller.id,
      });
    }
    db.invoices.push({
      invoice_id: uuid(), reservation_id: r.reservation_id, description: `${qty} × ${e.title} (${tp.section})`,
      amount: total, currency: 'EUR', status: 'due', issued_at: new Date().toISOString(), user_id: caller.id,
    });
    save(db);
    return json(201, r);
  }
  if (path === '/tickets' && method === 'GET') return json(200, db.tickets.filter((t) => t.user_id === caller.id));
  // Return a ticket: POST /tickets/{id}/return. Allowed until the event starts (or any time if it was
  // cancelled). The seat goes back on sale and the price is refunded: G3 Billing refunds the payment, or
  // lowers the invoice if it was not paid yet.
  if (seg[0] === 'tickets' && seg.length === 3 && seg[2] === 'return' && method === 'POST') {
    const t = db.tickets.find((x) => x.ticket_id === seg[1] && x.user_id === caller.id);
    if (!t) return problem(404, 'Not Found', 'ticket not found');
    if (t.status !== 'valid') return problem(409, 'Conflict', `the ticket is already ${t.status}`);
    const e = db.events.find((x) => x.event_id === t.event_id);
    if (e && e.status !== 'cancelled' && concluded(e)) return problem(409, 'Conflict', 'the event has already taken place');
    t.status = 'returned';
    t.returned_at = new Date().toISOString();
    if (e && e.status !== 'cancelled') {
      const tp = (e.ticket_prices as TicketPrice[]).find((p) => p.section === t.section);
      if (tp) tp.left += 1;
      syncTickets(e);
    }
    const amount = Number(t.price) || 0;
    const inv = db.invoices.find((i) => i.reservation_id === t.reservation_id);
    let refund: Row;
    if (inv && inv.status === 'paid') {
      refund = { payment_id: uuid(), invoice_id: inv.invoice_id, amount: -amount, currency: 'EUR', method: 'card', status: 'refunded', paid_at: t.returned_at, user_id: caller.id, description: `Refund — ${t.event_title} (${t.section})` };
      db.payments.push(refund);
    } else {
      if (inv) {
        inv.amount = Math.max(0, Number(inv.amount) - amount);
        if (inv.amount === 0) inv.status = 'void';
      }
      refund = { invoice_id: inv?.invoice_id ?? null, amount, currency: 'EUR', status: 'invoice_reduced' };
    }
    save(db);
    return json(200, { ticket: t, refund });
  }
  if (seg[0] === 'ticketing') return problem(404, 'Not Found', 'no such route');

  // ---- Billing (G3) ----
  if (path === '/invoices' && method === 'GET') return json(200, db.invoices.filter((i) => i.user_id === caller.id));
  if (path === '/payments' && method === 'GET') return json(200, db.payments.filter((p) => p.user_id === caller.id));
  if (path === '/payments' && method === 'POST') {
    const inv = db.invoices.find((i) => i.invoice_id === (body as Row).invoice_id && i.user_id === caller.id);
    if (!inv) return problem(404, 'Not Found', 'invoice not found');
    if (inv.status === 'paid') return problem(409, 'Conflict', 'invoice already paid');
    inv.status = 'paid';
    const p: Row = { payment_id: uuid(), invoice_id: inv.invoice_id, amount: inv.amount, currency: 'EUR', method: 'card', status: 'succeeded', paid_at: new Date().toISOString(), user_id: caller.id };
    db.payments.push(p);
    save(db);
    return json(201, p);
  }
  if (path === '/venue-charges' && method === 'GET') {
    // Promoters see what they owe for the rooms they booked; admins see every charge.
    if (has('admin')) return json(200, db.venueCharges);
    if (!has('promoter')) return problem(403, 'Forbidden', 'promoter or admin role required');
    return json(200, db.venueCharges.filter((c) => c.promoter_id === caller.id));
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
        const e = db.events.find((x) => x.event_id === b.eventId);
        if (e && e.status !== 'cancelled') {
          e.status = 'cancelled';
          e.cancellation_reason = `The venue cancelled the booking${reason.trim() ? `: ${reason.trim()}` : ''}`;
        }
        const ch = db.venueCharges.find((c) => c.booking_id === b.id && c.status === 'pending');
        if (ch) ch.status = 'void';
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
    const e = db.events.find((x) => x.event_id === body.eventId);
    if (e?.status === 'cancelled') return g1Problem(422, 'EVENT_CANCELLED', 'Event cancelled');
    if (!e || !concluded(e)) return g1Problem(422, 'EVENT_NOT_ENDED', 'Event not ended');
    if (db.reviews.some((r) => r.eventId === e.event_id && r.target === body.target && r.userId === caller.id)) {
      return g1Problem(409, 'ALREADY_REVIEWED', 'Already reviewed');
    }
    const attended = db.tickets.some((t) => t.user_id === caller.id && t.event_id === e.event_id && t.status !== 'returned');
    if (!attended) return g1Problem(403, 'NOT_ATTENDEE', 'Not an attendee');
    const r: Row = {
      reviewId: uuid(), eventId: e.event_id, target: body.target,
      venueId: body.target === 'VENUE' ? ((e.venue as Row | null)?.venue_id ?? null) : null,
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
