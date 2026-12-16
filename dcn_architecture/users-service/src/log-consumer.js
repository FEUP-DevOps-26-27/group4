// Stores the whole system's log records. Every service publishes its warnings and errors to the shared
// broker's system.logs exchange (log-publisher.js; format in local-broker/README.md, "Log records"). This
// consumer reads them all from one queue and saves each one in the activity log (audit_log, actions log.warn
// and log.error), where admins see it on the Activity page with GET /admin/audit?category=log.
//
// Queue g4.users.system-logs, bound to system.logs with "#" (every group, service and level). It is durable,
// so records published while this service is down wait for it. Delivery is at least once: a record is
// acknowledged only after it is saved, and the message id makes a repeated record a no-op.
//   - A record that cannot be read (not JSON, not a LogRecord, unknown level), or that the database refuses
//     whenever it is tried, is rejected without requeue and goes to g4.users.system-logs.dlq through G4's
//     dead-letter exchange g4.dlx, to be looked at by hand.
//   - When saving fails (the database is down), the connection is closed: the broker gives every unacknowledged
//     record back to the queue, and the consumer reconnects later with exponential backoff.
//
// Runs only in a long-running process (server.js, docker compose). The Lambda on AWS cannot hold a consumer:
// there log-store.js saves the same records, called by an Amazon MQ event source mapping.
const { amqpUrlFromEnv, EXCHANGE, LEVELS } = require('./log-publisher');

const QUEUE = 'g4.users.system-logs';
const DLX = 'g4.dlx';
const TEXT_FIELDS = ['group', 'service', 'correlationId', 'method', 'path', 'upstream', 'error', 'message'];
const NUMBER_FIELDS = ['status', 'durationMs'];
const MAX_TEXT = 500; // characters kept of each text field: a record is a line in a table, not a dump

// PostgreSQL cannot store a NUL character or half of a surrogate pair in JSON (cutting a text can split one).
const storable = (text) => text.slice(0, MAX_TEXT).toWellFormed().replaceAll('\0', '');

// PostgreSQL "data exception" (SQLSTATE class 22): the value itself is the problem, so trying again cannot work.
const isRefused = (e) => /^22/.test(e.code);

/**
 * One message from system.logs as the row to save, or null when it is not a valid LogRecord.
 * Keeps only the known fields, so a publisher cannot make the activity log store arbitrary data.
 */
function parseLogRecord(content, routingKey) {
  let body;
  try {
    body = JSON.parse(content.toString('utf8'));
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || body.type !== 'LogRecord') return null;
  const { messageId, occurredAt, payload: p } = body;
  if (typeof messageId !== 'string' || !messageId || messageId.length > 128) return null;
  if (!p || typeof p !== 'object' || Array.isArray(p) || LEVELS[p.level] === undefined) return null;
  const at = new Date(occurredAt);
  if (typeof occurredAt !== 'string' || Number.isNaN(at.getTime())) return null;
  const details = { messageId, routingKey };
  for (const k of TEXT_FIELDS) if (typeof p[k] === 'string') details[k] = storable(p[k]);
  for (const k of NUMBER_FIELDS) if (Number.isFinite(p[k])) details[k] = p[k];
  return { at: at.toISOString(), level: p.level, details };
}

function createLogConsumer({
  connect = (url) => require('amqplib').connect(url),
  url,
  store, // async ({ at, level, details }) => void; throws when the record could not be saved
  queue = QUEUE,
  prefetch = 20,
  retryBaseMs = 1000,
  retryMaxMs = 30000,
  log = console,
}) {
  const counts = { stored: 0, rejected: 0, storeFailures: 0 };
  let conn = null;
  let channel = null;
  let closed = false;
  let attempt = 0;
  let timer = null;

  const quietly = (fn) => { try { fn(); } catch { /* the channel is already gone */ } };

  const schedule = () => {
    if (closed || timer) return;
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** attempt) * (0.8 + Math.random() * 0.4); // with jitter
    attempt += 1;
    timer = setTimeout(() => { timer = null; open(); }, delay);
    timer.unref?.();
  };

  // The connection is gone or no longer usable: close it (the broker requeues what was not acknowledged)
  // and try again later.
  function lost() {
    const old = conn;
    conn = null;
    channel = null;
    if (old) old.close().catch(() => {});
    schedule();
  }

  async function handle(ch, msg) {
    if (msg === null) { // the broker cancelled the consumer, e.g. the queue was deleted
      if (channel === ch) lost();
      return;
    }
    const record = parseLogRecord(msg.content, msg.fields.routingKey);
    if (!record) {
      counts.rejected += 1;
      quietly(() => ch.nack(msg, false, false)); // to the dead-letter queue
      return;
    }
    try {
      await store(record);
    } catch (e) {
      if (isRefused(e)) {
        counts.rejected += 1;
        log.error(`system.logs consumer: the database refuses a record (${e.message}); moved to ${queue}.dlq`);
        quietly(() => ch.nack(msg, false, false));
        return;
      }
      counts.storeFailures += 1;
      if (channel === ch) {
        log.error(`system.logs consumer: cannot save a record (${e.message}); reconnecting later`);
        lost();
      }
      return;
    }
    counts.stored += 1;
    quietly(() => ch.ack(msg));
  }

  async function open() {
    if (closed) return;
    let c = null;
    try {
      c = await connect(url);
      if (closed) { await c.close().catch(() => {}); return; }
      c.on('error', () => {}); // 'close' follows; without a listener an 'error' would crash the process
      c.on('close', () => { if (conn === c) lost(); });
      const ch = await c.createChannel();
      ch.on('error', () => {});
      // system.logs and g4.dlx are created by the broker setup: only check that they exist.
      await ch.checkExchange(EXCHANGE);
      await ch.checkExchange(DLX);
      await ch.assertQueue(`${queue}.dlq`, { durable: true });
      await ch.bindQueue(`${queue}.dlq`, DLX, queue);
      await ch.assertQueue(queue, {
        durable: true,
        arguments: { 'x-dead-letter-exchange': DLX, 'x-dead-letter-routing-key': queue },
      });
      await ch.bindQueue(queue, EXCHANGE, '#');
      await ch.prefetch(prefetch);
      conn = c;
      channel = ch;
      await ch.consume(queue, (msg) => handle(ch, msg), { noAck: false });
      attempt = 0;
      log.log(`system.logs consumer: reading ${queue}`);
    } catch (e) {
      if (attempt === 0) log.error(`system.logs consumer: cannot read ${queue} yet (${e.message}); retrying`);
      if (c && conn === c) { conn = null; channel = null; }
      if (c) c.close().catch(() => {});
      schedule();
    }
  }

  open();

  return {
    stats: () => ({ connected: Boolean(channel), ...counts }),
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      const c = conn;
      conn = null;
      channel = null;
      if (c) await c.close().catch(() => {});
    },
  };
}

/** The consumer when CONSUME_SYSTEM_LOGS is "true" and the broker is configured (AMQP_*), otherwise null. */
function logConsumerFromEnv(env, { store, ...overrides }) {
  if (env.CONSUME_SYSTEM_LOGS !== 'true') return null;
  const url = amqpUrlFromEnv(env);
  if (!url) return null;
  return createLogConsumer({ url, store, ...overrides });
}

module.exports = { createLogConsumer, logConsumerFromEnv, parseLogRecord, isRefused, QUEUE, DLX };
