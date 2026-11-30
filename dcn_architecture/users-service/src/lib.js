const crypto = require('crypto');
const { SSMClient, GetParametersCommand } = require('@aws-sdk/client-ssm');
const { Pool } = require('pg');

const env = process.env;
const ssm = new SSMClient({});

// ---- Secrets (SSM SecureString), cached per Lambda container ----
let secretsPromise;
function secrets() {
  secretsPromise ??= (async () => {
    const names = [env.SSM_DB_PASSWORD, env.SSM_JWT_PRIVATE_KEY, env.SSM_SERVICE_KEY];
    const res = await ssm.send(new GetParametersCommand({ Names: names, WithDecryption: true }));
    const byName = Object.fromEntries(res.Parameters.map((p) => [p.Name, p.Value]));
    for (const n of names) if (!byName[n]) throw new Error(`Missing SSM parameter ${n}`);

    const privateKeyPem = byName[env.SSM_JWT_PRIVATE_KEY];
    const jwk = crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem)).export({ format: 'jwk' });
    // kid = RFC 7638-style thumbprint, stable across containers
    const kid = crypto.createHash('sha256')
      .update(JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n }))
      .digest('base64url');

    return {
      dbPassword: byName[env.SSM_DB_PASSWORD],
      serviceKey: byName[env.SSM_SERVICE_KEY],
      privateKeyPem,
      kid,
      jwks: { keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] },
    };
  })().catch((e) => { secretsPromise = undefined; throw e; });
  return secretsPromise;
}

// ---- Database (schema is created on first use: the DB is not reachable from a laptop) ----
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
      ssl: { rejectUnauthorized: false }, // Aurora forces TLS; skip CA bundle for the course project
      max: 2,
      connectionTimeoutMillis: 25000, // Aurora may be resuming from 0 ACU (~15 s)
    });
    await pool.query(SCHEMA);
    return pool;
  })().catch((e) => { poolPromise = undefined; throw e; });
  return poolPromise;
}

module.exports = { env, secrets, db };