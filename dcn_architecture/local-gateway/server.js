// Local stand-in for the AWS HTTP API Gateway in lib/dcn-stack.ts.
// It copies the same routes, the JWT authorizer (issuer, audience, expiry, RS256 via JWKS)
// and the header mapping (strip client identity headers everywhere; set X-User-Id / X-User-Roles from the
// token only for the Users service, as other groups must read the user from the token itself).
// If you change the routes there, change them here too.
const http = require('http');
const https = require('https');
const { createRemoteJWKSet, jwtVerify } = require('jose');

const env = process.env;
const PORT = Number(env.PORT || 8080);
const USERS_URL = env.USERS_URL || 'http://users:3000';
const ISSUER = env.JWT_ISSUER; // public URL of this gateway, same value the Users service signs with
const AUDIENCE = env.JWT_AUDIENCE || 'dcn-event-platform';
if (!ISSUER) throw new Error('JWT_ISSUER is required');

// Same list as "frontendOrigins" in cdk.json.
const ALLOWED_ORIGINS = (env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

// Per-route throttling: [requests per second, burst]. Totals for all callers, like API Gateway.
// Keep in sync with routeSettings in lib/dcn-stack.ts.
const ROUTE_LIMITS = {
  'POST /users/register': [2, 10],
  'POST /users/login': [5, 15],
};
const buckets = new Map();
function takeToken(routeKey) {
  const limit = ROUTE_LIMITS[routeKey];
  if (!limit) return true;
  const [rate, burst] = limit;
  const now = Date.now() / 1000;
  const b = buckets.get(routeKey) || { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + (now - b.at) * rate);
  b.at = now;
  buckets.set(routeKey, b);
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

// CORS like the HTTP API's corsPreflight: allowed origins get the headers, everyone else gets none,
// and CORS headers sent by the services are ignored.
function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return {};
  return { 'access-control-allow-origin': origin, vary: 'origin' };
}

// Fetched from the Users service on the internal network, cached and refreshed on unknown kid.
const jwks = createRemoteJWKSet(new URL(`${USERS_URL}/.well-known/jwks.json`));

// Other groups' services. Unset = not running locally (503).
const upstream = {
  users: USERS_URL,
  g1: env.G1_URL,
  g2: env.G2_URL,
  g3Ticketing: env.G3_TICKETING_URL,
  g3Billing: env.G3_BILLING_URL,
  g5: env.G5_URL,
};
const UPSTREAM_ENV = {
  users: 'USERS_URL', g1: 'G1_URL', g2: 'G2_URL', g3Ticketing: 'G3_TICKETING_URL', g3Billing: 'G3_BILLING_URL', g5: 'G5_URL',
};

// [method or ANY, exact path or prefix ("/x/*" also matches "/x"), upstream key, JWT required]
// Order does not matter: like API Gateway, exact method beats ANY and exact paths beat prefixes.
const routes = [
  ['POST', '/users/register', 'users', false],
  ['POST', '/users/login', 'users', false],
  ['GET', '/users', 'users', false], // ?email= lookup, X-Service-Key checked in the app
  ['GET', '/.well-known/openid-configuration', 'users', false],
  ['GET', '/.well-known/jwks.json', 'users', false],
  ['ANY', '/users/+', 'users', true], // {proxy+}: needs at least one segment, so /users itself is not matched
  ['GET', '/admin/+', 'users', true], // admin tools; the Users service checks the caller is a current admin
  ['PATCH', '/admin/+', 'users', true],
  ['GET', '/events', 'g2', false], // public catalogue search
  ...[
    ['g2', ['events', 'promoters', 'me']],
    ['g1', ['reviews']],
    ['g5', ['venues']],
    ['g3Ticketing', ['reservations', 'tickets', 'ticketing']],
    ['g3Billing', ['payments', 'invoices', 'venue-charges']],
  ].flatMap(([up, prefixes]) => prefixes.map((p) => ['ANY', `/${p}/*`, up, true])),
];

function matchRoute(method, path) {
  const score = ([m, p]) => {
    let s;
    if (p.endsWith('/+')) s = path.startsWith(p.slice(0, -1)) && path.length > p.length - 1 ? 1 : 0;
    else if (p.endsWith('/*')) s = path === p.slice(0, -2) || path.startsWith(p.slice(0, -1)) ? 1 : 0;
    else s = path === p ? 3 : 0;
    if (!s) return 0;
    if (m === method) return s + 1;
    return m === 'ANY' ? s : 0;
  };
  let best;
  let bestScore = 0;
  for (const r of routes) {
    const sc = score(r);
    if (sc > bestScore) [best, bestScore] = [r, sc];
  }
  return best;
}

// API Gateway's own error bodies look like this.
const reply = (res, status, message) => {
  res.writeHead(status, { 'content-type': 'application/json', ...corsHeaders(res.req) });
  res.end(JSON.stringify({ message }));
};

async function authorize(req) {
  const h = req.headers.authorization || '';
  const token = h.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['RS256'] });
    return payload;
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url, 'http://gateway');
  res.on('finish', () => console.log(`${req.method} ${url.pathname} -> ${res.statusCode} (${Date.now() - started} ms)`));
  try {
    // CORS preflight is answered by the gateway itself, before routing and auth.
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
      const cors = corsHeaders(req);
      if (cors['access-control-allow-origin']) {
        Object.assign(cors, {
          'access-control-allow-methods': 'DELETE,GET,HEAD,OPTIONS,PATCH,POST,PUT',
          'access-control-allow-headers': 'authorization,content-type',
          'access-control-max-age': '3600',
        });
      }
      res.writeHead(204, cors);
      return res.end();
    }

    const route = matchRoute(req.method, url.pathname);
    if (!route) return reply(res, 404, 'Not Found');
    const [routeMethod, routePath, upKey, secured] = route;
    if (!takeToken(`${routeMethod} ${routePath}`)) return reply(res, 429, 'Too Many Requests');

    const headers = { ...req.headers };
    delete headers['x-user-id'];
    delete headers['x-user-roles'];
    delete headers['x-service-name'];
    delete headers.host;
    // The Users service reads the client IP from here (per-IP signup limit); never trust the client's value.
    headers['x-forwarded-for'] = req.socket.remoteAddress || '';

    if (secured) {
      const claims = await authorize(req);
      if (!claims) return reply(res, 401, 'Unauthorized');
      // Only the Users service gets identity headers. Other groups get the token (Authorization) only.
      if (upKey === 'users') {
        headers['x-user-id'] = String(claims.sub);
        if (claims.roles !== undefined) headers['x-user-roles'] = String(claims.roles);
      }
    }

    const base = upstream[upKey];
    if (!base) return reply(res, 503, `Service "${upKey}" is not running locally: start it with ${UPSTREAM_ENV[upKey]} set to its URL`);

    // Like API Gateway: the base URL's own path is kept (base https://host/g5 + /venues/42 = https://host/g5/venues/42).
    const target = new URL(base.replace(/\/+$/, '') + url.pathname + url.search);
    const client = target.protocol === 'https:' ? https : http;
    const upReq = client.request(target, { method: req.method, headers }, (upRes) => {
      const outHeaders = Object.fromEntries(
        Object.entries(upRes.headers).filter(([k]) => !k.startsWith('access-control-')),
      );
      res.writeHead(upRes.statusCode, { ...outHeaders, ...corsHeaders(req) });
      upRes.pipe(res);
    });
    upReq.on('error', (e) => {
      console.error(`Upstream ${upKey} error: ${e.message}`);
      if (!res.headersSent) reply(res, 503, 'Service Unavailable');
      else res.destroy();
    });
    req.pipe(upReq);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) reply(res, 500, 'Internal Server Error');
  }
});

server.listen(PORT, () => console.log(`Local API gateway on :${PORT} (issuer ${ISSUER})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
