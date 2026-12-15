// Live demo of the broker's backpressure (queue limits) and bulkhead (isolation between groups).
// Uses only Node's built-in fetch against the RabbitMQ Management HTTP API. Reads the production setup
// (scripts/broker-setup.mjs, which builds the local broker's definitions) as reference only and never changes
// its files.
//
//   node scripts/test/broker-backpressure.mjs [--limit 5] [--allow-remote]
//
// What it does:
//   1. temporarily sets policy dcn-g1-reviews to max-length=<limit>, overflow=reject-publish
//   2. publishes <limit>+2 messages to exchange "events" (routing key demo.test) -> queue g1.demo.backpressure
//      and, in parallel, <limit>+2 messages to exchange "ticketing.events" -> queue g3.ticketing.demo
//   3. shows that g1.* never holds more than <limit> messages while g3.ticketing.* accepts and delivers all
//   4. always (finally): deletes both demo queues and restores policy dcn-g1-reviews
//
// Environment: BROKER_API (default http://localhost:15672, or BROKER_UI_PORT), BROKER_ADMIN_USER (default
// dcn_admin), BROKER_ADMIN_PASSWORD (default: MQ_ADMIN_PASSWORD in dcn_architecture/.env). Group users carry no "management" tag, so they cannot use the HTTP API: the demo
// publishes as the admin, to the same exchanges a group would publish to.
// Exit code: 0 if every check passes, 1 otherwise.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const env = process.env;
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile); // variables already set in the shell win, as in Compose
const API = (env.BROKER_API || `http://localhost:${env.BROKER_UI_PORT || 15672}`).replace(/\/+$/, '');
const USER = env.BROKER_ADMIN_USER || 'dcn_admin';
const PASS = env.BROKER_ADMIN_PASSWORD || env.MQ_ADMIN_PASSWORD;
if (!PASS) {
  console.error('Set BROKER_ADMIN_PASSWORD, or fill in dcn_architecture/.env (see .env.example) and start the local broker first.');
  process.exit(1);
}
const AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');

const args = process.argv.slice(2);
const limitAt = args.findIndex((a) => a === '--limit' || a.startsWith('--limit='));
const limitRaw = limitAt === -1 ? '5'
  : args[limitAt].includes('=') ? args[limitAt].split('=')[1] : args[limitAt + 1];
const LIMIT = Number(limitRaw);
if (!Number.isInteger(LIMIT) || LIMIT < 1 || LIMIT > 1000) {
  console.error('Usage: broker-backpressure.mjs [--limit <1..1000>] [--allow-remote]');
  process.exit(1);
}
const host = new URL(API).hostname;
if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(host) && !args.includes('--allow-remote')) {
  console.error(`Refusing to touch a non-local broker (${host}): this demo temporarily changes policy dcn-g1-reviews. Pass --allow-remote to proceed.`);
  process.exit(1);
}

const VH = encodeURIComponent('/');
const enc = encodeURIComponent;
const POLICY = 'dcn-g1-reviews';
const G1_QUEUE = 'g1.demo.backpressure';
const G3_QUEUE = 'g3.ticketing.demo';
const ROUTING_KEY = 'demo.test';
const SENT = LIMIT + 2;
// Same values as the local broker's definitions (scripts/broker-setup.mjs); used only if the policy does not exist when the demo starts.
const DEFAULT_POLICY = {
  pattern: '^g1\\.', 'apply-to': 'queues', priority: 10,
  definition: { 'max-length': 10000, 'max-length-bytes': 52428800, overflow: 'reject-publish', 'message-ttl': 604800000 },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (tag, msg) => console.log(`${tag.padEnd(8)} ${msg}`);

async function api(method, path, body, allow = []) {
  const res = await fetch(`${API}/api/${path}`, {
    method,
    headers: { authorization: AUTH, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} /api/${path}: ${res.status} ${text}`);
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
  return { status: res.status, data };
}

// Returns true if the broker accepted the message, false if the queue limit rejected it (reject-publish).
async function publish(exchange, payload) {
  const r = await api('POST', `exchanges/${VH}/${enc(exchange)}/publish`, {
    properties: { delivery_mode: 1 }, routing_key: ROUTING_KEY, payload, payload_encoding: 'string',
  }, [400]);
  if (r.status === 400) {
    if (String(r.data?.reason).includes('queue limits')) return false;
    throw new Error(`POST publish to ${exchange}: 400 ${JSON.stringify(r.data)}`);
  }
  return r.data?.routed === true;
}
const getMessages = (queue, count, requeue) => api('POST', `queues/${VH}/${enc(queue)}/get`, {
  count, ackmode: requeue ? 'ack_requeue_true' : 'ack_requeue_false', encoding: 'auto',
}).then((r) => r.data || []);

// ---- Cleanup: always runs, idempotent ----
let originalPolicy; // undefined = not read yet, null = did not exist
let cleaned = false;
let cleanupFailed = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  console.log('\nCleanup');
  for (const q of [G1_QUEUE, G3_QUEUE]) {
    try {
      await api('DELETE', `queues/${VH}/${enc(q)}`, undefined, [404]);
      log('  queue', `deleted ${q}`);
    } catch (e) { cleanupFailed = true; log('  queue', `FAILED to delete ${q}: ${e.message}`); }
  }
  if (originalPolicy !== undefined) {
    try {
      const { pattern, 'apply-to': applyTo, priority, definition } = originalPolicy || DEFAULT_POLICY;
      await api('PUT', `policies/${VH}/${POLICY}`, { pattern, 'apply-to': applyTo, priority, definition });
      const now = (await api('GET', `policies/${VH}/${POLICY}`)).data;
      log('  policy', `${POLICY} restored: max-length=${now.definition['max-length']}, overflow=${now.definition.overflow}`);
    } catch (e) { cleanupFailed = true; log('  policy', `FAILED to restore ${POLICY}: ${e.message}`); }
  }
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => cleanup().finally(() => process.exit(130)));
}

const checks = [];
const check = (label, ok, detail = '') => {
  checks.push(ok);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` (${detail})` : ''}`);
};

async function main() {
  const { data: overview } = await api('GET', 'overview');
  console.log(`Broker: RabbitMQ ${overview.rabbitmq_version} at ${API}`);
  console.log(`Demo: limit=${LIMIT}, messages per queue=${SENT}\n`);

  // 1. Temporary policy. Saved first so the finally block can put back exactly what was there.
  const found = await api('GET', `policies/${VH}/${POLICY}`, undefined, [404]);
  originalPolicy = found.status === 404 ? null : found.data;
  const orig = originalPolicy || DEFAULT_POLICY;
  console.log('Step 1: apply policy');
  await api('PUT', `policies/${VH}/${POLICY}`, {
    pattern: orig.pattern, 'apply-to': orig['apply-to'], priority: orig.priority,
    definition: { ...orig.definition, 'max-length': LIMIT, overflow: 'reject-publish' },
  });
  log('  policy', `${POLICY}: max-length ${orig.definition['max-length']} -> ${LIMIT}, overflow=reject-publish (pattern ${orig.pattern})`);

  // 2. Demo queues + bindings. Deleted first in case an earlier run was killed.
  console.log('\nStep 2: create demo queues');
  for (const [queue, exchange] of [[G1_QUEUE, 'events'], [G3_QUEUE, 'ticketing.events']]) {
    await api('DELETE', `queues/${VH}/${enc(queue)}`, undefined, [404]);
    await api('PUT', `queues/${VH}/${enc(queue)}`, { durable: false, auto_delete: false, arguments: {} });
    await api('POST', `bindings/${VH}/e/${enc(exchange)}/q/${enc(queue)}`, { routing_key: ROUTING_KEY });
    log('  queue', `${queue} bound to "${exchange}" with key ${ROUTING_KEY}`);
  }
  let applied = false;
  for (let i = 0; i < 60 && !applied; i += 1) {
    const q = (await api('GET', `queues/${VH}/${enc(G1_QUEUE)}`)).data;
    applied = q.effective_policy_definition?.['max-length'] === LIMIT;
    if (!applied) await sleep(250);
  }
  if (!applied) throw new Error(`Policy ${POLICY} was not applied to ${G1_QUEUE} within 15 s`);
  log('  policy', `${G1_QUEUE} now enforces max-length=${LIMIT}`);

  // 3. Publish to both groups at the same time.
  console.log(`\nStep 3: publish ${SENT} messages to each group in parallel`);
  const flood = async (tag, exchange, prefix) => {
    let rejected = 0;
    for (let i = 1; i <= SENT; i += 1) {
      const accepted = await publish(exchange, `${prefix}-${i}`);
      if (!accepted) rejected += 1;
      log(tag, `${exchange} <- ${prefix}-${i}   ${accepted ? 'accepted' : 'REJECTED (queue full, reject-publish)'}`);
    }
    return rejected;
  };
  const [g1Rejected, g3Rejected] = await Promise.all([
    flood('[g1]', 'events', 'g1-msg'), flood('[g3]', 'ticketing.events', 'g3-msg'),
  ]);
  await sleep(500);

  // 4. Measure real depth (non-destructive read for g1, consuming read for g3).
  console.log('\nStep 4: results');
  const g1 = await getMessages(G1_QUEUE, SENT + 10, true);
  const g1Bodies = g1.map((m) => m.payload);
  log('[g1]', `queue holds ${g1.length} of ${SENT} published: ${g1Bodies.join(', ')}`);
  log('[g1]', `${g1Rejected} message(s) rejected by reject-publish`);

  const g3 = [];
  for (let i = 0; i < 50 && g3.length < SENT; i += 1) {
    g3.push(...await getMessages(G3_QUEUE, SENT, false));
    if (g3.length < SENT) await sleep(100);
  }
  const g3Bodies = g3.map((m) => m.payload);
  log('[g3]', `consumed ${g3.length} of ${SENT} published: ${g3Bodies.join(', ')}`);

  console.log('\nChecks');
  const expectedG1 = Array.from({ length: LIMIT }, (_, i) => `g1-msg-${i + 1}`);
  check(`g1 queue never exceeds the limit`, g1.length <= LIMIT, `${g1.length} <= ${LIMIT}`);
  check(`g1 queue is full (backpressure active)`, g1.length === LIMIT, `${g1.length} == ${LIMIT}`);
  check(`first ${LIMIT} messages accepted, the extra ${SENT - LIMIT} rejected`,
    JSON.stringify(g1Bodies) === JSON.stringify(expectedG1) && g1Rejected === SENT - LIMIT, `${g1Rejected} rejected`);
  const expectedG3 = Array.from({ length: SENT }, (_, i) => `g3-msg-${i + 1}`);
  check(`g3.ticketing queue accepted and delivered all ${SENT} messages (bulkhead)`,
    JSON.stringify(g3Bodies) === JSON.stringify(expectedG3) && g3Rejected === 0, `${g3Rejected} rejected`);
}

let failed = false;
try {
  await main();
} catch (e) {
  failed = true;
  console.error(`\nError: ${e.message}`);
} finally {
  await cleanup();
}
const ok = !failed && !cleanupFailed && checks.length > 0 && checks.every(Boolean);
console.log(`\n${ok ? 'RESULT: OK' : 'RESULT: FAILED'}`);
process.exit(ok ? 0 : 1);
