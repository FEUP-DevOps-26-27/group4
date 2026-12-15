// Tests for src/log-forwarder.js, the Lambda that sends the Users service's warnings and errors from CloudWatch
// Logs to the broker's system.logs exchange. No AWS and no broker: the event is built here, connect() is a fake.
const zlib = require('zlib');
const { createHandler } = require('../src/log-forwarder');

const event = (messages, extra = {}) => ({
  awslogs: {
    data: zlib.gzipSync(JSON.stringify({
      messageType: 'DATA_MESSAGE', logGroup: 'users', logStream: 's',
      logEvents: messages.map((message, i) => ({ id: `event-${i}`, timestamp: 1765792800000 + i, message })), ...extra,
    })).toString('base64'),
  },
});
// The Lambda runtime's text format: "<time>\t<request id>\t<level>\t<what was logged>\n".
const line = (record) => `2026-12-15T10:00:00.000Z\tb7aa64af-0795\tINFO\t${JSON.stringify(record)}\n`;
const warn = { ts: '2026-12-15T10:00:00.000Z', level: 'warn', service: 'users-service', correlationId: 'c1', method: 'POST', path: '/users/login', status: 401 };

function fake({ confirm = async () => {}, connect } = {}) {
  const f = { sent: [], urls: [], closed: 0 };
  f.connect = connect || (async (url) => {
    f.urls.push(url);
    return {
      on() {},
      createConfirmChannel: async () => ({
        on() {},
        publish: (exchange, key, body, opts) => { f.sent.push({ exchange, key, body: JSON.parse(body), opts }); return true; },
        waitForConfirms: confirm,
      }),
      close: async () => { f.closed += 1; },
    };
  });
  return f;
}
const handlerFor = (f, getPassword = async () => 'p@ss') => createHandler({
  connect: f.connect, getPassword, endpoint: 'amqps://b-1.mq.example:5671', user: 'g4-platform',
});

beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

test('sends warning and error records as LogRecord envelopes, then closes the connection', async () => {
  const f = fake();
  await handlerFor(f)(event([line(warn), line({ ...warn, level: 'error', status: 500 })]));
  expect(f.urls).toEqual(['amqps://g4-platform:p%40ss@b-1.mq.example:5671']);
  expect(f.sent.map((m) => [m.exchange, m.key])).toEqual([
    ['system.logs', 'g4.users-service.warn'], ['system.logs', 'g4.users-service.error'],
  ]);
  const { ts, ...fields } = warn;
  expect(f.sent[0].body).toEqual({
    messageId: expect.any(String), type: 'LogRecord', occurredAt: ts, schemaVersion: 1, payload: { ...fields, group: 'g4' },
  });
  expect(f.sent[0].opts).toMatchObject({ type: 'LogRecord', persistent: true, messageId: f.sent[0].body.messageId });
  expect(f.closed).toBe(1);
});

test('ignores info records, stack traces and other lines, and does not connect for them', async () => {
  const f = fake();
  await handlerFor(f)(event([
    line({ ...warn, level: 'info' }), 'ERROR\tError: boom { not json\n    at x (index.js:1)', 'START RequestId: warn', line({ level: 'warn' }),
  ]));
  expect(f.urls).toEqual([]);
});

test('ignores the test message CloudWatch sends when the subscription is created', async () => {
  const f = fake();
  await handlerFor(f)(event([line(warn)], { messageType: 'CONTROL_MESSAGE' }));
  expect(f.urls).toEqual([]);
});

test('a retried batch has the same message IDs, and different lines have different ones', async () => {
  const f = fake();
  const batch = event([line(warn), line(warn)]);
  await handlerFor(f)(batch);
  await handlerFor(f)(batch);
  const ids = f.sent.map((m) => m.body.messageId);
  expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(ids.slice(0, 2)).toEqual(ids.slice(2));
  expect(ids[0]).not.toBe(ids[1]);
});

test('fails when the broker does not confirm, so Lambda retries, and still closes', async () => {
  const f = fake({ confirm: async () => { throw new Error('nacked'); } });
  await expect(handlerFor(f)(event([line(warn)]))).rejects.toThrow('nacked');
  expect(f.closed).toBe(1);
});

test('reads the password once, and again after a failed connection (it may have changed)', async () => {
  const getPassword = jest.fn(async () => 'pw');
  let up = true;
  const ok = fake();
  const f = { connect: async (url) => { if (!up) throw new Error('ACCESS_REFUSED'); return ok.connect(url); } };
  const handler = handlerFor(f, getPassword);
  await handler(event([line(warn)]));
  await handler(event([line(warn)]));
  expect(getPassword).toHaveBeenCalledTimes(1);
  up = false;
  await expect(handler(event([line(warn)]))).rejects.toThrow('ACCESS_REFUSED');
  up = true;
  await handler(event([line(warn)]));
  expect(getPassword).toHaveBeenCalledTimes(2);
});
