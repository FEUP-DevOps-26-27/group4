// Sets up the shared RabbitMQ broker for the other groups, through its management HTTP API.
// Safe to run again: every step sets the same final state (users, permissions, exchanges, policies, limits).
//
// Usually run through scripts/broker-setup.sh (AWS). The local broker loads a definitions file built by
// this script at every start (see below), so it needs no setup; to run this script against it anyway
// (`docker compose up -d`, then from dcn_architecture/):
//   BROKER_API=http://localhost:15672 PASSWORD_STORE=local node --env-file=.env scripts/broker-setup.mjs [--dry-run]
//
// Environment:
//   BROKER_API             management URL (AWS: the broker's console URL; local: http://localhost:15672)
//   BROKER_ADMIN_USER      default dcn_admin
//   BROKER_ADMIN_PASSWORD  admin password (default with PASSWORD_STORE=local: MQ_ADMIN_PASSWORD)
//   PASSWORD_STORE         "ssm": each group's password is kept in SSM Parameter Store at
//                          /dcn/g4/mq-users/<user> (created on first run, then reused; never printed).
//                          "local": the MQ_<USER>_PASSWORD variables of .env, for the local broker only.
//   QUEUE_MAX_LENGTH, QUEUE_MAX_BYTES, QUEUE_TTL_MS, USER_MAX_CONNECTIONS, USER_MAX_CHANNELS
//                          override the limits below (used by the local tests).
//
// Local broker (local-broker/compose.yaml): its broker-init container writes the same setup as a RabbitMQ
// definitions file. Compose gives it the passwords of .env as secret files (mq_admin_password, mq_<user>).
// Needs no broker and no AWS access:
//   node scripts/broker-setup.mjs --export-definitions <file> --secrets-dir /run/secrets
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const DRY = process.argv.includes('--dry-run');
const exportAt = process.argv.indexOf('--export-definitions');
const EXPORT = exportAt === -1 ? null : process.argv[exportAt + 1];
const secretsAt = process.argv.indexOf('--secrets-dir');
const SECRETS_DIR = secretsAt === -1 ? null : process.argv[secretsAt + 1];
const API = (env.BROKER_API || '').replace(/\/+$/, '');
const ADMIN = env.BROKER_ADMIN_USER || 'dcn_admin';
const STORE = env.PASSWORD_STORE || 'ssm';
const REGION = env.AWS_REGION || 'eu-north-1';
const VHOST = '/';
if (exportAt !== -1 && !EXPORT) throw new Error('Usage: --export-definitions <file>');
if (EXPORT && !SECRETS_DIR) throw new Error('--export-definitions needs --secrets-dir <folder with mq_admin_password and mq_<user>>');
if (!['ssm', 'local'].includes(STORE)) throw new Error('PASSWORD_STORE must be ssm or local');
const ADMIN_PASSWORD = env.BROKER_ADMIN_PASSWORD || (STORE === 'local' && env.MQ_ADMIN_PASSWORD);
if (!EXPORT && (!API || !ADMIN_PASSWORD)) throw new Error('Set BROKER_API and BROKER_ADMIN_PASSWORD');

// One secret file from --secrets-dir. Trailing whitespace is dropped (a file saved with a final newline).
function readSecretFile(name) {
  const file = join(SECRETS_DIR, name);
  let value;
  try {
    value = readFileSync(file, 'utf8').trimEnd();
  } catch (e) {
    throw new Error(`Cannot read secret ${file} (${e.code || e.message})`);
  }
  if (!value) throw new Error(`Secret ${file} is empty`);
  return value;
}

// One user per group service. "prefix" names its queues (<prefix>.<purpose>, and <prefix>.<purpose>.dlq);
// "owns" are the exchanges it publishes to. Every agreed exchange can be read (bound to) by everyone.
// "readsLogs" marks the one user that stores everyone's log records from system.logs: G4's Users service
// (users-service/src/log-consumer.js, queue g4.users.system-logs).
// Each group also gets a dead-letter exchange <prefix>.dlx (direct). A queue declared with
// x-dead-letter-exchange=<prefix>.dlx and x-dead-letter-routing-key=<queue> sends rejected messages there,
// and the group binds <queue>.dlq to it with routing key <queue>. (Dead-lettering through the default
// exchange would need write access to it, which would let a group publish into any queue by name.)
const GROUPS = [
  { user: 'g1-reviews', prefix: 'g1', owns: ['reviews'] },
  { user: 'g2-events', prefix: 'g2', owns: ['events'] },
  { user: 'g3-ticketing', prefix: 'g3.ticketing', owns: ['ticketing.events'] },
  { user: 'g3-billing', prefix: 'g3.billing', owns: ['billing.events'] },
  // G4's own services (gateway, Users): they publish their log records, and the Users service stores everyone's.
  { user: 'g4-platform', prefix: 'g4', owns: [], readsLogs: true },
  { user: 'g5-places', prefix: 'g5', owns: ['places'] },
];
// Every service publishes its warnings and errors here (format: local-broker/README.md); only G4 reads it.
const LOGS = 'system.logs';
const LOG_QUEUE = 'g4.users.system-logs'; // read by the log store (users-service/src/log-consumer.js, log-store.js)
const LOG_STORE_SECRET = 'dcn/g4/mq-g4-platform'; // as MQ_SECRET_NAME in lib/system-log-store.ts
const EXCHANGES = [
  ...[...GROUPS.flatMap((g) => g.owns), LOGS].map((name) => ({ name, type: 'topic' })),
  ...GROUPS.map((g) => ({ name: `${g.prefix}.dlx`, type: 'direct' })),
];

// Queue rules, one policy per group. RabbitMQ applies only the highest-priority policy to a queue, so
// these replace Amazon MQ's default (max-length 500000) for group queues and must set their own limit.
const LIMITS = {
  maxLength: Number(env.QUEUE_MAX_LENGTH || 10000), // messages per queue
  maxBytes: Number(env.QUEUE_MAX_BYTES || 50 * 1024 * 1024), // 50 MB per queue
  ttlMs: Number(env.QUEUE_TTL_MS || 7 * 24 * 3600 * 1000), // unread messages are dropped after 7 days
  maxConnections: Number(env.USER_MAX_CONNECTIONS || 10), // per group user (the broker allows 100 in total)
  maxChannels: Number(env.USER_MAX_CHANNELS || 50), // per group user
};

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const anyOf = (names) => `^(${names.join('|')})$`;
const own = (g) => `${esc(g.prefix)}\\..+`;

// configure: declare/delete its own queues and own exchanges. Other exchanges already exist (this script
//            creates them), so consumers check them with a passive declare instead of declaring them.
// write:     publish to its own exchanges and the logs exchange; bind its own queues (needs write on the queue).
// read:      consume its own queues; bind them to any agreed exchange (needs read on the exchange), and for
//            the log store (readsLogs) also to system.logs.
const permissionsOf = (g) => ({
  configure: anyOf([own(g), ...g.owns.map(esc)]),
  write: anyOf([own(g), ...g.owns.map(esc), esc(LOGS)]),
  read: anyOf([own(g), ...GROUPS.flatMap((x) => x.owns).map(esc), ...(g.readsLogs ? [esc(LOGS)] : [])]),
});

const queuePolicy = (g) => ({
  pattern: `^${esc(g.prefix)}\\.`,
  'apply-to': 'queues',
  priority: 10,
  definition: {
    'max-length': LIMITS.maxLength,
    'max-length-bytes': LIMITS.maxBytes,
    overflow: 'reject-publish',
    'message-ttl': LIMITS.ttlMs,
  },
});

// ---- Local broker: definitions file ----
function definitions() {
  // Plain passwords: RabbitMQ hashes them when it loads the file. The file is written into a Docker volume
  // at every start and is never committed.
  const user = (name, password, tags, limits) => ({
    name, password, tags: tags ? [tags] : [], ...(limits ? { limits } : {}),
  });
  return {
    rabbit_version: '3.13.7',
    users: [
      user(ADMIN, readSecretFile('mq_admin_password'), 'administrator'),
      ...GROUPS.map((g) => user(g.user, readSecretFile(`mq_${g.user}`), '',
        { 'max-connections': LIMITS.maxConnections, 'max-channels': LIMITS.maxChannels })),
    ],
    vhosts: [{ name: VHOST }],
    permissions: [
      { user: ADMIN, vhost: VHOST, configure: '.*', write: '.*', read: '.*' },
      ...GROUPS.map((g) => ({ user: g.user, vhost: VHOST, ...permissionsOf(g) })),
    ],
    exchanges: EXCHANGES.map(({ name, type }) => ({
      name, vhost: VHOST, type, durable: true, auto_delete: false, internal: false, arguments: {},
    })),
    policies: GROUPS.map((g) => ({ vhost: VHOST, name: `dcn-${g.user}`, ...queuePolicy(g) })),
    queues: [],
    bindings: [],
  };
}
if (EXPORT) {
  let defs;
  try {
    defs = definitions();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  // 0o644: the broker reads it as user rabbitmq, while this runs as root in the broker-init container.
  writeFileSync(EXPORT, JSON.stringify(defs, null, 2) + '\n', { mode: 0o644 });
  console.log(`Wrote ${EXPORT}: ${GROUPS.length} group users (passwords from ${SECRETS_DIR}), ${EXCHANGES.length} exchanges, ${GROUPS.length} queue policies.`);
  process.exit(0);
}

const auth = 'Basic ' + Buffer.from(`${ADMIN}:${ADMIN_PASSWORD}`).toString('base64');
const v = encodeURIComponent(VHOST);
// The Amazon MQ console closes idle keep-alive connections, and fetch can then fail with UND_ERR_SOCKET on
// the next request. Every call here is a GET or an idempotent PUT, so a network error is retried.
async function send(method, path, body) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(`${API}/api/${path}`, {
        method,
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}
async function api(method, path, body) {
  const res = await send(method, path, body);
  if (method === 'GET' && res.status === 404) return null;
  if (!res.ok) throw new Error(`${method} /api/${path}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// ---- Passwords ----
const ssmName = (user) => `/dcn/g4/mq-users/${user}`;
const aws = (args) => execFileSync('aws', [...args, '--region', REGION], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, MSYS_NO_PATHCONV: '1' },
}).trim();
function passwordFor(user) {
  if (STORE === 'local') {
    const name = `MQ_${user.toUpperCase().replaceAll('-', '_')}_PASSWORD`; // as in .env.example
    if (!env[name]) throw new Error(`Set ${name} (node --env-file=.env ...)`);
    return { password: env[name], created: false };
  }
  try {
    return { password: aws(['ssm', 'get-parameter', '--name', ssmName(user), '--with-decryption', '--query', 'Parameter.Value', '--output', 'text']), created: false };
  } catch (e) {
    if (!String(e.stderr).includes('ParameterNotFound')) throw e;
    const password = randomBytes(24).toString('base64url');
    if (!DRY) aws(['ssm', 'put-parameter', '--name', ssmName(user), '--type', 'SecureString', '--value', password]);
    return { password, created: true };
  }
}

// ---- Steps ----
const plan = [];
async function step(label, method, path, body) {
  plan.push(label);
  if (!DRY) await api(method, path, body);
}

async function main() {
  const overview = await api('GET', 'overview');
  console.log(`Broker: RabbitMQ ${overview.rabbitmq_version} at ${API}${DRY ? ' (dry run: nothing is changed)' : ''}`);

  for (const { name, type } of EXCHANGES) {
    const existing = await api('GET', `exchanges/${v}/${encodeURIComponent(name)}`);
    if (existing && (existing.type !== type || !existing.durable)) {
      throw new Error(`Exchange ${name} exists as ${existing.type}${existing.durable ? '' : ', not durable'}: expected a durable ${type} exchange. Fix it by hand.`);
    }
    if (!existing) await step(`create exchange ${name} (${type}, durable)`, 'PUT', `exchanges/${v}/${encodeURIComponent(name)}`, { type, durable: true, auto_delete: false, internal: false, arguments: {} });
  }

  for (const g of GROUPS) {
    const { password, created } = passwordFor(g.user);
    const exists = Boolean(await api('GET', `users/${encodeURIComponent(g.user)}`));
    await step(`${exists ? 'update' : 'create'} user ${g.user}${created ? ' (new password saved in SSM)' : ''}`,
      'PUT', `users/${encodeURIComponent(g.user)}`, { password, tags: '' });
    await step(`set permissions for ${g.user}`, 'PUT', `permissions/${v}/${encodeURIComponent(g.user)}`, permissionsOf(g));
    await step(`set limits for ${g.user}: ${LIMITS.maxConnections} connections, ${LIMITS.maxChannels} channels`,
      'PUT', `user-limits/${encodeURIComponent(g.user)}/max-connections`, { value: LIMITS.maxConnections });
    if (!DRY) await api('PUT', `user-limits/${encodeURIComponent(g.user)}/max-channels`, { value: LIMITS.maxChannels });
    await step(`set queue policy for ${g.prefix}.*`, 'PUT', `policies/${v}/${encodeURIComponent(`dcn-${g.user}`)}`, queuePolicy(g));
  }

  // The log store's queue. Locally the Users container declares it itself (log-consumer.js). On AWS a Lambda
  // event source mapping reads it (lib/system-log-store.ts), and a mapping never declares queues, so it is
  // made here, with the same arguments as the container uses.
  const store = GROUPS.find((g) => g.readsLogs);
  const q = encodeURIComponent(LOG_QUEUE);
  await step(`declare queue ${LOG_QUEUE}.dlq`, 'PUT', `queues/${v}/${q}.dlq`, { durable: true, auto_delete: false, arguments: {} });
  await step(`bind ${LOG_QUEUE}.dlq to ${store.prefix}.dlx`, 'POST', `bindings/${v}/e/${encodeURIComponent(`${store.prefix}.dlx`)}/q/${q}.dlq`, { routing_key: LOG_QUEUE });
  await step(`declare queue ${LOG_QUEUE}`, 'PUT', `queues/${v}/${q}`, {
    durable: true, auto_delete: false,
    arguments: { 'x-dead-letter-exchange': `${store.prefix}.dlx`, 'x-dead-letter-routing-key': LOG_QUEUE },
  });
  await step(`bind ${LOG_QUEUE} to ${LOGS} (#)`, 'POST', `bindings/${v}/e/${encodeURIComponent(LOGS)}/q/${q}`, { routing_key: '#' });

  // The event source mapping reads its broker login from Secrets Manager, not SSM: copy G4's password there.
  if (STORE === 'ssm') {
    const { password } = passwordFor(store.user);
    const label = `copy ${store.user}'s password to Secrets Manager ${LOG_STORE_SECRET}`;
    plan.push(label);
    if (!DRY) {
      try {
        aws(['secretsmanager', 'put-secret-value', '--secret-id', LOG_STORE_SECRET,
          '--secret-string', JSON.stringify({ username: store.user, password })]);
      } catch (e) {
        if (!String(e.stderr).includes('ResourceNotFoundException')) throw e;
        plan[plan.length - 1] = `skipped: ${label} (no such secret yet: deploy DcnStack, then run this again)`;
      }
    }
  }

  for (const line of plan) console.log(`${DRY ? 'would ' : ''}${line}`);
  console.log(DRY ? 'Dry run finished.' : `Done. ${GROUPS.length} group users, ${EXCHANGES.length} exchanges.`);
  if (STORE === 'ssm' && !DRY) console.log(`Passwords: SSM Parameter Store, ${ssmName('<user>')} (SecureString, ${REGION}).`);
}

main().catch((e) => {
  // fetch() errors say only "fetch failed"; the reason (DNS, TLS, connection refused...) is in e.cause.
  const cause = e.cause ? ` (${e.cause.code || e.cause.message})` : '';
  console.error(e.message + cause);
  process.exit(1);
});
