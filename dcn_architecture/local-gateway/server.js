// Local stand-in for the AWS HTTP API Gateway in lib/dcn-stack.ts.
// It copies the same routes, the JWT authorizer (issuer, audience, expiry, RS256 via JWKS)
// and the header mapping (strip client identity headers everywhere; set X-User-Id / X-User-Roles from the
// token only for the Users service, as other groups must read the user from the token itself).
// If you change the routes there, change them here too.
const http = require('http');
const https = require('https');
const { createRemoteJWKSet, jwtVerify } = require('jose');
const { randomUUID } = require('node:crypto');
const client = require('prom-client');
const { logPublisherFromEnv } = require('./log-publisher');

const env = process.env;
const PORT = Number(env.PORT || 8080);
const USERS_URL = env.USERS_URL || 'http://users:3000';
const ISSUER = env.JWT_ISSUER; // public URL of this gateway, same value the Users service signs with
const AUDIENCE = env.JWT_AUDIENCE || 'dcn-event-platform';
if (!ISSUER) throw new Error('JWT_ISSUER is required');

// Resilience: per-upstream timeout and circuit breaker.
const UPSTREAM_TIMEOUT_MS = Number(env.UPSTREAM_TIMEOUT_MS || 3000);
const CB_FAILURE_THRESHOLD = Number(env.CB_FAILURE_THRESHOLD || 3);
const CB_COOLDOWN_MS = Number(env.CB_COOLDOWN_MS || 15000);

// One breaker per upstream key: Map<upKey, { state, failures, openedAt, probing }>.
// `probing` marks that the single HALF_OPEN probe request is in flight.
const breakers = new Map();
function breaker(upKey) {
  let b = breakers.get(upKey);
  if (!b) {
    b = { state: 'CLOSED', failures: 0, openedAt: 0, probing: false };
    breakers.set(upKey, b);
  }
  return b;
}
function canRequest(upKey) {
  const b = breaker(upKey);
  if (b.state === 'CLOSED') return true;
  if (b.state === 'OPEN') {
    if (Date.now() - b.openedAt < CB_COOLDOWN_MS) return false;
    b.state = 'HALF_OPEN';
    b.probing = true;
    return true; // this request is the probe
  }
  return false; // HALF_OPEN: the probe is already in flight
}
function recordSuccess(upKey) {
  const b = breaker(upKey);
  b.state = 'CLOSED';
  b.failures = 0;
  b.probing = false;
}
function recordFailure(upKey) {
  const b = breaker(upKey);
  if (b.state === 'HALF_OPEN') {
    b.state = 'OPEN';
    b.openedAt = Date.now();
    b.probing = false;
    return;
  }
  b.failures += 1;
  if (b.state === 'CLOSED' && b.failures >= CB_FAILURE_THRESHOLD) {
    b.state = 'OPEN';
    b.openedAt = Date.now();
  }
}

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
  ['GET', '/users/metrics', 'users', false], // Prometheus metrics, public as on AWS
  ['ANY', '/users/+', 'users', true], // {proxy+}: needs at least one segment, so /users itself is not matched
  ['GET', '/admin/+', 'users', true], // admin tools; the Users service checks the caller is a current admin
  ['PATCH', '/admin/+', 'users', true],
  ['GET', '/events', 'g2', false], // public catalogue search
  ['GET', '/events/*', 'g2', false], // event details are public; G2 checks the token on its owner-only GETs
  ['GET', '/reviews/*', 'g1', false], // reviews and ratings are public to read; writes need a token
  ['GET', '/ratings/*', 'g1', false],
  ...[
    ['g2', ['events', 'promoters', 'me']],
    ['g1', ['reviews', 'ratings']],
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

// Structured logs: one JSON object per line on stdout (collected by Promtail and shipped to Loki). Warnings and
// errors also go to the shared broker (system.logs), where the Users service stores the whole system's logs;
// disabled unless AMQP_HOST is set (see log-publisher.js).
const logPublisher = logPublisherFromEnv(env, 'gateway');
function logJson(level, fields) {
  const record = { ts: new Date().toISOString(), level, service: 'gateway', ...fields };
  console.log(JSON.stringify(record));
  logPublisher.publish(record); // never throws
}

// API Gateway's own error bodies look like this.
// The message is also kept on the response so the request's log line can say why the gateway answered.
const reply = (res, status, message, extraHeaders = {}) => {
  if (!res.logError) res.logError = message;
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders, ...corsHeaders(res.req) });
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

// Observability: Prometheus metrics, scraped from GET /metrics.
// "route" is the matched route pattern (never the raw path, to keep label cardinality bounded).
const register = new client.Registry();
client.collectDefaultMetrics({ register });
const httpRequestsTotal = new client.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests handled by the gateway',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
});
const httpErrorsTotal = new client.Counter({
  name: 'http_errors_total',
  help: 'Total number of gateway responses with status >= 400',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
});
const httpRequestDurationSeconds = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Gateway HTTP request latency in seconds',
  labelNames: ['method', 'route'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [register],
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://gateway');

  // Before CORS, auth and routing; not counted in the HTTP metrics (the finish listener below is not registered).
  if (req.method === 'GET' && url.pathname === '/metrics') {
    try {
      const body = await register.metrics();
      res.writeHead(200, { 'content-type': register.contentType });
      return res.end(body);
    } catch (e) {
      console.error(e);
      res.writeHead(500);
      return res.end();
    }
  }

  // Correlation ID: reuse the caller's if it looks sane, else make one. It is sent to the upstream, returned to
  // the client (setHeader here covers every response: reply(), preflight and proxied ones) and logged.
  const incomingId = req.headers['x-correlation-id'];
  const correlationId = typeof incomingId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(incomingId)
    ? incomingId : randomUUID();
  res.setHeader('x-correlation-id', correlationId);

  const started = Date.now();
  let routeLabel = 'unmatched'; // set once the request is matched to a route
  let upstreamKey; // the upstream the route points to, once matched
  res.on('finish', () => {
    const durationMs = Date.now() - started;
    const status = res.statusCode;
    logJson(status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', {
      correlationId, method: req.method, path: url.pathname, upstream: upstreamKey, status, durationMs,
      error: res.logError, // set when the gateway itself rejected the request or the upstream failed
    });
    const labels = { method: req.method, route: routeLabel, status_code: String(res.statusCode) };
    httpRequestsTotal.inc(labels);
    if (res.statusCode >= 400) httpErrorsTotal.inc(labels);
    httpRequestDurationSeconds.observe({ method: req.method, route: routeLabel }, durationMs / 1000);
  });
  try {
    // CORS preflight is answered by the gateway itself, before routing and auth.
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
      const cors = corsHeaders(req);
      if (cors['access-control-allow-origin']) {
        Object.assign(cors, {
          'access-control-allow-methods': 'DELETE,GET,HEAD,OPTIONS,PATCH,POST,PUT',
          'access-control-allow-headers': 'authorization,content-type,idempotency-key',
          'access-control-max-age': '3600',
        });
      }
      res.writeHead(204, cors);
      return res.end();
    }

    const route = matchRoute(req.method, url.pathname);
    routeLabel = route ? route[1] : 'unmatched';
    if (route) upstreamKey = route[2];
    if (!route) return reply(res, 404, 'Not Found');
    const [routeMethod, routePath, upKey, secured] = route;
    if (!takeToken(`${routeMethod} ${routePath}`)) return reply(res, 429, 'Too Many Requests');

    const headers = { ...req.headers };
    delete headers['x-user-id'];
    delete headers['x-user-roles'];
    delete headers['x-service-name'];
    delete headers.host;
    headers['x-correlation-id'] = correlationId;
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

    if (!canRequest(upKey)) {
      return reply(res, 503, 'Circuit breaker open for upstream', { 'x-circuit-breaker': 'OPEN' });
    }

    // Like API Gateway: the base URL's own path is kept (base https://host/g5 + /venues/42 = https://host/g5/venues/42).
    const target = new URL(base.replace(/\/+$/, '') + url.pathname + url.search);
    const client = target.protocol === 'https:' ? https : http;
    // Each proxied request reports to the breaker exactly once (success or failure).
    let settled = false;
    let timedOut = false;
    const settle = (failed) => {
      if (settled) return;
      settled = true;
      if (failed) recordFailure(upKey); else recordSuccess(upKey);
    };
    const upReq = client.request(target, { method: req.method, headers, timeout: UPSTREAM_TIMEOUT_MS }, (upRes) => {
      settle(upRes.statusCode >= 500);
      if (upRes.statusCode >= 500) res.logError = `upstream responded ${upRes.statusCode}`;
      const outHeaders = Object.fromEntries(
        Object.entries(upRes.headers).filter(([k]) => !k.startsWith('access-control-') && k !== 'x-correlation-id'),
      );
      res.writeHead(upRes.statusCode, { ...outHeaders, ...corsHeaders(req) });
      upRes.pipe(res);
    });
    upReq.on('timeout', () => {
      timedOut = true;
      upReq.destroy(new Error('Upstream timeout'));
    });
    upReq.on('error', (e) => {
      console.error(`Upstream ${upKey} error: ${e.message}`);
      settle(true);
      res.logError = timedOut ? 'Upstream timeout' : e.message;
      if (!res.headersSent) {
        if (timedOut) reply(res, 504, 'Gateway Timeout');
        else reply(res, 503, 'Service Unavailable');
      } else res.destroy();
    });
    req.pipe(upReq);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) reply(res, 500, 'Internal Server Error');
  }
});

// Started only when run (node server.js); test/ loads this file for the route table without a server.
if (require.main === module) {
  server.listen(PORT, () => console.log(`Local API gateway on :${PORT} (issuer ${ISSUER})`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
}

module.exports = { routes, matchRoute };
