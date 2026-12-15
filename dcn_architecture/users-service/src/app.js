const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { env, secrets, db, audit, auditBestEffort, transaction, ROLES, normalizeRoles } = require('./lib');
const { metricsMiddleware, metricsHandler } = require('./metrics');
const { logPublisherFromEnv } = require('./log-publisher');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10); // equalises login timing for unknown emails



const app = express();
app.disable('x-powered-by');
// Warnings and errors also go to the shared broker (system.logs). The local Users container reads them back,
// with every other service's, into the activity log (log-consumer.js). Disabled unless AMQP_HOST is set.
app.locals.logPublisher = logPublisherFromEnv(process.env, 'users-service');

// Correlation ID + structured request log (one JSON line on stdout per request, collected by Promtail -> Loki).
// The ID comes from the gateway's X-Correlation-ID header, or is generated when the service is called directly.
// Metrics scrapes are skipped, like in metricsMiddleware.
app.use((req, res, next) => {
  if (req.path === '/metrics' || req.path === '/users/metrics') return next();
  const incoming = req.get('x-correlation-id');
  const correlationId = incoming && /^[A-Za-z0-9._-]{1,128}$/.test(incoming) ? incoming : crypto.randomUUID();
  res.setHeader('x-correlation-id', correlationId);
  const started = Date.now();
  res.on('finish', () => {
    const status = res.statusCode;
    const record = {
      ts: new Date().toISOString(),
      level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
      service: 'users-service',
      correlationId,
      method: req.method,
      path: req.path,
      status,
      durationMs: Date.now() - started,
      error: res.locals.logError, // set by the error handler below for unexpected errors
    };
    console.log(JSON.stringify(record));
    try {
      req.app.locals.logPublisher.publish(record);
    } catch {
      // A log that cannot be sent must never affect the request.
    }
  });
  return next();
});
app.use(metricsMiddleware);
app.use(express.json({ limit: '100kb' }));

const problem = (res, status, title, detail) =>
  res.status(status).type('application/problem+json').json({ type: 'about:blank', title, status, detail });
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const publicUser = (r) => ({ user_id: r.user_id, name: r.name, email: r.email, roles: r.roles });
// What admins see in the directory. Never includes the password hash.
const adminUser = (r) => ({ ...publicUser(r), disabled: r.disabled, created_at: r.created_at, updated_at: r.updated_at });
const sameRoles = (a, b) => a.length === b.length && a.every((r) => b.includes(r));
const isStr = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

// ---- Identity ----
// X-User-Id / X-User-Roles are trusted ONLY when the request came through API Gateway.
// The Lambda Function URL is public, so identity headers from it are ignored.
// TRUST_IDENTITY_HEADERS=true is for local runs only, where the service is reachable
// exclusively through the local gateway (compose.yaml). Never set it on the Lambda.
const trustAllHeaders = env.TRUST_IDENTITY_HEADERS === 'true';
app.use((req, _res, next) => {
  const ev = req.apiGateway && req.apiGateway.event;
  const domain = String((ev && ev.requestContext && ev.requestContext.domainName) || '');
  // ACT_AS_FUNCTION_URL=true: the local "users-direct" container stands in for the Function URL (compose.yaml).
  req.viaFunctionUrl = env.ACT_AS_FUNCTION_URL === 'true' || domain.includes('.lambda-url.');
  const viaGateway = trustAllHeaders || (Boolean(ev) && !req.viaFunctionUrl);
  req.callerId = viaGateway ? req.get('x-user-id') : undefined;
  const roles = viaGateway ? req.get('x-user-roles') : '';
  req.callerRoles = roles ? roles.split(',').map((s) => s.trim()).filter(Boolean) : [];
  next();
});

// ---- Abuse protection for register / login ----
// Browsers always send Origin on these POSTs and scripts on a web page cannot fake it, so another
// website's frontend cannot use our login. Requests without Origin (curl, other servers) are allowed:
// they could set any Origin they like, so requiring one would add nothing. Rate limits cover those.
const allowedOrigins = (env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
if (allowedOrigins.length === 0) console.warn('ALLOWED_ORIGINS is empty: every browser origin is refused on register/login');

const authEntry = (req, res, next) => {
  // The Function URL is for service-to-service lookups only. Serving login/register there would
  // bypass the gateway's per-route rate limits.
  if (req.viaFunctionUrl) return problem(res, 404, 'Not Found', 'no such route');
  const origin = req.get('origin');
  if (origin !== undefined && !allowedOrigins.includes(origin)) {
    return problem(res, 403, 'Forbidden', 'this origin is not allowed to use the login service');
  }
  return next();
};

// Accounts created per client IP address within a sliding window (rows are deleted after a day).
const SIGNUP_LIMIT = Number(env.SIGNUP_LIMIT_PER_IP || 5);
const SIGNUP_WINDOW_MIN = Number(env.SIGNUP_WINDOW_MINUTES || 60);

// On AWS the gateway (or Function URL) reports the caller's IP in the event and it cannot be spoofed.
// Locally the gateway overwrites X-Forwarded-For with the socket address.
function clientIp(req) {
  const ev = req.apiGateway && req.apiGateway.event;
  const ip = ev && ev.requestContext && ev.requestContext.http && ev.requestContext.http.sourceIp;
  if (ip) return ip;
  if (trustAllHeaders && req.get('x-forwarded-for')) return req.get('x-forwarded-for').split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

async function isInternal(req) {
  const key = req.get('x-service-key');
  if (!key) return false;
  const { serviceKey } = await secrets();
  const a = Buffer.from(key);
  const b = Buffer.from(serviceKey);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- Key routes (no DB access, so a paused Aurora cannot break the authorizer) ----
app.get('/.well-known/openid-configuration', (_req, res) => {
  res.json({
    issuer: env.JWT_ISSUER,
    jwks_uri: `${env.JWT_ISSUER}/.well-known/jwks.json`,
    response_types_supported: ['id_token'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
  });
});
app.get('/.well-known/jwks.json', wrap(async (_req, res) => res.json((await secrets()).jwks)));

// ---- registerUser ----
app.post('/users/register', authEntry, wrap(async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!isStr(name, 200)) return problem(res, 400, 'Bad Request', 'name is required');
  if (!isStr(email, 254) || !EMAIL_RE.test(email)) return problem(res, 400, 'Bad Request', 'valid email is required');
  if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 72) {
    return problem(res, 400, 'Bad Request', 'password must be 8-72 bytes');
  }
  const pool = await db();
  const ip = clientIp(req);
  await pool.query(`DELETE FROM signups WHERE created_at < now() - interval '1 day'`);
  const { rows: [recent] } = await pool.query(
    `SELECT count(*)::int AS n,
            ceil(extract(epoch FROM min(created_at) + make_interval(mins => $2) - now()))::int AS retry_after
     FROM signups WHERE ip = $1 AND created_at > now() - make_interval(mins => $2)`,
    [ip, SIGNUP_WINDOW_MIN],
  );
  if (recent.n >= SIGNUP_LIMIT) {
    res.set('Retry-After', String(Math.max(1, recent.retry_after || 60)));
    return problem(res, 429, 'Too Many Requests', 'too many accounts created from this network; try again later');
  }
  const hash = await bcrypt.hash(password, 10);
  try {
    // One statement: the signup is only counted if the account was really created.
    const { rows } = await pool.query(
      `WITH u AS (
         INSERT INTO users (user_id, name, email, password_hash, roles)
         VALUES ($1, $2, $3, $4, ARRAY['client']) RETURNING *
       ), s AS (INSERT INTO signups (ip) SELECT $5 FROM u)
       SELECT * FROM u`,
      [crypto.randomUUID(), name.trim(), email.trim(), hash, ip],
    );
    await auditBestEffort(pool, { action: 'auth.register', actor: rows[0], target: rows[0], ip });
    res.status(201).location(`/users/${rows[0].user_id}`).json(publicUser(rows[0]));
  } catch (e) {
    if (e.code === '23505') return problem(res, 409, 'Conflict', 'email already registered');
    throw e;
  }
}));

// ---- authenticateUser ----
app.post('/users/login', authEntry, wrap(async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return problem(res, 400, 'Bad Request', 'email and password are required');
  }
  const pool = await db();
  const { rows } = await pool.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email.trim()]);
  const user = rows[0];
  const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok || user.disabled) {
    // The reason is for admins only; the caller always gets the same answer.
    const reason = !user ? 'unknown_email' : !ok ? 'bad_password' : 'account_disabled';
    await auditBestEffort(pool, {
      action: 'auth.login_failed', target: user ?? { email: email.trim().slice(0, 254) }, ip: clientIp(req), details: { reason },
    });
    return problem(res, 401, 'Unauthorized', 'invalid credentials');
  }
  await auditBestEffort(pool, { action: 'auth.login', actor: user, target: user, ip: clientIp(req) });

  const { privateKeyPem, kid } = await secrets();
  const expiresIn = env.JWT_EXPIRES_IN || '1h';
  const token = jwt.sign({ roles: user.roles.join(',') }, privateKeyPem, {
    algorithm: 'RS256',
    keyid: kid,
    subject: user.user_id,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    expiresIn,
  });
  res.json({ access_token: token, token_type: 'Bearer', expires_in: 3600 });
}));

// ---- getUserByEmail (internal) ----
app.get('/users', wrap(async (req, res) => {
  if (!(await isInternal(req))) return problem(res, 401, 'Unauthorized', 'service key required');
  const email = req.query.email;
  if (typeof email !== 'string' || !email) return problem(res, 400, 'Bad Request', 'email query parameter required');
  const pool = await db();
  const { rows } = await pool.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
  if (!rows[0]) return problem(res, 404, 'Not Found', 'user not found');
  res.json(publicUser(rows[0]));
}));
const serveMetrics = wrap(async (req, res) => {
  if (req.viaFunctionUrl && !(await isInternal(req))) {
    return problem(res, 404, 'Not Found', 'no such route');
  }
  return metricsHandler(req, res);
});

app.get('/metrics', serveMetrics);
app.get('/users/metrics', serveMetrics);
// ---- getUserProfile (owner or internal) ----
app.get('/users/:id', wrap(async (req, res) => {
  const { id } = req.params;
  const internal = await isInternal(req);
  if (!internal && !req.callerId) return problem(res, 401, 'Unauthorized', 'authentication required');
  if (!internal && req.callerId !== id) return problem(res, 403, 'Forbidden', 'not the account owner');
  if (!UUID_RE.test(id)) return problem(res, 404, 'Not Found', 'user not found');
  const pool = await db();
  const { rows } = await pool.query('SELECT * FROM users WHERE user_id = $1', [id]);
  if (!rows[0]) return problem(res, 404, 'Not Found', 'user not found');
  res.json(publicUser(rows[0]));
}));



// ---- updateUserProfile (owner) ----
app.patch('/users/:id', wrap(async (req, res) => {
  const { id } = req.params;
  if (!req.callerId) return problem(res, 401, 'Unauthorized', 'authentication required');
  if (req.callerId !== id) return problem(res, 403, 'Forbidden', 'not the account owner');
  const { name, email } = req.body || {};
  if (name === undefined && email === undefined) return problem(res, 400, 'Bad Request', 'name or email required');
  if (name !== undefined && !isStr(name, 200)) return problem(res, 400, 'Bad Request', 'invalid name');
  if (email !== undefined && (!isStr(email, 254) || !EMAIL_RE.test(email))) {
    return problem(res, 400, 'Bad Request', 'invalid email');
  }
  const pool = await db();
  try {
    // Joining the row to itself returns the values from before the update, for the audit log.
    const { rows } = await pool.query(
      `UPDATE users u SET name = COALESCE($2, u.name), email = COALESCE($3, u.email), updated_at = now()
       FROM users old WHERE u.user_id = $1 AND old.user_id = u.user_id AND NOT u.disabled
       RETURNING u.*, old.name AS old_name, old.email AS old_email`,
      [id, name === undefined ? null : name.trim(), email === undefined ? null : email.trim()],
    );
    if (!rows[0]) return problem(res, 404, 'Not Found', 'user not found');
    const u = rows[0];
    const changes = {};
    if (u.name !== u.old_name) changes.name = { before: u.old_name, after: u.name };
    if (u.email !== u.old_email) changes.email = { before: u.old_email, after: u.email };
    if (Object.keys(changes).length) {
      await auditBestEffort(pool, { action: 'account.updated', actor: u, target: u, ip: clientIp(req), details: changes });
    }
    res.json(publicUser(u));
  } catch (e) {
    if (e.code === '23505') return problem(res, 409, 'Conflict', 'email already registered');
    throw e;
  }
}));

// ---- Admin ----
// Admin routes check the caller's CURRENT account in the database, not only the token: a token keeps
// its roles for up to an hour, so an admin who was demoted or suspended must lose access at once.
// The token must also carry "admin": someone promoted since signing in has to sign in again.
const requireAdmin = (req, res, next) => (async () => {
  if (!req.callerId) return problem(res, 401, 'Unauthorized', 'authentication required');
  const denied = () => problem(res, 403, 'Forbidden', 'admin role required');
  if (!req.callerRoles.includes('admin') || !UUID_RE.test(req.callerId)) return denied();
  const pool = await db();
  const { rows } = await pool.query('SELECT * FROM users WHERE user_id = $1', [req.callerId]);
  const me = rows[0];
  if (!me || me.disabled || !me.roles.includes('admin')) return denied();
  req.admin = me;
  return next();
})().catch(next);

/**
 * Locks every active admin account (in a fixed order, so concurrent calls cannot deadlock) and returns
 * their ids. Used before anything that could remove an admin, so two admins demoting each other at the
 * same moment cannot leave the platform with none.
 */
async function lockActiveAdmins(c) {
  const { rows } = await c.query(
    `SELECT user_id FROM users WHERE 'admin' = ANY(roles) AND NOT disabled ORDER BY user_id FOR UPDATE`,
  );
  return rows.map((r) => r.user_id);
}

// ---- updateUserRoles (admin) ----
// Body: { roles: [...] }, the account's complete role list. "client" is always kept.
app.patch('/users/:id/roles', requireAdmin, wrap(async (req, res) => {
  const { id } = req.params;
  const { roles } = req.body || {};
  if (!Array.isArray(roles) || !roles.every((r) => typeof r === 'string' && ROLES.includes(r))) {
    return problem(res, 400, 'Bad Request', `roles must be a list of: ${ROLES.join(', ')}`);
  }
  if (!UUID_RE.test(id)) return problem(res, 404, 'Not Found', 'user not found');
  const next = normalizeRoles(roles);
  if (id === req.admin.user_id && !next.includes('admin')) {
    return problem(res, 409, 'Conflict', 'you cannot remove your own admin role; ask another admin');
  }
  const pool = await db();
  const out = await transaction(pool, async (c) => {
    const removesAdmin = !next.includes('admin');
    const admins = removesAdmin ? await lockActiveAdmins(c) : null; // lock admins before the target row
    if (admins && !admins.includes(req.admin.user_id)) return { status: 403, detail: 'admin role required' };
    const { rows: [target] } = await c.query('SELECT * FROM users WHERE user_id = $1 FOR UPDATE', [id]);
    if (!target) return { status: 404, detail: 'user not found' };
    if (sameRoles(target.roles, next)) return { user: target };
    if (removesAdmin && admins.includes(target.user_id) && admins.length <= 1) {
      return { status: 409, detail: 'this is the last active admin; make someone else admin first' };
    }
    const { rows: [user] } = await c.query(
      'UPDATE users SET roles = $2, updated_at = now() WHERE user_id = $1 RETURNING *', [id, next],
    );
    await audit(c, {
      action: 'admin.roles_changed', actor: req.admin, target: user, ip: clientIp(req),
      details: { before: target.roles, after: next },
    });
    return { user };
  });
  if (out.status) return problem(res, out.status, out.status === 404 ? 'Not Found' : out.status === 403 ? 'Forbidden' : 'Conflict', out.detail);
  res.json(publicUser(out.user));
}));

// ---- Admin: user directory ----
// GET /admin/users?q=&role=&status=active|disabled&limit=&offset=
app.get('/admin/users', requireAdmin, wrap(async (req, res) => {
  const { q, role, status } = req.query;
  if (role !== undefined && !ROLES.includes(role)) return problem(res, 400, 'Bad Request', `role must be one of: ${ROLES.join(', ')}`);
  if (status !== undefined && !['active', 'disabled'].includes(status)) {
    return problem(res, 400, 'Bad Request', 'status must be active or disabled');
  }
  if (q !== undefined && (typeof q !== 'string' || q.length > 200)) return problem(res, 400, 'Bad Request', 'invalid q');
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
  const offset = Math.min(100000, Math.max(0, Number.parseInt(req.query.offset, 10) || 0));
  // Escape LIKE wildcards so the search matches the text literally.
  const like = q && q.trim() ? `%${q.trim().replace(/[\\%_]/g, '\\$&')}%` : null;
  const pool = await db();
  const { rows } = await pool.query(
    `SELECT *, count(*) OVER () AS total FROM users
     WHERE ($1::text IS NULL OR name ILIKE $1 OR email ILIKE $1)
       AND ($2::text IS NULL OR $2 = ANY(roles))
       AND ($3::boolean IS NULL OR disabled = $3)
     ORDER BY created_at DESC, user_id
     LIMIT $4 OFFSET $5`,
    [like, role ?? null, status === undefined ? null : status === 'disabled', limit, offset],
  );
  let total = rows[0] ? Number(rows[0].total) : 0;
  if (!rows[0] && offset > 0) {
    // Past the last page: count separately so the client still gets the right total.
    const { rows: [c] } = await pool.query(
      `SELECT count(*)::int AS n FROM users WHERE ($1::text IS NULL OR name ILIKE $1 OR email ILIKE $1)
       AND ($2::text IS NULL OR $2 = ANY(roles)) AND ($3::boolean IS NULL OR disabled = $3)`,
      [like, role ?? null, status === undefined ? null : status === 'disabled'],
    );
    total = c.n;
  }
  res.json({ items: rows.map(adminUser), total, limit, offset });
}));

app.get('/admin/users/:id', requireAdmin, wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return problem(res, 404, 'Not Found', 'user not found');
  const pool = await db();
  const { rows } = await pool.query('SELECT * FROM users WHERE user_id = $1', [req.params.id]);
  if (!rows[0]) return problem(res, 404, 'Not Found', 'user not found');
  res.json(adminUser(rows[0]));
}));

// ---- Admin: suspend / reactivate an account ----
// Body: { disabled: true|false, reason?: string }. A suspended account cannot sign in or edit its
// profile, and admin routes refuse it at once. Tokens it already holds stay valid at other services
// until they expire (at most 1 hour), because services only check the token's signature.
app.patch('/admin/users/:id', requireAdmin, wrap(async (req, res) => {
  const { id } = req.params;
  const { disabled, reason } = req.body || {};
  if (typeof disabled !== 'boolean') return problem(res, 400, 'Bad Request', 'disabled (true or false) is required');
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) {
    return problem(res, 400, 'Bad Request', 'reason must be text of at most 500 characters');
  }
  if (!UUID_RE.test(id)) return problem(res, 404, 'Not Found', 'user not found');
  if (disabled && id === req.admin.user_id) return problem(res, 409, 'Conflict', 'you cannot suspend your own account');
  const pool = await db();
  const out = await transaction(pool, async (c) => {
    const admins = disabled ? await lockActiveAdmins(c) : null;
    if (admins && !admins.includes(req.admin.user_id)) return { status: 403, detail: 'admin role required' };
    const { rows: [target] } = await c.query('SELECT * FROM users WHERE user_id = $1 FOR UPDATE', [id]);
    if (!target) return { status: 404, detail: 'user not found' };
    if (target.disabled === disabled) return { user: target };
    if (disabled && admins.includes(target.user_id) && admins.length <= 1) {
      return { status: 409, detail: 'this is the last active admin' };
    }
    const { rows: [user] } = await c.query(
      'UPDATE users SET disabled = $2, updated_at = now() WHERE user_id = $1 RETURNING *', [id, disabled],
    );
    await audit(c, {
      action: disabled ? 'admin.account_disabled' : 'admin.account_enabled', actor: req.admin, target: user,
      ip: clientIp(req), details: reason && reason.trim() ? { reason: reason.trim() } : {},
    });
    return { user };
  });
  if (out.status) return problem(res, out.status, out.status === 404 ? 'Not Found' : out.status === 403 ? 'Forbidden' : 'Conflict', out.detail);
  res.json(adminUser(out.user));
}));

// ---- Admin: activity log ----
// GET /admin/audit?category=admin|auth|account|system|log&action=&user=<id>&q=&before=<id>&limit=
// Newest first. Pass the returned next_before to get the following page. q matches an email, or the
// correlation ID of a log record.
// "log": warnings and errors of every service, from the broker's system.logs (log-consumer.js).
const AUDIT_CATEGORIES = ['admin', 'auth', 'account', 'system', 'log'];
app.get('/admin/audit', requireAdmin, wrap(async (req, res) => {
  const { category, action, user, q } = req.query;
  if (category !== undefined && !AUDIT_CATEGORIES.includes(category)) {
    return problem(res, 400, 'Bad Request', `category must be one of: ${AUDIT_CATEGORIES.join(', ')}`);
  }
  if (action !== undefined && (typeof action !== 'string' || !/^[a-z_.]{1,64}$/.test(action))) {
    return problem(res, 400, 'Bad Request', 'invalid action');
  }
  if (user !== undefined && !UUID_RE.test(user)) return problem(res, 400, 'Bad Request', 'user must be an account ID');
  if (q !== undefined && (typeof q !== 'string' || q.length > 200)) return problem(res, 400, 'Bad Request', 'invalid q');
  const before = req.query.before === undefined ? null : Number.parseInt(req.query.before, 10);
  if (before !== null && !(before > 0)) return problem(res, 400, 'Bad Request', 'invalid before');
  const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const like = q && q.trim() ? `%${q.trim().replace(/[\\%_]/g, '\\$&')}%` : null;
  const pool = await db();
  const { rows } = await pool.query(
    `SELECT id, at, action, actor_id, actor_email, target_id, target_email, ip, details FROM audit_log
     WHERE ($1::text IS NULL OR action LIKE $1 || '.%')
       AND ($2::text IS NULL OR action = $2)
       AND ($3::uuid IS NULL OR target_id = $3 OR actor_id = $3)
       AND ($4::text IS NULL OR actor_email ILIKE $4 OR target_email ILIKE $4
            OR details->>'correlationId' ILIKE $4)
       AND ($5::bigint IS NULL OR id < $5)
     ORDER BY id DESC LIMIT $6`,
    [category ?? null, action ?? null, user ?? null, like, before, limit + 1],
  );
  const more = rows.length > limit;
  const items = rows.slice(0, limit).map((r) => ({ ...r, id: Number(r.id) }));
  res.json({ items, next_before: more ? items[items.length - 1].id : null });
}));

// ---- Admin: overview numbers ----
app.get('/admin/stats', requireAdmin, wrap(async (_req, res) => {
  const pool = await db();
  const { rows: [u] } = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE disabled)::int AS disabled,
            count(*) FILTER (WHERE 'promoter' = ANY(roles))::int AS promoters,
            count(*) FILTER (WHERE 'venue-manager' = ANY(roles))::int AS venue_managers,
            count(*) FILTER (WHERE 'admin' = ANY(roles) AND NOT disabled)::int AS admins,
            count(*) FILTER (WHERE created_at > now() - interval '1 day')::int AS new_24h,
            count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS new_7d
     FROM users`,
  );
  const { rows: [a] } = await pool.query(
    `SELECT count(*) FILTER (WHERE action = 'auth.login')::int AS logins,
            count(*) FILTER (WHERE action = 'auth.login_failed')::int AS failed
     FROM audit_log WHERE at > now() - interval '1 day' AND action IN ('auth.login', 'auth.login_failed')`,
  );
  res.json({
    users: { total: u.total, active: u.total - u.disabled, disabled: u.disabled, new_24h: u.new_24h, new_7d: u.new_7d },
    roles: { client: u.total, promoter: u.promoters, 'venue-manager': u.venue_managers, admin: u.admins },
    sign_ins_24h: { succeeded: a.logins, failed: a.failed },
  });
}));

app.use((_req, res) => problem(res, 404, 'Not Found', 'no such route'));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') return problem(res, 400, 'Bad Request', 'invalid JSON body');
  res.locals.logError = err.message;
  console.error(err);
  return problem(res, 500, 'Internal Server Error', 'unexpected error');
});

module.exports = app;