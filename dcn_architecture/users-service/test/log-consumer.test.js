// Tests for src/log-consumer.js: the Users service reads every service's log records from the broker's
// system.logs exchange and saves them. No broker needed: amqplib's connect() is replaced by a fake.
const { createLogConsumer, logConsumerFromEnv, parseLogRecord, QUEUE, DLX } = require('../src/log-consumer');

const until = async (cond) => { for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5)); };
const quiet = { log: () => {}, error: () => {} };

const logRecord = (extra = {}, payload = {}) => ({
  messageId: 'm-1',
  type: 'LogRecord',
  occurredAt: '2026-12-15T10:00:00.000Z',
  schemaVersion: 1,
  payload: {
    group: 'g4', service: 'gateway', level: 'warn', correlationId: 'demo-1', method: 'GET', path: '/venues/42',
    upstream: 'g5', status: 401, durationMs: 3, error: 'Unauthorized', ...payload,
  },
  ...extra,
});
const message = (body, routingKey = 'g4.gateway.warn') => ({
  content: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
  fields: { routingKey },
});

// A fake amqplib: connect() fails while `broker.up` is false. `broker.deliver(msg)` hands a message to the
// consumer and waits for it to be handled; acks, nacks and the topology the consumer set up are recorded.
function fakeBroker() {
  const broker = { up: true, connects: 0, acks: [], nacks: [], calls: [], connections: [], missingExchanges: [] };
  broker.connect = jest.fn(async () => {
    broker.connects += 1;
    if (!broker.up) throw new Error('ECONNREFUSED');
    const handlers = {};
    const record = (name) => jest.fn(async (...args) => { broker.calls.push([name, ...args]); });
    const channel = {
      on: jest.fn(),
      checkExchange: jest.fn(async (name) => {
        if (broker.missingExchanges.includes(name)) throw new Error(`NOT_FOUND - no exchange '${name}'`);
        broker.calls.push(['checkExchange', name]);
      }),
      assertQueue: record('assertQueue'),
      bindQueue: record('bindQueue'),
      prefetch: record('prefetch'),
      consume: jest.fn(async (queue, onMessage, opts) => {
        broker.calls.push(['consume', queue, opts]);
        broker.onMessage = onMessage;
      }),
      ack: jest.fn((msg) => broker.acks.push(msg)),
      nack: jest.fn((msg, allUpTo, requeue) => broker.nacks.push({ msg, requeue })),
    };
    const conn = {
      createChannel: jest.fn(async () => channel),
      on: (ev, fn) => { handlers[ev] = fn; },
      close: jest.fn(async () => { conn.closed = true; }),
      drop: () => handlers.close && handlers.close(),
    };
    broker.connections.push(conn);
    return conn;
  });
  broker.deliver = (msg) => broker.onMessage(msg);
  return broker;
}

const make = (broker, opts = {}) => createLogConsumer({
  connect: broker.connect, url: 'amqp://g4-platform:pw@broker:5672', store: jest.fn(async () => {}),
  retryBaseMs: 5, retryMaxMs: 20, log: quiet, ...opts,
});

describe('parseLogRecord', () => {
  test('keeps the known fields of a LogRecord, with its message id and routing key', () => {
    expect(parseLogRecord(message(logRecord()).content, 'g4.gateway.warn')).toEqual({
      at: '2026-12-15T10:00:00.000Z',
      level: 'warn',
      details: {
        messageId: 'm-1', routingKey: 'g4.gateway.warn', group: 'g4', service: 'gateway', correlationId: 'demo-1',
        method: 'GET', path: '/venues/42', upstream: 'g5', status: 401, durationMs: 3, error: 'Unauthorized',
      },
    });
  });

  test('drops unknown fields and cuts long texts, so a publisher cannot store arbitrary data', () => {
    const { details } = parseLogRecord(message(logRecord({}, { secret: 'x', error: 'e'.repeat(2000) })).content, 'k');
    expect(details).not.toHaveProperty('secret');
    expect(details.error).toHaveLength(500);
  });

  test('removes what PostgreSQL cannot store in JSON: NUL characters and halves of a character', () => {
    const cutEmoji = `${'e'.repeat(499)}😀`; // cut at 500 characters, it would end in half an emoji
    const { details } = parseLogRecord(message(logRecord({}, { message: 'a\u0000b', error: cutEmoji, path: '/x\ud800' })).content, 'k');
    expect(details.message).toBe('ab');
    expect(details.error).toBe(`${'e'.repeat(499)}\ufffd`);
    expect(details.path).toBe('/x\ufffd');
  });

  test.each([
    ['not JSON', '{oops'],
    ['another message type', logRecord({ type: 'BookingConfirmed' })],
    ['no message id', logRecord({ messageId: undefined })],
    ['no payload', logRecord({ payload: undefined })],
    ['an unknown level', logRecord({}, { level: 'loud' })],
    ['an invalid date', logRecord({ occurredAt: 'yesterday' })],
  ])('null for %s', (_label, body) => {
    expect(parseLogRecord(message(body).content, 'k')).toBeNull();
  });
});

describe('createLogConsumer', () => {
  test('binds its queue to system.logs with #, with dead letters to g4.dlx, and reads it with acks', async () => {
    const broker = fakeBroker();
    const consumer = make(broker);
    await until(() => consumer.stats().connected);
    expect(broker.calls).toEqual(expect.arrayContaining([
      ['checkExchange', 'system.logs'],
      ['checkExchange', DLX],
      ['assertQueue', `${QUEUE}.dlq`, { durable: true }],
      ['bindQueue', `${QUEUE}.dlq`, DLX, QUEUE],
      ['assertQueue', QUEUE, { durable: true, arguments: { 'x-dead-letter-exchange': DLX, 'x-dead-letter-routing-key': QUEUE } }],
      ['bindQueue', QUEUE, 'system.logs', '#'],
      ['consume', QUEUE, { noAck: false }],
    ]));
    expect(QUEUE).toBe('g4.users.system-logs');
    await consumer.close();
  });

  test('saves a record, then acknowledges it', async () => {
    const broker = fakeBroker();
    const store = jest.fn(async () => {});
    const consumer = make(broker, { store });
    await until(() => consumer.stats().connected);
    const msg = message(logRecord());
    await broker.deliver(msg);
    expect(store).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn', at: '2026-12-15T10:00:00.000Z' }));
    expect(broker.acks).toEqual([msg]);
    expect(consumer.stats()).toMatchObject({ stored: 1, rejected: 0 });
    await consumer.close();
  });

  test('rejects a message it cannot read without requeue (to the dead-letter queue), and saves nothing', async () => {
    const broker = fakeBroker();
    const store = jest.fn(async () => {});
    const consumer = make(broker, { store });
    await until(() => consumer.stats().connected);
    const msg = message('{not json');
    await broker.deliver(msg);
    expect(store).not.toHaveBeenCalled();
    expect(broker.nacks).toEqual([{ msg, requeue: false }]);
    expect(consumer.stats().rejected).toBe(1);
    await consumer.close();
  });

  test('when saving fails it does not acknowledge, closes the connection (the broker requeues) and reconnects', async () => {
    const broker = fakeBroker();
    const store = jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue();
    const consumer = make(broker, { store });
    await until(() => consumer.stats().connected);
    await broker.deliver(message(logRecord()));
    expect(broker.acks).toHaveLength(0);
    expect(broker.connections[0].closed).toBe(true);
    await until(() => broker.connects === 2 && consumer.stats().connected);
    expect(consumer.stats()).toMatchObject({ connected: true, storeFailures: 1 });
    await consumer.close();
  });

  test('rejects a record the database refuses (to the dead-letter queue) and keeps reading, instead of retrying it forever', async () => {
    const broker = fakeBroker();
    const refused = Object.assign(new Error('unsupported Unicode escape sequence'), { code: '22P05' });
    const store = jest.fn().mockRejectedValueOnce(refused).mockResolvedValue();
    const consumer = make(broker, { store });
    await until(() => consumer.stats().connected);
    const bad = message(logRecord());
    const good = message(logRecord({ messageId: 'm-2' }));
    await broker.deliver(bad);
    await broker.deliver(good);
    expect(broker.nacks).toEqual([{ msg: bad, requeue: false }]);
    expect(broker.acks).toEqual([good]);
    expect(broker.connects).toBe(1);
    expect(consumer.stats()).toMatchObject({ connected: true, stored: 1, rejected: 1, storeFailures: 0 });
    await consumer.close();
  });

  test('keeps retrying while the broker is down or system.logs does not exist yet', async () => {
    const broker = fakeBroker();
    broker.up = false;
    const consumer = make(broker);
    await until(() => broker.connects >= 2);
    expect(consumer.stats().connected).toBe(false);
    broker.up = true;
    broker.missingExchanges = ['system.logs'];
    const before = broker.connects;
    await until(() => broker.connects > before + 1);
    expect(consumer.stats().connected).toBe(false);
    expect(broker.connections.every((c) => c.closed)).toBe(true); // a failed setup leaves no connection open
    broker.missingExchanges = [];
    await until(() => consumer.stats().connected);
    expect(consumer.stats().connected).toBe(true);
    await consumer.close();
  });

  test('reconnects when the connection drops, and stops for good on close()', async () => {
    const broker = fakeBroker();
    const consumer = make(broker);
    await until(() => consumer.stats().connected);
    broker.connections[0].drop();
    await until(() => broker.connects === 2 && consumer.stats().connected);
    expect(consumer.stats().connected).toBe(true);
    await consumer.close();
    const after = broker.connects;
    await new Promise((r) => setTimeout(r, 50));
    expect(broker.connects).toBe(after);
    expect(consumer.stats().connected).toBe(false);
  });
});

describe('logConsumerFromEnv', () => {
  const store = async () => {};

  test('off unless CONSUME_SYSTEM_LOGS is "true" and the broker is configured', () => {
    expect(logConsumerFromEnv({ AMQP_HOST: 'broker' }, { store })).toBeNull();
    expect(logConsumerFromEnv({ CONSUME_SYSTEM_LOGS: 'true' }, { store })).toBeNull();
  });

  test('connects to the broker of the AMQP_* variables', async () => {
    const broker = fakeBroker();
    const consumer = logConsumerFromEnv(
      { CONSUME_SYSTEM_LOGS: 'true', AMQP_HOST: 'broker', AMQP_USER: 'g4-platform', AMQP_PASSWORD: 'p w' },
      { store, connect: broker.connect, log: quiet },
    );
    await until(() => consumer.stats().connected);
    expect(broker.connect).toHaveBeenCalledWith('amqp://g4-platform:p%20w@broker:5672');
    await consumer.close();
  });
});
