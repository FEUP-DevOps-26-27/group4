// Local stand-in for the AWS HTTP API Gateway in lib/dcn-stack.ts.
// It copies the same routes, the JWT authorizer (issuer, audience, expiry, RS256 via JWKS)
// and the header mapping (strip client identity headers, set X-User-Id / X-User-Roles from the token).
// If you change the routes there, change them here too.
const http = require('http');
const { createRemoteJWKSet, jwtVerify } = require('jose');

const env = process.env;
const PORT = Number(env.PORT || 8080);
const USERS_URL = env.USERS_URL || 'http://users:3000';
const ISSUER = env.JWT_ISSUER; // public URL of this gateway, same value the Users service signs with
const AUDIENCE = env.JWT_AUDIENCE || 'dcn-event-platform';
if (!ISSUER) throw new Error('JWT_ISSUER is required');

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

// [method or ANY, exact path or prefix ("/x/*" also matches "/x"), upstream key, JWT required]
// Order does not matter: like API Gateway, exact method beats ANY and exact paths beat prefixes.
const routes = [
  ['POST', '/users/register', 'users', false],
  ['POST', '/users/login', 'users', false],
  ['GET', '/users', 'users', false], // ?email= lookup, X-Service-Key checked in the app
  ['GET', '/.well-known/openid-configuration', 'users', false],
  ['GET', '/.well-known/jwks.json', 'users', false],
  ['ANY', '/users/+', 'users', true], // {proxy+}: needs at least one segment, so /users itself is not matched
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
  res.writeHead(status, { 'content-type': 'application/json' });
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
    const route = matchRoute(req.method, url.pathname);
    if (!route) return reply(res, 404, 'Not Found');
    const [, , upKey, secured] = route;

    const headers = { ...req.headers };
    delete headers['x-user-id'];
    delete headers['x-user-roles'];
    delete headers['x-service-name'];
    delete headers.host;

    if (secured) {
      const claims = await authorize(req);
      if (!claims) return reply(res, 401, 'Unauthorized');
      headers['x-user-id'] = String(claims.sub);
      if (claims.roles !== undefined) headers['x-user-roles'] = String(claims.roles);
    }

    const base = upstream[upKey];
    if (!base) return reply(res, 503, `Service "${upKey}" is not running locally (set its URL in compose.yaml)`);

    const target = new URL(url.pathname + url.search, base);
    const upReq = http.request(target, { method: req.method, headers }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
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
