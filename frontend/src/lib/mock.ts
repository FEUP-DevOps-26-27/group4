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

// v6: roles are client / promoter / venue-manager / admin. Promoters request places (G5) for their
// events, postpone them and follow their ratings; venue managers own venues and add them (as in G5's API).
// Theatres have seating sections with their own ticket prices; tickets can be returned for a refund;
// reviews rate a concluded event and its place. Older saved demo data is discarded (see getDb).
const KEY = 'dcn-mock-db-v6';
const OLD_KEYS = ['dcn-mock-db-v1', 'dcn-mock-db-v2', 'dcn-mock-db-v3', 'dcn-mock-db-v4', 'dcn-mock-db-v5'];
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
/** Average rating (one decimal) and number of reviews. Events use "rating", places "place_rating". */
const ratingOf = (reviews: Record<string, unknown>[], key: 'rating' | 'place_rating' = 'rating') => {
  const rated = reviews.filter((r) => typeof r[key] === 'number');
  return {
    rating: rated.length ? Math.round((rated.reduce((s, r) => s + Number(r[key]), 0) / rated.length) * 10) / 10 : null,
    review_count: rated.length,
  };
};
const GENERAL = 'General admission';
type Section = { name: string; seats: number };
type TicketPrice = { section: string; price: number; seats: number; left: number };
/**
 * An event's ticket prices: one per seating section of its place (theatres have several), or a single
 * "General admission" price for the participants. "left" is how many tickets each still has.
 */
const ticketPrices = (venue: Record<string, unknown> | undefined, prices: Record<string, number>, participants: number, sold = 0): TicketPrice[] => {
  const sections = Array.isArray(venue?.sections) && venue.sections.length > 1 ? (venue.sections as Section[]) : [{ name: GENERAL, seats: participants }];
  const total = sections.reduce((n, x) => n + x.seats, 0);
  return sections.map((x) => ({
    section: x.name, price: prices[x.name] ?? prices[GENERAL] ?? 0, seats: x.seats,
    left: Math.max(0, x.seats - Math.round((sold * x.seats) / total)),
  }));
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
  // Places (G5): kind of space, rooms, seats and daily cost. Each is owned by the venue manager who added it.
  // Theatres list their seating sections, each sold at its own ticket price.
  const place = (name: string, city: string, kind: string, rooms: number, capacity: number, cost: number, status = 'active', sections?: [string, number][]): Row => ({
    venue_id: uuid(), name, city, kind, rooms, capacity, cost_per_day: cost, currency: 'EUR', status, manager_id: venueMgr.user_id,
    ...(sections && { sections: sections.map(([n, seats]) => ({ name: n, seats })) }),
  });
  const venues: Row[] = [
    place('Coliseu do Porto', 'Porto', 'theatre', 1, 3000, 4200, 'active', [['Plateia', 1800], ['Balcão', 1200]]),
    place('Casa da Música', 'Porto', 'concert hall', 3, 1238, 3100),
    place('MEO Arena', 'Lisboa', 'arena', 1, 20000, 18000),
    place('Teatro Rivoli', 'Porto', 'theatre', 2, 880, 1500, 'maintenance', [['Plateia', 600], ['Balcão', 280]]),
    place('Alfândega do Porto', 'Porto', 'conference centre', 12, 2500, 5200),
    place('Jardins do Palácio de Cristal', 'Porto', 'open space', 1, 8000, 2600),
    place('Centro de Congressos de Lisboa', 'Lisboa', 'conference centre', 18, 6000, 7400),
  ];
  // In a theatre the first section costs 1.5 times the base price and the others the base price.
  const ev = (title: string, category: string, v: number, days: number, price: number, cap: number, left: number, description: string): Row => {
    const sections = venues[v].sections as Section[] | undefined;
    const prices = sections ? Object.fromEntries(sections.map((x, i) => [x.name, i === 0 ? Math.round(price * 1.5) : price])) : { [GENERAL]: price };
    const e: Row = {
      event_id: uuid(), title, category, description,
      starts_at: daysFromNow(days), venue: { venue_id: venues[v].venue_id, name: venues[v].name, city: venues[v].city },
      participants: cap, currency: 'EUR', ticket_prices: ticketPrices(venues[v], prices, cap, cap - left),
      status: days < 0 ? 'ended' : 'on_sale', promoter_id: promoter.user_id,
    };
    syncTickets(e);
    return e;
  };
  const events = [
    ev('Northern Lights Orchestra', 'Classical', 1, 6, 28, 1238, 412, 'An evening of Nordic symphonic works, from Sibelius to Grieg, performed by a 70-piece orchestra.'),
    ev('Midnight Circuit', 'Electronic', 2, 12, 45, 20000, 6400, 'Four DJs, one stage and a light show built for the arena. Doors open at 21:00.'),
    ev('Fado ao Vivo', 'Fado', 3, 3, 22, 880, 0, 'Traditional fado with guitarra portuguesa, in an intimate theatre setting.'),
    ev('Indie Weekender — Day 1', 'Indie', 0, 20, 35, 3000, 1730, 'Six bands across one long night. The first of two festival days.'),
    ev('Comedy Night: Unscripted', 'Comedy', 3, 9, 18, 880, 96, 'Improvised stand-up built from audience suggestions. Strictly 16+.'),
    ev('Jazz at the Hall', 'Jazz', 1, 27, 30, 1238, 640, 'A trio and a big band share the bill for an evening of standards and new work.'),
    ev('Rock the Coliseu', 'Rock', 0, 41, 40, 3000, 2210, 'Three decades of Portuguese rock, played by the people who wrote it.'),
    ev('Tech Summit Keynotes', 'Conference', 2, 55, 120, 20000, 15200, 'A day of keynotes on distributed systems, cloud and AI.'),
    // Concluded events, so there is something to review.
    ev('Fado de Outono', 'Fado', 0, -30, 20, 3000, 0, 'An autumn night of fado, with three generations of fadistas.'),
    ev('Winter Strings', 'Classical', 1, -12, 25, 1238, 0, 'A string quartet plays Haydn and Shostakovich.'),
    ev('Porto Tech Day', 'Conference', 4, -45, 60, 2500, 0, 'Talks and workshops across six rooms.'),
  ];
  // G1 reviews rate an event; G1 also stores the event's place (it learns it from the "event ended"
  // message), so places get ratings and reviews too.
  // A review rates the concluded event and, separately, its place.
  const review = (e: Row, author: MockUser, rating: number, placeRating: number, comment: string, daysAgo: number): Row => ({
    review_id: uuid(), event_id: e.event_id, event_title: e.title, venue_id: (e.venue as Row).venue_id, venue_name: (e.venue as Row).name,
    author_id: author.user_id, author_name: `${author.name.split(' ')[0]} ${author.name.split(' ')[1][0]}.`,
    rating, place_rating: placeRating, comment, created_at: daysFromNow(-daysAgo, 12),
  });
  const [fado, strings, techDay] = events.slice(-3);
  const reviews: Row[] = [
    review(fado, client, 5, 4, 'Goosebumps from start to finish.', 29),
    review(fado, visitor, 4, 3, 'Great voices; the upper balcony gets warm.', 28),
    review(strings, visitor, 4, 5, 'Beautiful acoustics, slightly long intermission.', 11),
    review(techDay, client, 4, 4, 'Well organised; the smaller rooms filled up fast.', 44),
    review(techDay, visitor, 3, 3, 'Good talks, but too few seats in the workshop rooms.', 44),
  ];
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
  // G3 Billing: what promoters owe for the rooms they booked.
  const charge = (e: Row, status: string, dueDays: number): Row => {
    const v = venues.find((x) => x.venue_id === (e.venue as Row).venue_id)!;
    return {
      charge_id: uuid(), venue_id: v.venue_id, venue_name: v.name, event_id: e.event_id, description: `Room booking — ${e.title}`,
      amount: v.cost_per_day, currency: 'EUR', status, due_date: daysFromNow(dueDays, 0), promoter_id: e.promoter_id,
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
    users: [client, promoter, venueMgr, admin, visitor], events, venues, reviews, venueCharges,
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
const gatewayUnauthorized = () => json(401, { message: 'Unauthorized' });
const gatewayNotFound = () => json(404, { message: 'Not Found' });
const publicUser = (u: MockUser) => ({ user_id: u.user_id, name: u.name, email: u.email, roles: u.roles });
const adminUser = (u: MockUser) => ({ ...publicUser(u), disabled: u.disabled, created_at: u.created_at, updated_at: u.updated_at });
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

  // ---- Everything below sits behind the JWT authorizer ----
  const known = ['users', 'admin', 'events', 'promoters', 'me', 'reviews', 'venues', 'reservations', 'tickets', 'ticketing', 'payments', 'invoices', 'venue-charges'];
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
  // Promoters ask for places with a room request (G2 forwards it to G5, the "Room_request" arrow in the
  // project diagram), publish the event on one of the offered places, and can postpone it later.
  const isPromoter = has('promoter');
  const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
  const isFuture = (iso: string) => new Date(iso).getTime() > Date.now();
  /** Is the place free on that day? (one event per place per day; cancelled events free it again) */
  const placeFree = (venueId: unknown, day: string, exceptEvent?: unknown) =>
    !db.events.some((e) => (e.venue as Row | null)?.venue_id === venueId && e.status !== 'cancelled' && e.event_id !== exceptEvent && localDay(String(e.starts_at)) === day);

  if (seg[0] === 'events') {
    if (seg.length === 1 && method === 'POST') {
      if (!isPromoter) return problem(403, 'Forbidden', 'promoter role required');
      const b = body as Row;
      if (!isStr(b.title, 200)) return problem(400, 'Bad Request', 'title is required');
      if (typeof b.starts_at !== 'string' || isNaN(Date.parse(b.starts_at))) return problem(400, 'Bad Request', 'starts_at must be an ISO date');
      if (!isFuture(b.starts_at)) return problem(400, 'Bad Request', 'starts_at must be in the future');
      const venue = db.venues.find((v) => v.venue_id === b.venue_id);
      if (!venue) return problem(400, 'Bad Request', 'venue_id is required: pick one of the places from your room request');
      if (venue.status !== 'active') return problem(409, 'Conflict', 'this place is not available');
      if (!placeFree(venue.venue_id, localDay(b.starts_at))) return problem(409, 'Conflict', 'this place is already booked that day');
      const participants = Number(b.participants) || Number(venue.capacity);
      if (participants > Number(venue.capacity)) return problem(409, 'Conflict', `this place holds ${venue.capacity} people`);
      // Ticket prices: one per seating section of the place ({ section, price }), or price_from for all.
      const prices: Record<string, number> = {};
      if (Array.isArray(b.ticket_prices)) for (const p of b.ticket_prices as Row[]) prices[String(p.section)] = Math.max(0, Number(p.price) || 0);
      if (b.price_from !== undefined) prices[GENERAL] = Math.max(0, Number(b.price_from) || 0);
      const e: Row = {
        event_id: uuid(), title: b.title, category: b.category || 'Other', description: b.description || '',
        starts_at: new Date(b.starts_at).toISOString(),
        venue: { venue_id: venue.venue_id, name: venue.name, city: venue.city },
        participants, currency: 'EUR', ticket_prices: ticketPrices(venue, prices, participants),
        status: 'on_sale', promoter_id: caller.id, room_request_id: b.room_request_id ?? null,
      };
      syncTickets(e);
      db.events.push(e);
      // G3 Billing would add this when it hears about the booking; the demo does it here.
      db.venueCharges.push({
        charge_id: uuid(), venue_id: venue.venue_id, venue_name: venue.name, event_id: e.event_id, description: `Room booking — ${e.title}`,
        amount: venue.cost_per_day, currency: 'EUR', status: 'pending', due_date: e.starts_at, promoter_id: caller.id,
      });
      save(db);
      return json(201, e);
    }
    const e = db.events.find((x) => x.event_id === seg[1]);
    if (!e) return problem(404, 'Not Found', 'event not found');
    if (seg.length === 2 && method === 'GET') return json(200, e);
    if (seg.length === 2 && method === 'PATCH') {
      // Postpone: a new date for the same place, if the place is free then.
      if (e.promoter_id !== caller.id) return problem(403, 'Forbidden', 'not your event');
      if (['cancelled', 'ended'].includes(String(e.status))) return problem(409, 'Conflict', `the event is ${e.status}`);
      const { starts_at } = body as Row;
      if (typeof starts_at !== 'string' || isNaN(Date.parse(starts_at))) return problem(400, 'Bad Request', 'starts_at must be an ISO date');
      if (new Date(starts_at).getTime() <= new Date(String(e.starts_at)).getTime()) return problem(400, 'Bad Request', 'the new date must be later than the current one');
      const venueId = (e.venue as Row | null)?.venue_id;
      if (venueId && !placeFree(venueId, localDay(starts_at), e.event_id)) return problem(409, 'Conflict', 'the place is already booked that day; pick another date');
      e.previous_starts_at ??= e.starts_at;
      e.starts_at = new Date(starts_at).toISOString();
      e.status = 'postponed';
      save(db);
      return json(200, e);
    }
    if (seg.length === 2 && method === 'DELETE') {
      if (e.promoter_id !== caller.id && !has('admin')) return problem(403, 'Forbidden', 'not your event');
      e.status = 'cancelled';
      save(db);
      return json(200, e);
    }
    return problem(405, 'Method Not Allowed', `${method} not supported here`);
  }
  if (seg[0] === 'me') {
    if (path === '/me/events' && method === 'GET') {
      // With each event's average rating (G2 can keep it by listening to G1's "reviews" exchange).
      return json(200, db.events.filter((e) => e.promoter_id === caller.id).map((e) => ({ ...e, ...ratingOf(db.reviews.filter((r) => r.event_id === e.event_id)) })));
    }
    if (path === '/me/room-requests' && method === 'POST') {
      if (!isPromoter) return problem(403, 'Forbidden', 'promoter role required');
      const b = body as Row;
      const participants = Number(b.participants);
      if (!Number.isInteger(participants) || participants < 1) return problem(400, 'Bad Request', 'participants must be a whole number above 0');
      if (!isStr(b.city, 100)) return problem(400, 'Bad Request', 'city is required');
      const from = String(b.date_from ?? '');
      const to = String(b.date_to ?? b.date_from ?? '');
      if (!ISO_DAY.test(from) || !ISO_DAY.test(to) || to < from) return problem(400, 'Bad Request', 'date_from and date_to must be dates (YYYY-MM-DD), date_to not before date_from');
      const days: string[] = [];
      for (let d = new Date(`${from}T12:00:00`); localDay(d.toISOString()) <= to; d.setDate(d.getDate() + 1)) days.push(localDay(d.toISOString()));
      if (days.length > 31) return problem(400, 'Bad Request', 'ask for at most 31 days at a time');
      const today = localDay(new Date().toISOString());
      const city = b.city.trim();
      const places = db.venues
        .filter((v) => v.status === 'active' && String(v.city).toLowerCase() === city.toLowerCase() && Number(v.capacity) >= participants)
        .map((v): Row & { available_dates: string[] } => ({ ...v, ...ratingOf(db.reviews.filter((r) => r.venue_id === v.venue_id), 'place_rating'), available_dates: days.filter((d) => d > today && placeFree(v.venue_id, d)) }))
        .filter((v) => v.available_dates.length > 0)
        .sort((a, b2) => Number(a.cost_per_day) - Number(b2.cost_per_day));
      return json(201, { request_id: uuid(), participants, city, date_from: from, date_to: to, places });
    }
    return problem(404, 'Not Found', 'try GET /me/events or POST /me/room-requests');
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

  // ---- Reviews (G1) ----
  // A review rates an event; it also carries the event's place, so places can be rated and reviewed.
  if (path === '/reviews' && method === 'GET') {
    const ev = u.searchParams.get('event_id');
    const venue = u.searchParams.get('venue_id');
    return json(200, db.reviews.filter((r) => (!ev || r.event_id === ev) && (!venue || r.venue_id === venue)));
  }
  if (path === '/reviews' && method === 'POST') {
    // Body: { event_id, rating, place_rating, comment }. Only for a concluded event, one per person.
    const b = body as Row;
    const e = db.events.find((x) => x.event_id === b.event_id);
    if (!e) return problem(404, 'Not Found', 'event not found');
    if (!concluded(e)) return problem(409, 'Conflict', 'you can review an event once it has taken place');
    const rating = Number(b.rating);
    if (!(rating >= 1 && rating <= 5)) return problem(400, 'Bad Request', 'rating must be 1-5');
    const place = e.venue as Row | null;
    const placeRating = Number(b.place_rating);
    if (place && !(placeRating >= 1 && placeRating <= 5)) return problem(400, 'Bad Request', 'place_rating must be 1-5');
    if (db.reviews.some((r) => r.event_id === e.event_id && r.author_id === caller.id)) return problem(409, 'Conflict', 'you have already reviewed this event');
    const me = db.users.find((x) => x.user_id === caller.id);
    const r: Row = {
      review_id: uuid(), event_id: e.event_id, event_title: e.title, venue_id: place?.venue_id ?? null, venue_name: place?.name ?? null,
      author_id: caller.id, author_name: me ? `${me.name.split(' ')[0]} ${me.name.split(' ')[1]?.[0] ?? ''}.`.trim() : 'Anonymous',
      rating, place_rating: place ? placeRating : null, comment: String(b.comment ?? '').slice(0, 1000), created_at: new Date().toISOString(),
    };
    db.reviews.unshift(r);
    save(db);
    return json(201, r);
  }

  // ---- Venues (G5) ----
  // The places catalogue, with each place's average rating (G5 may read G1's "reviews" exchange).
  // Places have no owner: only admins add them.
  if (path === '/venues' && method === 'GET') {
    const city = (u.searchParams.get('city') ?? '').trim().toLowerCase();
    return json(200, db.venues
      .filter((v) => !city || String(v.city).toLowerCase() === city)
      .map((v) => ({ ...v, ...ratingOf(db.reviews.filter((r) => r.venue_id === v.venue_id), 'place_rating') })));
  }
  if (path === '/venues' && method === 'POST') {
    // As in G5's API: a venue manager submits a venue and becomes its owner. Admins have no say in Places.
    if (!has('venue-manager')) return problem(403, 'Forbidden', 'venue-manager role required');
    const b = body as Row;
    if (!isStr(b.name, 200)) return problem(400, 'Bad Request', 'name is required');
    if (!isStr(b.city, 100)) return problem(400, 'Bad Request', 'city is required');
    const capacity = Number(b.capacity);
    if (!Array.isArray(b.sections) && (!Number.isInteger(capacity) || capacity < 1)) return problem(400, 'Bad Request', 'capacity must be a whole number above 0');
    // Optional seating sections, each with its own ticket price later: [{ name, seats }].
    const sections = Array.isArray(b.sections)
      ? (b.sections as Row[]).filter((x) => isStr(x.name, 50) && Number(x.seats) > 0).map((x) => ({ name: String(x.name).trim(), seats: Math.floor(Number(x.seats)) }))
      : [];
    const v: Row = {
      venue_id: uuid(), name: b.name.trim(), city: b.city.trim(), kind: isStr(b.kind, 50) ? b.kind : 'other', rooms: Math.max(1, Number(b.rooms) || 1),
      capacity: sections.length ? sections.reduce((n, x) => n + x.seats, 0) : capacity, cost_per_day: Math.max(0, Number(b.cost_per_day) || 0), currency: 'EUR', status: 'active', manager_id: caller.id,
      ...(sections.length && { sections }),
    };
    db.venues.push(v);
    save(db);
    return json(201, v);
  }

  return problem(405, 'Method Not Allowed', `${method} ${path} is not supported by the demo backend`);
}
