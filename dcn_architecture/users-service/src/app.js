const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { env, secrets, db } = require('./lib');

const ALLOWED_ROLES = ['client', 'promoter', 'venue-manager', 'admin'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10); // equalises login timing for unknown emails

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

const problem = (res, status, title, detail) =>
  res.status(status).type('application/problem+json').json({ type: 'about:blank', title, status, detail });
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const publicUser = (r) => ({ user_id: r.user_id, name: r.name, email: r.email, roles: r.roles });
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
  const viaGateway = trustAllHeaders || (Boolean(ev) && !domain.includes('.lambda-url.'));
  req.callerId = viaGateway ? req.get('x-user-id') : undefined;
  const roles = viaGateway ? req.get('x-user-roles') : '';
  req.callerRoles = roles ? roles.split(',').map((s) => s.trim()).filter(Boolean) : [];
  next();
});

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
app.post('/users/register', wrap(async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!isStr(name, 200)) return problem(res, 400, 'Bad Request', 'name is required');
  if (!isStr(email, 254) || !EMAIL_RE.test(email)) return problem(res, 400, 'Bad Request', 'valid email is required');
  if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 72) {
    return problem(res, 400, 'Bad Request', 'password must be 8-72 bytes');
  }
  const hash = await bcrypt.hash(password, 10);
  const pool = await db();
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (user_id, name, email, password_hash, roles)
       VALUES ($1, $2, $3, $4, ARRAY['client']) RETURNING *`,
      [crypto.randomUUID(), name.trim(), email.trim(), hash],
    );
    res.status(201).location(`/users/${rows[0].user_id}`).json(publicUser(rows[0]));
  } catch (e) {
    if (e.code === '23505') return problem(res, 409, 'Conflict', 'email already registered');
    throw e;
  }
}));

// ---- authenticateUser ----
app.post('/users/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return problem(res, 400, 'Bad Request', 'email and password are required');
  }
  const pool = await db();
  const { rows } = await pool.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email.trim()]);
  const user = rows[0];
  const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok || user.disabled) return problem(res, 401, 'Unauthorized', 'invalid credentials');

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
    const { rows } = await pool.query(
      `UPDATE users SET name = COALESCE($2, name), email = COALESCE($3, email), updated_at = now()
       WHERE user_id = $1 AND NOT disabled RETURNING *`,
      [id, name === undefined ? null : name.trim(), email === undefined ? null : email.trim()],
    );
    if (!rows[0]) return problem(res, 404, 'Not Found', 'user not found');
    res.json(publicUser(rows[0]));
  } catch (e) {
    if (e.code === '23505') return problem(res, 409, 'Conflict', 'email already registered');
    throw e;
  }
}));

// ---- updateUserRoles (admin) ----
app.patch('/users/:id/roles', wrap(async (req, res) => {
  const { id } = req.params;
  if (!req.callerId) return problem(res, 401, 'Unauthorized', 'authentication required');
  if (!req.callerRoles.includes('admin')) return problem(res, 403, 'Forbidden', 'admin role required');
  const { roles } = req.body || {};
  if (!Array.isArray(roles) || roles.length === 0 || !roles.every((r) => ALLOWED_ROLES.includes(r))) {
    return problem(res, 400, 'Bad Request', `roles must be a non-empty subset of ${ALLOWED_ROLES.join(', ')}`);
  }
  if (!UUID_RE.test(id)) return problem(res, 404, 'Not Found', 'user not found');
  const pool = await db();
  const { rows } = await pool.query(
    'UPDATE users SET roles = $2, updated_at = now() WHERE user_id = $1 RETURNING *',
    [id, [...new Set(roles)]],
  );
  if (!rows[0]) return problem(res, 404, 'Not Found', 'user not found');
  res.json(publicUser(rows[0]));
}));

app.use((_req, res) => problem(res, 404, 'Not Found', 'no such route'));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') return problem(res, 400, 'Bad Request', 'invalid JSON body');
  console.error(err);
  return problem(res, 500, 'Internal Server Error', 'unexpected error');
});

module.exports = app;