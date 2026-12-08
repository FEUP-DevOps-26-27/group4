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

const KEY = 'dcn-mock-db-v1';
const ISSUER = 'https://demo.gateway.local';
const ALLOWED_ROLES = ['client', 'promoter', 'venue-manager', 'admin'];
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
const daysFromNow = (d: number, hour = 20) => {
  const t = new Date();
  t.setDate(t.getDate() + d);
  t.setHours(hour, 0, 0, 0);
  return t.toISOString();
};

async function seed(): Promise<Db> {
  const mk = async (name: string, email: string, password: string, roles: string[]): Promise<MockUser> => ({
    user_id: uuid(), name, email, password_hash: await sha256(password), roles, disabled: false,
  });
  const [client, promoter, venueMgr, admin] = await Promise.all([
    mk('Alex Client', DEMO_ACCOUNTS[0].email, DEMO_ACCOUNTS[0].password, ['client']),
    mk('Pat Promoter', DEMO_ACCOUNTS[1].email, DEMO_ACCOUNTS[1].password, ['client', 'promoter']),
    mk('Vic Venues', DEMO_ACCOUNTS[2].email, DEMO_ACCOUNTS[2].password, ['client', 'venue-manager']),
    mk('Ada Admin', DEMO_ACCOUNTS[3].email, DEMO_ACCOUNTS[3].password, ['client', 'admin']),
  ]);
  const venues: Row[] = [
    { venue_id: uuid(), name: 'Coliseu do Porto', city: 'Porto', capacity: 3000, manager_id: venueMgr.user_id, status: 'active' },
    { venue_id: uuid(), name: 'Casa da Música', city: 'Porto', capacity: 1238, manager_id: venueMgr.user_id, status: 'active' },
    { venue_id: uuid(), name: 'MEO Arena', city: 'Lisboa', capacity: 20000, manager_id: venueMgr.user_id, status: 'active' },
    { venue_id: uuid(), name: 'Teatro Rivoli', city: 'Porto', capacity: 880, manager_id: venueMgr.user_id, status: 'maintenance' },
  ];
  const ev = (title: string, category: string, v: number, days: number, price: number, cap: number, left: number, description: string): Row => ({
    event_id: uuid(), title, category, description,
    starts_at: daysFromNow(days), venue: { venue_id: venues[v].venue_id, name: venues[v].name, city: venues[v].city },
    price_from: price, currency: 'EUR', capacity: cap, tickets_left: left,
    status: left === 0 ? 'sold_out' : 'on_sale', promoter_id: promoter.user_id,
  });
  const events = [
    ev('Northern Lights Orchestra', 'Classical', 1, 6, 28, 1238, 412, 'An evening of Nordic symphonic works, from Sibelius to Grieg, performed by a 70-piece orchestra.'),
    ev('Midnight Circuit', 'Electronic', 2, 12, 45, 20000, 6400, 'Four DJs, one stage and a light show built for the arena. Doors open at 21:00.'),
    ev('Fado ao Vivo', 'Fado', 3, 3, 22, 880, 0, 'Traditional fado with guitarra portuguesa, in an intimate theatre setting.'),
    ev('Indie Weekender — Day 1', 'Indie', 0, 20, 35, 3000, 1730, 'Six bands across one long night. The first of two festival days.'),
    ev('Comedy Night: Unscripted', 'Comedy', 3, 9, 18, 880, 96, 'Improvised stand-up built from audience suggestions. Strictly 16+.'),
    ev('Jazz at the Hall', 'Jazz', 1, 27, 30, 1238, 640, 'A trio and a big band share the bill for an evening of standards and new work.'),
    ev('Rock the Coliseu', 'Rock', 0, 41, 40, 3000, 2210, 'Three decades of Portuguese rock, played by the people who wrote it.'),
    ev('Tech Summit Keynotes', 'Conference', 2, 55, 120, 20000, 15200, 'A day of keynotes on distributed systems, cloud and AI.'),
  ];
  const reviews: Row[] = [
    { review_id: uuid(), event_id: events[2].event_id, event_title: events[2].title, author_id: client.user_id, author_name: 'Alex C.', rating: 5, comment: 'Goosebumps from start to finish.', created_at: daysFromNow(-30, 12) },
    { review_id: uuid(), event_id: events[0].event_id, event_title: events[0].title, author_id: venueMgr.user_id, author_name: 'Vic V.', rating: 4, comment: 'Beautiful acoustics, slightly long intermission.', created_at: daysFromNow(-12, 12) },
  ];
  const venueCharges: Row[] = [
    { charge_id: uuid(), venue_id: venues[0].venue_id, venue_name: venues[0].name, description: 'Hall rental — Indie Weekender', amount: 4200, currency: 'EUR', status: 'pending', due_date: daysFromNow(14, 0) },
    { charge_id: uuid(), venue_id: venues[1].venue_id, venue_name: venues[1].name, description: 'Sound engineering — Orchestra', amount: 1800, currency: 'EUR', status: 'paid', due_date: daysFromNow(-3, 0) },
  ];
  return {
    users: [client, promoter, venueMgr, admin], events, venues, reviews, venueCharges,
    reservations: [], tickets: [], invoices: [], payments: [],
  };
}

let dbPromise: Promise<Db> | null = null;
function getDb(): Promise<Db> {
  dbPromise ??= (async () => {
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

/** For the Admin page hint only: the demo has no list-users endpoint either, mirroring the real API. */
export async function mockDirectory() {
  const db = await getDb();
  return db.users.map((u) => ({ user_id: u.user_id, name: u.name, email: u.email, roles: u.roles }));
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
    const user: MockUser = {
      user_id: uuid(), name: name.trim(), email: email.trim(), password_hash: await sha256(password), roles: ['client'], disabled: false,
    };
    db.users.push(user);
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
    if (!user || !ok || user.disabled) return problem(401, 'Unauthorized', 'invalid credentials');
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
      .filter((e) => !q || JSON.stringify(e).toLowerCase().includes(q))
      .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
    return json(200, list);
  }
  if (path === '/bookings' || path.startsWith('/bookings/') || path === '/internal' || path.startsWith('/internal/')) {
    return gatewayNotFound();
  }

  // ---- Everything below sits behind the JWT authorizer ----
  const known = ['users', 'events', 'promoters', 'me', 'reviews', 'venues', 'reservations', 'tickets', 'ticketing', 'payments', 'invoices', 'venue-charges'];
  if (!known.includes(seg[0] ?? '')) return gatewayNotFound();
  const caller = authenticate(req);
  if (!caller) return gatewayUnauthorized();
  const has = (r: string) => caller.roles.includes(r);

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
      if (typeof name === 'string') user.name = name.trim();
      if (typeof email === 'string') user.email = email.trim();
      save(db);
      return json(200, publicUser(user));
    }
    if (seg.length === 3 && seg[2] === 'roles' && method === 'PATCH') {
      if (!has('admin')) return problem(403, 'Forbidden', 'admin role required');
      const roles = (body as { roles?: unknown }).roles;
      if (!Array.isArray(roles) || roles.length === 0 || !roles.every((r) => ALLOWED_ROLES.includes(r))) {
        return problem(400, 'Bad Request', `roles must be a non-empty subset of ${ALLOWED_ROLES.join(', ')}`);
      }
      const user = UUID_RE.test(id) ? db.users.find((x) => x.user_id === id) : undefined;
      if (!user) return problem(404, 'Not Found', 'user not found');
      user.roles = [...new Set(roles as string[])];
      save(db);
      return json(200, publicUser(user));
    }
    return problem(404, 'Not Found', 'no such route');
  }

  // ---- Events (G2) ----
  if (seg[0] === 'events') {
    if (seg.length === 1 && method === 'POST') {
      if (!has('promoter') && !has('admin')) return problem(403, 'Forbidden', 'promoter role required');
      const b = body as Row;
      if (!isStr(b.title, 200)) return problem(400, 'Bad Request', 'title is required');
      if (typeof b.starts_at !== 'string' || isNaN(Date.parse(b.starts_at))) return problem(400, 'Bad Request', 'starts_at must be an ISO date');
      const venue = db.venues.find((v) => v.venue_id === b.venue_id);
      const cap = Number(b.capacity) || Number(venue?.capacity) || 100;
      const e: Row = {
        event_id: uuid(), title: b.title, category: b.category || 'Other', description: b.description || '',
        starts_at: new Date(b.starts_at).toISOString(),
        venue: venue ? { venue_id: venue.venue_id, name: venue.name, city: venue.city } : null,
        price_from: Number(b.price_from) || 0, currency: 'EUR', capacity: cap, tickets_left: cap, status: 'on_sale', promoter_id: caller.id,
      };
      db.events.push(e);
      save(db);
      return json(201, e);
    }
    const e = db.events.find((x) => x.event_id === seg[1]);
    if (!e) return problem(404, 'Not Found', 'event not found');
    if (seg.length === 2 && method === 'GET') return json(200, e);
    if (seg.length === 2 && method === 'DELETE') {
      if (e.promoter_id !== caller.id && !has('admin')) return problem(403, 'Forbidden', 'not the event promoter');
      e.status = 'cancelled';
      save(db);
      return json(200, e);
    }
    return problem(405, 'Method Not Allowed', `${method} not supported here`);
  }
  if (seg[0] === 'me') {
    if (path === '/me/events' && method === 'GET') return json(200, db.events.filter((e) => e.promoter_id === caller.id));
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
    const b = body as Row;
    const e = db.events.find((x) => x.event_id === b.event_id);
    if (!e) return problem(404, 'Not Found', 'event not found');
    const qty = Math.max(1, Math.min(10, Number(b.quantity) || 1));
    if (e.status === 'cancelled') return problem(409, 'Conflict', 'event was cancelled');
    if (Number(e.tickets_left) < qty) return problem(409, 'Conflict', 'not enough tickets left');
    e.tickets_left = Number(e.tickets_left) - qty;
    if (e.tickets_left === 0) e.status = 'sold_out';
    const total = qty * Number(e.price_from);
    const r: Row = {
      reservation_id: uuid(), event_id: e.event_id, event_title: e.title, starts_at: e.starts_at,
      quantity: qty, total, currency: 'EUR', status: 'confirmed', created_at: new Date().toISOString(), user_id: caller.id,
    };
    db.reservations.push(r);
    for (let i = 0; i < qty; i++) {
      db.tickets.push({
        ticket_id: uuid(), reservation_id: r.reservation_id, event_title: e.title, starts_at: e.starts_at,
        seat: `GA-${Math.floor(Math.random() * 900 + 100)}`, status: 'valid', user_id: caller.id,
      });
    }
    db.invoices.push({
      invoice_id: uuid(), reservation_id: r.reservation_id, description: `${qty} × ${e.title}`,
      amount: total, currency: 'EUR', status: 'due', issued_at: new Date().toISOString(), user_id: caller.id,
    });
    save(db);
    return json(201, r);
  }
  if (path === '/tickets' && method === 'GET') return json(200, db.tickets.filter((t) => t.user_id === caller.id));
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
    if (!has('venue-manager') && !has('admin')) return problem(403, 'Forbidden', 'venue-manager role required');
    return json(200, db.venueCharges);
  }

  // ---- Reviews (G1) ----
  if (path === '/reviews' && method === 'GET') {
    const ev = u.searchParams.get('event_id');
    return json(200, db.reviews.filter((r) => !ev || r.event_id === ev));
  }
  if (path === '/reviews' && method === 'POST') {
    const b = body as Row;
    const e = db.events.find((x) => x.event_id === b.event_id);
    if (!e) return problem(404, 'Not Found', 'event not found');
    const rating = Number(b.rating);
    if (!(rating >= 1 && rating <= 5)) return problem(400, 'Bad Request', 'rating must be 1-5');
    const me = db.users.find((x) => x.user_id === caller.id);
    const r: Row = {
      review_id: uuid(), event_id: e.event_id, event_title: e.title, author_id: caller.id,
      author_name: me ? `${me.name.split(' ')[0]} ${me.name.split(' ')[1]?.[0] ?? ''}.`.trim() : 'Anonymous',
      rating, comment: String(b.comment ?? '').slice(0, 1000), created_at: new Date().toISOString(),
    };
    db.reviews.unshift(r);
    save(db);
    return json(201, r);
  }

  // ---- Venues (G5) ----
  if (path === '/venues' && method === 'GET') return json(200, db.venues);
  if (path === '/venues' && method === 'POST') {
    if (!has('venue-manager') && !has('admin')) return problem(403, 'Forbidden', 'venue-manager role required');
    const b = body as Row;
    if (!isStr(b.name, 200)) return problem(400, 'Bad Request', 'name is required');
    const v: Row = { venue_id: uuid(), name: b.name, city: b.city || '', capacity: Number(b.capacity) || 0, manager_id: caller.id, status: 'active' };
    db.venues.push(v);
    save(db);
    return json(201, v);
  }

  return problem(405, 'Method Not Allowed', `${method} ${path} is not supported by the demo backend`);
}
