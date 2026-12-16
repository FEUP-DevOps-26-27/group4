// The Lambda that saves system.logs records on AWS (src/log-store.js), called by the Amazon MQ event source mapping.
const { createHandler, recordsOf } = require('../src/log-store');

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64');
const logRecord = (messageId, level = 'warn') => ({
  type: 'LogRecord',
  messageId,
  occurredAt: '2026-12-16T10:00:00.000Z',
  payload: { level, group: 'g4', service: 'gateway', status: 401, correlationId: `c-${messageId}` },
});
const event = (...data) => ({
  eventSource: 'aws:rmq',
  rmqMessagesByQueue: { 'g4.users.system-logs::/': data.map((d) => ({ basicProperties: {}, redelivered: false, data: d })) },
});

function setup({ store = jest.fn(async () => {}) } = {}) {
  const pool = { tag: 'pool' };
  const log = { log: jest.fn() };
  return { store, log, handler: createHandler({ pool: async () => pool, store, log }), pool };
}

test('saves every valid record of the batch, with the fields the Activity page shows', async () => {
  const { handler, store, pool } = setup();
  const res = await handler(event(b64(logRecord('m1')), b64(logRecord('m2', 'error'))));
  expect(res).toEqual({ stored: 2, rejected: 0 });
  expect(store).toHaveBeenCalledTimes(2);
  expect(store).toHaveBeenCalledWith(pool, {
    at: '2026-12-16T10:00:00.000Z',
    level: 'warn',
    details: { messageId: 'm1', group: 'g4', service: 'gateway', status: 401, correlationId: 'c-m1' },
  });
  expect(store.mock.calls[1][1].level).toBe('error');
});

test('skips records that cannot be read instead of failing the batch, which would redeliver them forever', async () => {
  const { handler, store, log } = setup();
  const res = await handler(event(b64('not json'), b64({ type: 'Other' }), 42, b64(logRecord('ok'))));
  expect(res).toEqual({ stored: 1, rejected: 3 });
  expect(store).toHaveBeenCalledTimes(1);
  const line = JSON.parse(log.log.mock.calls[0][0]);
  expect(line).toMatchObject({ level: 'info', rejected: 3 }); // not warn: it must not be forwarded as a record
});

test('throws when the database cannot be written, so the batch goes back to the queue', async () => {
  const { handler } = setup({ store: jest.fn(async () => { throw new Error('db down'); }) });
  await expect(handler(event(b64(logRecord('m1'))))).rejects.toThrow('db down');
});

test('skips a record the database refuses and saves the rest of the batch', async () => {
  const refused = Object.assign(new Error('invalid input syntax for type timestamp'), { code: '22007' });
  const { handler, store } = setup({ store: jest.fn().mockRejectedValueOnce(refused).mockResolvedValue() });
  expect(await handler(event(b64(logRecord('bad')), b64(logRecord('good'))))).toEqual({ stored: 1, rejected: 1 });
  expect(store).toHaveBeenCalledTimes(2);
});

test('does not open the database for a batch with nothing to save', async () => {
  const pool = jest.fn();
  const handler = createHandler({ pool, store: jest.fn(), log: { log: jest.fn() } });
  expect(await handler(event(b64('x')))).toEqual({ stored: 0, rejected: 1 });
  expect(await handler({})).toEqual({ stored: 0, rejected: 0 });
  expect(pool).not.toHaveBeenCalled();
});

test('reads messages from every queue in the event', () => {
  const e = { rmqMessagesByQueue: { 'a::/': [{ data: b64(logRecord('1')) }], 'b::/': [{ data: b64(logRecord('2')) }] } };
  expect(recordsOf(e).records.map((r) => r.details.messageId)).toEqual(['1', '2']);
});
