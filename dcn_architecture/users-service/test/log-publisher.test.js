// Tests for src/log-publisher.js: warnings and errors go to the shared broker's system.logs exchange, where
// G4's Users service stores them. No broker needed: amqplib's connect() is replaced by a fake.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLogPublisher, logPublisherFromEnv } = require('../src/log-publisher');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tick = () => new Promise((r) => setTimeout(r, 0));
const until = async (cond) => { for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5)); };

// A fake amqplib: connect() fails while `broker.up` is false; published messages are kept in `broker.sent`.
function fakeBroker() {
  const broker = { up: true, sent: [], connects: 0, connections: [] };
  broker.connect = jest.fn(async (url) => {
    broker.connects += 1;
    broker.lastUrl = url;
    if (!broker.up) throw new Error('ECONNREFUSED');
    const handlers = {};
    const channel = {
      publish: jest.fn((exchange, key, body, opts) => {
        if (broker.failPublish) throw new Error('channel closed');
        broker.sent.push({ exchange, key, body: JSON.parse(body.toString()), opts });
        return true;
      }),
      on: jest.fn(),
      close: jest.fn(async () => {}),
    };
    const conn = {
      createChannel: jest.fn(async () => channel),
      on: (ev, fn) => { handlers[ev] = fn; },
      close: jest.fn(async () => {}),
      drop: () => handlers.close && handlers.close(),
    };
    broker.connections.push(conn);
    return conn;
  });
  return broker;
}

const make = (broker, opts = {}) => createLogPublisher({
  connect: broker.connect, url: 'amqp://g4-platform:pw@broker:5672', service: 'users-service',
  retryBaseMs: 5, retryMaxMs: 20, ...opts,
});

afterEach(() => jest.restoreAllMocks());

describe('createLogPublisher', () => {
  test('publishes warnings and errors to system.logs as LogRecord envelopes, and ignores info', async () => {
    const broker = fakeBroker();
    const pub = make(broker);
    await until(() => pub.stats().connected);
    pub.publish({ ts: '2026-12-14T10:00:00.000Z', level: 'info', message: 'fine' });
    pub.publish({ ts: '2026-12-14T10:00:01.000Z', level: 'warn', correlationId: 'abc', method: 'GET', path: '/x', status: 404 });
    pub.publish({ level: 'error', message: 'boom' });
    expect(broker.sent).toHaveLength(2);
    const [warn, error] = broker.sent;
    expect(warn.exchange).toBe('system.logs');
    expect(warn.key).toBe('g4.users-service.warn');
    expect(error.key).toBe('g4.users-service.error');
    expect(warn.body).toEqual({
      messageId: expect.stringMatching(UUID_RE),
      type: 'LogRecord',
      occurredAt: '2026-12-14T10:00:01.000Z',
      schemaVersion: 1,
      payload: { group: 'g4', service: 'users-service', level: 'warn', correlationId: 'abc', method: 'GET', path: '/x', status: 404 },
    });
    expect(new Date(error.body.occurredAt).toISOString()).toBe(error.body.occurredAt); // set when the record has no ts
    expect(warn.opts).toMatchObject({ contentType: 'application/json', type: 'LogRecord', messageId: warn.body.messageId, persistent: true });
    await pub.close();
  });

  test('keeps records while the broker is down and sends them in order once it is up', async () => {
    const broker = fakeBroker();
    broker.up = false;
    const pub = make(broker);
    pub.publish({ level: 'warn', message: 'first' });
    pub.publish({ level: 'error', message: 'second' });
    expect(pub.stats()).toMatchObject({ connected: false, buffered: 2 });
    broker.up = true;
    await until(() => broker.sent.length === 2);
    expect(broker.sent.map((m) => m.body.payload.message)).toEqual(['first', 'second']);
    expect(pub.stats()).toMatchObject({ connected: true, buffered: 0, published: 2 });
    await pub.close();
  });

  test('keeps at most maxBuffer records, dropping the oldest, and counts the drops', async () => {
    const broker = fakeBroker();
    broker.up = false;
    const pub = make(broker, { maxBuffer: 2 });
    for (const message of ['a', 'b', 'c']) pub.publish({ level: 'warn', message });
    expect(pub.stats()).toMatchObject({ buffered: 2, dropped: 1 });
    broker.up = true;
    await until(() => broker.sent.length === 2);
    expect(broker.sent.map((m) => m.body.payload.message)).toEqual(['b', 'c']);
    await pub.close();
  });

  test('never throws into the caller: a failed publish is kept and sent after reconnecting', async () => {
    const broker = fakeBroker();
    const pub = make(broker);
    await until(() => pub.stats().connected);
    broker.failPublish = true;
    expect(() => pub.publish({ level: 'error', message: 'kept' })).not.toThrow();
    expect(pub.stats()).toMatchObject({ connected: false, buffered: 1 });
    broker.failPublish = false;
    await until(() => broker.sent.length === 1);
    expect(broker.sent[0].body.payload.message).toBe('kept');
    expect(broker.connects).toBeGreaterThanOrEqual(2);
    await pub.close();
  });

  test('reconnects when the connection closes', async () => {
    const broker = fakeBroker();
    const pub = make(broker);
    await until(() => pub.stats().connected);
    broker.connections[0].drop();
    expect(pub.stats().connected).toBe(false);
    await until(() => broker.connects === 2 && pub.stats().connected);
    pub.publish({ level: 'warn', message: 'after' });
    expect(broker.sent).toHaveLength(1);
    await pub.close();
  });

  test('stops reconnecting after close()', async () => {
    const broker = fakeBroker();
    broker.up = false;
    const pub = make(broker);
    await until(() => broker.connects >= 1);
    await pub.close();
    const after = broker.connects;
    await new Promise((r) => setTimeout(r, 60));
    expect(broker.connects).toBe(after);
  });

  test('closes a connection whose channel could not be opened, then retries', async () => {
    const broker = fakeBroker();
    const real = broker.connect;
    let first = true;
    broker.connect = jest.fn(async (url) => {
      const conn = await real(url);
      if (first) { first = false; conn.createChannel = jest.fn(async () => { throw new Error('channel refused'); }); }
      return conn;
    });
    const pub = make(broker);
    await until(() => pub.stats().connected);
    expect(broker.connections[0].close).toHaveBeenCalled();
    expect(broker.connections).toHaveLength(2);
    await pub.close();
  });

  test('minLevel error ignores warnings', async () => {
    const broker = fakeBroker();
    const pub = make(broker, { minLevel: 'error' });
    await until(() => pub.stats().connected);
    pub.publish({ level: 'warn' });
    pub.publish({ level: 'error' });
    expect(broker.sent.map((m) => m.key)).toEqual(['g4.users-service.error']);
    await pub.close();
  });
});

describe('logPublisherFromEnv', () => {
  test('is a no-op when AMQP_HOST is not set (AWS, tests)', async () => {
    const connect = jest.fn();
    const pub = logPublisherFromEnv({}, 'users-service', { connect });
    pub.publish({ level: 'error', message: 'x' });
    await tick();
    expect(connect).not.toHaveBeenCalled();
    expect(pub.stats()).toMatchObject({ enabled: false });
    await pub.close();
  });

  test('builds the URL from AMQP_* and reads the password from AMQP_PASSWORD_FILE', async () => {
    const file = path.join(os.tmpdir(), `amqp-pw-${process.pid}`);
    fs.writeFileSync(file, 'p@ss/word\r\n');
    const broker = fakeBroker();
    const pub = logPublisherFromEnv(
      { AMQP_HOST: 'broker', AMQP_USER: 'g4-platform', AMQP_PASSWORD_FILE: file, LOG_PUBLISH_MIN_LEVEL: 'error' },
      'gateway', { connect: broker.connect },
    );
    await until(() => pub.stats().connected);
    expect(broker.lastUrl).toBe('amqp://g4-platform:p%40ss%2Fword@broker:5672');
    pub.publish({ level: 'warn' });
    pub.publish({ level: 'error' });
    expect(broker.sent.map((m) => m.key)).toEqual(['g4.gateway.error']);
    await pub.close();
  });

  test('AMQP_TLS=true uses amqps on port 5671 (Amazon MQ)', async () => {
    const broker = fakeBroker();
    const pub = logPublisherFromEnv(
      { AMQP_HOST: 'b-1.mq.eu-north-1.amazonaws.com', AMQP_TLS: 'true', AMQP_USER: 'g4-platform', AMQP_PASSWORD: 'pw' },
      'users-service', { connect: broker.connect },
    );
    await until(() => broker.connects === 1);
    expect(broker.lastUrl).toBe('amqps://g4-platform:pw@b-1.mq.eu-north-1.amazonaws.com:5671');
    await pub.close();
  });
});

test('the local gateway has an identical copy of log-publisher.js', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8').replace(/\r\n/g, '\n');
  expect(read('../../local-gateway/log-publisher.js')).toBe(read('../src/log-publisher.js'));
});
