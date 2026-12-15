// Tests for the database helpers in src/lib.js used by the role and audit features.
// No database needed: the pool and its connections are fakes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROLES, normalizeRoles, audit, auditBestEffort, storeLogRecord, transaction, readSecret } = require('../src/lib');

const fakeClient = () => ({ query: jest.fn(async () => ({ rows: [] })), release: jest.fn() });

afterEach(() => jest.restoreAllMocks());

describe('readSecret', () => {
  const tmp = (name, content) => {
    const f = path.join(os.tmpdir(), `secret-${process.pid}-${name}`);
    fs.writeFileSync(f, content);
    return f;
  };

  test('reads NAME_FILE and strips a trailing newline', () => {
    expect(readSecret('DB_PASSWORD', { DB_PASSWORD_FILE: tmp('crlf', 'abc\r\n') })).toBe('abc');
  });

  test('NAME_FILE wins over NAME', () => {
    expect(readSecret('X', { X: 'from-env', X_FILE: tmp('wins', 'from-file') })).toBe('from-file');
  });

  test('falls back to NAME', () => {
    expect(readSecret('X', { X: 'v' })).toBe('v');
  });

  test('missing both is undefined', () => {
    expect(readSecret('X', {})).toBeUndefined();
  });

  test('NAME_FILE pointing at a missing file throws, naming the file', () => {
    expect(() => readSecret('X', { X_FILE: '/nope/x' })).toThrow('/nope/x');
  });
});

describe('roles', () => {
  test('are client, promoter, venue-manager and admin, in that order', () => {
    expect(ROLES).toEqual(['client', 'promoter', 'venue-manager', 'admin']);
  });

  test('normalizeRoles always keeps client, removes duplicates and unknown roles, and sorts', () => {
    expect(normalizeRoles([])).toEqual(['client']);
    expect(normalizeRoles(['admin', 'venue-manager', 'promoter', 'admin'])).toEqual(['client', 'promoter', 'venue-manager', 'admin']);
    expect(normalizeRoles(['organizer', 'root'])).toEqual(['client']);
  });
});

describe('audit', () => {
  test('writes one row with actor, target, ip and details', async () => {
    const q = fakeClient();
    await audit(q, {
      action: 'admin.roles_changed',
      actor: { user_id: 'a', email: 'a@x.io' },
      target: { user_id: 't', email: 't@x.io' },
      ip: '1.2.3.4',
      details: { after: ['client'] },
    });
    expect(q.query.mock.calls[0][0]).toMatch(/INSERT INTO audit_log/);
    expect(q.query.mock.calls[0][1]).toEqual(['admin.roles_changed', 'a', 'a@x.io', 't', 't@x.io', '1.2.3.4', '{"after":["client"]}']);
  });

  test('missing actor, target, ip and details are stored as null and {}', async () => {
    const q = fakeClient();
    await audit(q, { action: 'auth.login_failed' });
    expect(q.query.mock.calls[0][1]).toEqual(['auth.login_failed', null, null, null, null, null, '{}']);
  });

  test('throws when the write fails (admin actions must not happen unrecorded)', async () => {
    const q = { query: jest.fn().mockRejectedValue(new Error('db down')) };
    await expect(audit(q, { action: 'admin.account_disabled' })).rejects.toThrow('db down');
  });
});

describe('auditBestEffort', () => {
  test('never fails the request when the write fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const pool = { query: jest.fn().mockRejectedValue(new Error('db down')) };
    await expect(auditBestEffort(pool, { action: 'auth.login' })).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  test('now and then deletes sign-in events older than 90 days', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const pool = fakeClient();
    await auditBestEffort(pool, { action: 'auth.login' });
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(pool.query.mock.calls[1][0]).toMatch(/DELETE FROM audit_log WHERE action LIKE 'auth\.%'.*90 days/);
  });

  test('usually only writes the entry', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const pool = fakeClient();
    await auditBestEffort(pool, { action: 'auth.login' });
    expect(pool.query).toHaveBeenCalledTimes(1);
  });
});

describe('storeLogRecord', () => {
  const record = { at: '2026-12-15T10:00:00.000Z', level: 'warn', details: { messageId: 'm-1', service: 'gateway' } };

  test('saves the record as log.<level>, dated when it happened, and skips a message id already saved', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const pool = fakeClient();
    await storeLogRecord(pool, record);
    expect(pool.query).toHaveBeenCalledTimes(1);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(\(details->>'messageId'\)\) WHERE action LIKE 'log\.%' DO NOTHING/);
    expect(params).toEqual(['2026-12-15T10:00:00.000Z', 'log.warn', JSON.stringify(record.details)]);
  });

  test('throws when the database cannot be written, so the record stays on the queue', async () => {
    const pool = { query: jest.fn().mockRejectedValue(new Error('db down')) };
    await expect(storeLogRecord(pool, record)).rejects.toThrow('db down');
  });

  test('now and then deletes log records older than 7 days', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const pool = fakeClient();
    await storeLogRecord(pool, record);
    expect(pool.query.mock.calls[1][0]).toMatch(/DELETE FROM audit_log WHERE action LIKE 'log\.%'.*7 days/);
  });
});

describe('transaction', () => {
  test('commits and returns the result, then releases the connection', async () => {
    const client = fakeClient();
    const result = await transaction({ connect: async () => client }, async (c) => {
      await c.query('UPDATE users SET roles = $1', [['client']]);
      return 'done';
    });
    expect(result).toBe('done');
    expect(client.query.mock.calls.map((c) => c[0])).toEqual(['BEGIN', 'UPDATE users SET roles = $1', 'COMMIT']);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('rolls back, rethrows and still releases the connection when the work fails', async () => {
    const client = fakeClient();
    const failing = transaction({ connect: async () => client }, async () => { throw new Error('conflict'); });
    await expect(failing).rejects.toThrow('conflict');
    expect(client.query.mock.calls.map((c) => c[0])).toEqual(['BEGIN', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
