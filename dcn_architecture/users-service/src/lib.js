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

function fromLocalEnv() {
  for (const n of ['DB_PASSWORD', 'SERVICE_KEY', 'JWT_PRIVATE_KEY_FILE']) {
    if (!env[n]) throw new Error(`Missing env var ${n} (set SSM_* for AWS or ${n} for local runs)`);
  }
  const file = env.JWT_PRIVATE_KEY_FILE;
  if (!fs.existsSync(file)) {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    console.log(`Generated JWT signing key at ${file}`);
  }
  return { dbPassword: env.DB_PASSWORD, serviceKey: env.SERVICE_KEY, privateKeyPem: fs.readFileSync(file, 'utf8') };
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

// ---- Database (schema is created on first use: the RDS instance is not reachable from a laptop) ----
const SCHEMA = `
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
`;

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

module.exports = { env, secrets, db };