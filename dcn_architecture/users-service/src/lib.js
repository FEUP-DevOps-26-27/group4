const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const env = process.env;

// ---- Raw secret values ----
// AWS: SSM SecureString parameters (SSM_* env vars hold their names).
// Local (docker compose): DB_PASSWORD / SERVICE_KEY env vars and a PEM key file,
// generated on first start so tokens survive restarts.
async function fromSsm() {
  const { SSMClient, GetParametersCommand } = require('@aws-sdk/client-ssm'); // provided by the Lambda runtime
  const names = [env.SSM_DB_PASSWORD, env.SSM_JWT_PRIVATE_KEY, env.SSM_SERVICE_KEY];
  const res = await new SSMClient({}).send(new GetParametersCommand({ Names: names, WithDecryption: true }));
  const byName = Object.fromEntries(res.Parameters.map((p) => [p.Name, p.Value]));
  for (const n of names) if (!byName[n]) throw new Error(`Missing SSM parameter ${n}`);
  return {
    dbPassword: byName[env.SSM_DB_PASSWORD],
    serviceKey: byName[env.SSM_SERVICE_KEY],
    privateKeyPem: byName[env.SSM_JWT_PRIVATE_KEY],
  };
}

// A secret from NAME_FILE (a file path, e.g. a Docker Compose secret in /run/secrets) or else from NAME.
// Trailing whitespace is dropped, so a file saved with a final newline (or CRLF) still works.
function readSecret(name, source = env) {
  const file = source[`${name}_FILE`];
  if (file) {
    try {
      return fs.readFileSync(file, 'utf8').trimEnd();
    } catch (e) {
      throw new Error(`Cannot read ${name}_FILE ${file}: ${e.code || e.message}`);
    }
  }
  return source[name];
}

function fromLocalEnv() {
  const dbPassword = readSecret('DB_PASSWORD');
  const serviceKey = readSecret('SERVICE_KEY');
  for (const [n, v] of [['DB_PASSWORD', dbPassword], ['SERVICE_KEY', serviceKey], ['JWT_PRIVATE_KEY_FILE', env.JWT_PRIVATE_KEY_FILE]]) {
    if (!v) throw new Error(`Missing ${n}${n.endsWith('_FILE') ? '' : ` or ${n}_FILE`} (set SSM_* for AWS, or this for local runs)`);
  }
  const file = env.JWT_PRIVATE_KEY_FILE;
  if (!fs.existsSync(file)) {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    console.log(`Generated JWT signing key at ${file}`);
  }
  return { dbPassword, serviceKey, privateKeyPem: fs.readFileSync(file, 'utf8') };
}

// ---- Secrets, cached per Lambda container / process ----
let secretsPromise;
function secrets() {
  secretsPromise ??= (async () => {
    const { dbPassword, serviceKey, privateKeyPem } = env.SSM_DB_PASSWORD ? await fromSsm() : fromLocalEnv();
    const jwk = crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem)).export({ format: 'jwk' });
    // kid = RFC 7638-style thumbprint, stable across containers
    const kid = crypto.createHash('sha256')
      .update(JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n }))
      .digest('base64url');

    return {
      dbPassword,
      serviceKey,
      privateKeyPem,
      kid,
      jwks: { keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] },
    };
  })().catch((e) => { secretsPromise = undefined; throw e; });
  return secretsPromise;
}

// ---- Roles ----
// Every account has "client"; "promoter", "venue-manager" and "admin" are added on top. Guests (no
// token) have none. Promoters run events (G2); venue managers own venues (G5 Places).
// Kept in canonical order, which is also the order stored in the database and in tokens.
const ROLES = ['client', 'promoter', 'venue-manager', 'admin'];
/** Valid, de-duplicated, canonical role list that always includes "client". */
const normalizeRoles = (roles) => ROLES.filter((r) => r === 'client' || roles.includes(r));

// ---- Database (schema is created on first use: the RDS instance is not reachable from a laptop) ----
// Runs as one implicit transaction. The advisory lock stops several Lambda containers that start at
// the same time from running it concurrently (concurrent CREATE / ALTER statements can fail).
const SCHEMA = `
SELECT pg_advisory_xact_lock(727274);
CREATE TABLE IF NOT EXISTS users (
  user_id       UUID PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  roles         TEXT[] NOT NULL DEFAULT '{client}',
  disabled      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (lower(email));
-- One row per account created, for the per-IP signup limit. Rows older than a day are deleted.
CREATE TABLE IF NOT EXISTS signups (
  ip         TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signups_ip_time ON signups (ip, created_at);
CREATE INDEX IF NOT EXISTS signups_time ON signups (created_at);

-- Roles migration. Roles are client, promoter, venue-manager and admin: promoters run events (G2),
-- venue managers own venues (G5 Places). Every account must have "client". Existing roles are kept:
-- this only adds "promoter" to the allowed list. Rewrites only rows not already in canonical form
-- (valid roles, no duplicates, order client, promoter, venue-manager, admin), so it is a no-op once
-- done. Earlier role checks (users_roles_valid, users_roles_v2, users_roles_v3) are dropped first,
-- since they would reject the new list.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_roles_valid;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_roles_v2;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_roles_v3;
UPDATE users SET roles = c.roles, updated_at = now()
FROM (
  SELECT user_id, ARRAY(
    SELECT r FROM unnest(ARRAY['client', 'promoter', 'venue-manager', 'admin']) WITH ORDINALITY AS t(r, i)
    WHERE r = 'client' OR r = ANY(u.roles)
    ORDER BY i
  ) AS roles FROM users u
) c
WHERE users.user_id = c.user_id AND users.roles IS DISTINCT FROM c.roles;
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_roles_v4
    CHECK (roles <@ ARRAY['client', 'promoter', 'venue-manager', 'admin'] AND 'client' = ANY(roles));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS users_created ON users (created_at DESC);

-- Security and admin events, readable by admins (GET /admin/audit). Sign-in events are deleted after
-- 90 days; admin actions are kept.
CREATE TABLE IF NOT EXISTS audit_log (
  id           BIGSERIAL PRIMARY KEY,
  at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  action       TEXT NOT NULL,
  actor_id     UUID,
  actor_email  TEXT,
  target_id    UUID,
  target_email TEXT,
  ip           TEXT,
  details      JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS audit_log_action ON audit_log (action, id DESC);
CREATE INDEX IF NOT EXISTS audit_log_target ON audit_log (target_id, id DESC);
CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log (at);
-- Log records from the broker's system.logs (log-consumer.js) are actions log.<level>. The broker may
-- deliver one twice: its message id is saved only once.
CREATE UNIQUE INDEX IF NOT EXISTS audit_log_log_message ON audit_log ((details->>'messageId'))
  WHERE action LIKE 'log.%';
`;

/**
 * Appends to the audit log; throws on failure. Admin actions call it inside their transaction, so a
 * change is never saved without its audit entry. "q" is a pool or a transaction client.
 */
async function audit(q, { action, actor, target, ip, details }) {
  await q.query(
    `INSERT INTO audit_log (action, actor_id, actor_email, target_id, target_email, ip, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [action, actor?.user_id ?? null, actor?.email ?? null, target?.user_id ?? null, target?.email ?? null,
      ip ?? null, JSON.stringify(details ?? {})],
  );
}

/** For sign-in events: a failed write is logged but never fails the user's request. */
async function auditBestEffort(pool, entry) {
  try {
    await audit(pool, entry);
    // Cheap housekeeping on roughly 1 in 100 writes.
    if (Math.random() < 0.01) {
      await pool.query(`DELETE FROM audit_log WHERE action LIKE 'auth.%' AND at < now() - interval '90 days'`);
    }
  } catch (e) {
    console.error('audit log write failed', entry.action, e.message);
  }
}

/**
 * Saves one log record from system.logs (see log-consumer.js) as action log.<level>, dated when it happened.
 * A record already saved (same message id) is skipped. Throws when the database cannot be written, so the
 * consumer leaves the record on the queue. Log records are deleted after 7 days.
 */
async function storeLogRecord(pool, { at, level, details }) {
  await pool.query(
    `INSERT INTO audit_log (at, action, details) VALUES ($1, $2, $3)
     ON CONFLICT ((details->>'messageId')) WHERE action LIKE 'log.%' DO NOTHING`,
    [at, `log.${level}`, JSON.stringify(details)],
  );
  if (Math.random() < 0.01) {
    await pool.query(`DELETE FROM audit_log WHERE action LIKE 'log.%' AND at < now() - interval '7 days'`);
  }
}

/** Runs fn(client) in a transaction on its own connection; rolls back if it throws. */
async function transaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

let poolPromise;
function db() {
  poolPromise ??= (async () => {
    const { dbPassword } = await secrets();
    const pool = new Pool({
      host: env.DB_HOST,
      port: Number(env.DB_PORT || 5432),
      database: env.DB_NAME,
      user: env.DB_USER,
      password: dbPassword,
      // RDS forces TLS (CA bundle skipped for the course project); the local Postgres container has none.
      ssl: env.DB_SSL === 'false' ? false : { rejectUnauthorized: false },
      max: 2,
      connectionTimeoutMillis: 25000, // Aurora may be resuming from 0 ACU (~15 s)
    });
    await pool.query(SCHEMA);
    return pool;
  })().catch((e) => { poolPromise = undefined; throw e; });
  return poolPromise;
}

module.exports = {
  env, secrets, readSecret, db, audit, auditBestEffort, storeLogRecord, transaction, ROLES, normalizeRoles,
};