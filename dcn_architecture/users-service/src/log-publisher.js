// Sends this service's warnings and errors to the shared broker's system.logs exchange, where G4's Users
// service stores the logs of the whole system (users-service/src/log-consumer.js). Format and routing keys:
// local-broker/README.md ("Log records").
//
// Logging must never slow down or break a request, so publish() is synchronous and never throws. While the
// broker is unreachable, records wait in a bounded in-memory buffer (the oldest are dropped when it is full)
// and the connection is retried in the background with exponential backoff.
//
// The same file is in users-service/src/ and local-gateway/ (each is its own Docker build); a test checks
// that the two copies stay identical.
const crypto = require('crypto');
const fs = require('fs');

const EXCHANGE = 'system.logs';
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

// One log record as the message that goes to system.logs: its routing key and its LogRecord envelope.
function toMessage({ ts, ...fields }, { group, service, messageId = crypto.randomUUID() }) {
  const body = {
    messageId,
    type: 'LogRecord',
    occurredAt: ts || new Date().toISOString(),
    schemaVersion: 1,
    payload: { ...fields, group, service },
  };
  return { key: `${group}.${service}.${fields.level}`, body };
}

const publishOptions = (body) => ({
  contentType: 'application/json',
  type: 'LogRecord',
  messageId: body.messageId,
  timestamp: Math.floor(Date.parse(body.occurredAt) / 1000),
  persistent: true,
});

function createLogPublisher({
  connect = (url) => require('amqplib').connect(url),
  url,
  service,
  group = 'g4',
  minLevel = 'warn',
  maxBuffer = 1000,
  retryBaseMs = 1000,
  retryMaxMs = 30000,
}) {
  const min = LEVELS[minLevel] ?? LEVELS.warn;
  const buffer = [];
  const counts = { published: 0, dropped: 0 };
  let conn = null;
  let channel = null;
  let closed = false;
  let attempt = 0;
  let timer = null;

  const keep = (msg) => {
    buffer.push(msg);
    if (buffer.length > maxBuffer) {
      buffer.shift();
      counts.dropped += 1;
    }
  };

  // Sends one message; on failure keeps it and starts reconnecting. Returns whether it was sent.
  const send = (msg) => {
    if (!channel) return false;
    try {
      channel.publish(EXCHANGE, msg.key, Buffer.from(JSON.stringify(msg.body)), publishOptions(msg.body));
      counts.published += 1;
      return true;
    } catch {
      lost();
      return false;
    }
  };

  const flush = () => {
    while (buffer.length && channel) {
      if (!send(buffer[0])) return;
      buffer.shift();
    }
  };

  const schedule = () => {
    if (closed || timer) return;
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** attempt) * (0.8 + Math.random() * 0.4); // with jitter
    attempt += 1;
    timer = setTimeout(() => { timer = null; open(); }, delay);
    timer.unref?.(); // never keeps the process (or a test run) alive
  };

  // The connection or channel is gone: forget it and try again later.
  function lost() {
    const old = conn;
    conn = null;
    channel = null;
    if (old) old.close().catch(() => {});
    schedule();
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
      conn = c;
      channel = ch;
      attempt = 0;
      flush();
    } catch {
      if (c && conn !== c) c.close().catch(() => {}); // opened, but no channel: do not leave it open
      schedule();
    }
  }

  open();

  return {
    publish(record) {
      try {
        const level = record && LEVELS[record.level] !== undefined ? record.level : null;
        if (!level || LEVELS[level] < min) return;
        const msg = toMessage(record, { group, service });
        if (buffer.length || !send(msg)) keep(msg); // keep the order: never overtake buffered records
      } catch {
        // Logging must never break the request that is being logged.
      }
    },
    stats: () => ({ enabled: true, connected: Boolean(channel), buffered: buffer.length, ...counts }),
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

const disabled = {
  publish() {},
  stats: () => ({ enabled: false, connected: false, buffered: 0, published: 0, dropped: 0 }),
  async close() {},
};

// The broker address from AMQP_HOST, AMQP_PORT, AMQP_TLS ("true": amqps, default port 5671), AMQP_USER and
// AMQP_PASSWORD or AMQP_PASSWORD_FILE. Null without AMQP_HOST.
function amqpUrlFromEnv(env) {
  if (!env.AMQP_HOST) return null;
  const tls = env.AMQP_TLS === 'true';
  const password = env.AMQP_PASSWORD_FILE
    ? fs.readFileSync(env.AMQP_PASSWORD_FILE, 'utf8').trimEnd()
    : env.AMQP_PASSWORD || '';
  const port = env.AMQP_PORT || (tls ? '5671' : '5672');
  const auth = `${encodeURIComponent(env.AMQP_USER || '')}:${encodeURIComponent(password)}`;
  return `${tls ? 'amqps' : 'amqp'}://${auth}@${env.AMQP_HOST}:${port}`;
}

// The AMQP_* variables above, and LOG_PUBLISH_MIN_LEVEL (warn). Without AMQP_HOST nothing is published
// (AWS, tests).
function logPublisherFromEnv(env, service, overrides = {}) {
  const url = amqpUrlFromEnv(env);
  if (!url) return disabled;
  return createLogPublisher({
    url,
    service,
    minLevel: env.LOG_PUBLISH_MIN_LEVEL || 'warn',
    ...overrides,
  });
}

module.exports = {
  createLogPublisher, logPublisherFromEnv, amqpUrlFromEnv, toMessage, publishOptions, EXCHANGE, LEVELS,
};
