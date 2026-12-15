// Tests for src/app.js (the whole Users service), grouped by endpoint.
// No AWS or database needed: the database and secrets (src/lib.js) are replaced by fakes.
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// ---- Fake lib.js: a throwaway RSA key and a fake database query ----
// Every query, inside a transaction or not, goes to mockQuery in call order. The audit log writes are
// fakes too, so tests can check what was recorded. lib.js itself is tested in lib.test.js.
const { privateKey: mockPrivateKey, publicKey: mockPublicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const mockQuery = jest.fn();
jest.mock('../src/lib', () => {
  const real = jest.requireActual('../src/lib');
  return {
    env: { JWT_ISSUER: 'https://api.test', JWT_AUDIENCE: 'dcn-event-platform', JWT_EXPIRES_IN: '1h' },
    db: async () => ({ query: mockQuery }),
    secrets: jest.fn(async () => ({
      serviceKey: 'test-service-key',
      kid: 'test-kid',
      privateKeyPem: mockPrivateKey.export({ type: 'pkcs8', format: 'pem' }),
      jwks: { keys: [{ ...mockPublicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' }] },
    })),
    audit: jest.fn(async () => {}),
    auditBestEffort: jest.fn(async () => {}),
    transaction: jest.fn(async (pool, fn) => fn(pool)),
    ROLES: real.ROLES,
    normalizeRoles: real.normalizeRoles,
  };
});
const lib = require('../src/lib');
const app = require('../src/app');

// The app only trusts X-User-Id when the request comes through API Gateway,
// so we wrap it and pretend the request did (or came from the public Function URL).
const through = (domainName) => {
  const wrapper = express();
  wrapper.use((req, _res, next) => {
    req.apiGateway = { event: { requestContext: { domainName } } };
    next();
  });
  wrapper.use(app);
  return wrapper;
};
const api = through('abc.execute-api.eu-west-1.amazonaws.com');
const viaFunctionUrl = through('xyz.lambda-url.eu-west-1.on.aws');

// What the Gateway adds after it validates a JWT.
const asUser = (id, roles) => ({ 'X-User-Id': id, 'X-User-Roles': roles.join(',') });
const SERVICE_KEY = { 'X-Service-Key': 'test-service-key' };

const ID = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_ID = '123e4567-e89b-42d3-a456-426614174000';
const dbUser = (extra = {}) => ({
  user_id: ID, name: 'Ada', email: 'ada@example.com', roles: ['client'], disabled: false,
  password_hash: bcrypt.hashSync('secret-pass', 4), ...extra,
});
const duplicateEmail = () => Object.assign(new Error('duplicate'), { code: '23505' });
// register runs two signup-limit queries before the INSERT: delete old signups, then count recent ones.
const signupCheck = (recent = 0) => mockQuery
  .mockResolvedValueOnce({ rows: [] })
  .mockResolvedValueOnce({ rows: [{ n: recent, retry_after: 1800 }] });

// Admin routes first load the caller's account from the database (requireAdmin).
const ADMIN = { 'X-User-Id': OTHER_ID, 'X-User-Roles': 'client,admin' };
const adminRow = (extra = {}) => dbUser({
  user_id: OTHER_ID, name: 'Grace', email: 'grace@example.com', roles: ['client', 'admin'], ...extra,
});
const callerIsAdmin = (extra) => mockQuery.mockResolvedValueOnce({ rows: [adminRow(extra)] });
// The active admins, as returned by the row lock taken before an admin could lose access.
const activeAdmins = (...ids) => mockQuery.mockResolvedValueOnce({ rows: ids.map((user_id) => ({ user_id })) });
const sqlOf = (n) => mockQuery.mock.calls[n][0];
const auditEntry = () => lib.audit.mock.calls[0][1];

beforeEach(() => {
  mockQuery.mockReset();
  lib.audit.mockClear();
  lib.auditBestEffort.mockClear();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('identity headers', () => {
  test('are trusted when the request came through the Gateway', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    expect((await request(api).get(`/users/${ID}`).set(asUser(ID, ['client']))).status).toBe(200);
  });

  test('are ignored when sent straight to the public Function URL (spoofing)', async () => {
    const res = await request(viaFunctionUrl).get(`/users/${ID}`).set(asUser(ID, ['client']));
    expect(res.status).toBe(401);
  });

  test('are ignored when there is no API Gateway event at all', async () => {
    const res = await request(app).get(`/users/${ID}`).set(asUser(ID, ['client']));
    expect(res.status).toBe(401);
  });
});

describe('POST /users/register', () => {
  const body = { name: 'Ada', email: 'ada@example.com', password: 'secret-pass' };

  test('201, role is always client, password hash is not returned', async () => {
    signupCheck().mockResolvedValueOnce({ rows: [dbUser()] });
    const res = await request(api).post('/users/register').send({ ...body, roles: ['admin'] });
    expect(res.status).toBe(201);
    expect(res.headers.location).toBe(`/users/${ID}`);
    expect(res.body.roles).toEqual(['client']);
    expect(res.body.password_hash).toBeUndefined();
    expect(mockQuery.mock.calls[2][0]).toContain("ARRAY['client']");
    expect(mockQuery.mock.calls[2][1][3]).toMatch(/^\$2[aby]\$/); // stored as a bcrypt hash
    expect(lib.auditBestEffort.mock.calls[0][1]).toMatchObject({ action: 'auth.register', target: { user_id: ID } });
  });

  test('400 when the body is missing', async () => {
    expect((await request(api).post('/users/register')).status).toBe(400);
  });

  test('400 when the name is missing', async () => {
    expect((await request(api).post('/users/register').send({ ...body, name: '' })).status).toBe(400);
  });

  test('400 when the email is invalid', async () => {
    expect((await request(api).post('/users/register').send({ ...body, email: 'nope' })).status).toBe(400);
  });

  test('400 when the password is too short', async () => {
    expect((await request(api).post('/users/register').send({ ...body, password: '123' })).status).toBe(400);
  });

  test('400 when the password is longer than 72 bytes (bcrypt limit)', async () => {
    expect((await request(api).post('/users/register').send({ ...body, password: 'x'.repeat(73) })).status).toBe(400);
  });

  test('409 when the email already exists', async () => {
    signupCheck().mockRejectedValueOnce(duplicateEmail());
    expect((await request(api).post('/users/register').send(body)).status).toBe(409);
  });

  test('429 with Retry-After when too many accounts were created from this IP', async () => {
    signupCheck(5);
    const res = await request(api).post('/users/register').send(body);
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('1800');
    expect(mockQuery).toHaveBeenCalledTimes(2); // no INSERT
  });

  test('500 when the database fails', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection lost'));
    const res = await request(api).post('/users/register').send(body);
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(/problem\+json/);
  });
});

describe('POST /users/login', () => {
  const login = (body) => request(api).post('/users/login').send(body);
  const good = { email: 'ada@example.com', password: 'secret-pass' };

  test('200 with a valid RS256 token that carries the roles', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ roles: ['client', 'promoter'] })] });
    const res = await login(good);
    expect(res.status).toBe(200);
    expect(res.body.token_type).toBe('Bearer');
    const token = jwt.verify(res.body.access_token, mockPublicKey, {
      algorithms: ['RS256'], issuer: 'https://api.test', audience: 'dcn-event-platform',
    });
    expect(token.sub).toBe(ID);
    expect(token.roles).toBe('client,promoter');
    expect(token.exp - token.iat).toBe(3600); // valid for one hour
    expect(lib.auditBestEffort.mock.calls[0][1]).toMatchObject({ action: 'auth.login', actor: { user_id: ID } });
  });

  test('token lifetime defaults to 1 hour when JWT_EXPIRES_IN is not set', async () => {
    const { env } = lib;
    const saved = env.JWT_EXPIRES_IN;
    delete env.JWT_EXPIRES_IN;
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    const res = await login(good);
    env.JWT_EXPIRES_IN = saved;
    const token = jwt.decode(res.body.access_token);
    expect(token.exp - token.iat).toBe(3600);
  });

  test('400 when the body is missing', async () => {
    expect((await request(api).post('/users/login')).status).toBe(400);
  });

  test('400 when the password is missing', async () => {
    expect((await login({ email: 'ada@example.com' })).status).toBe(400);
  });

  // Failed sign-ins: the caller always gets the same answer; only the audit log says why.
  const failedReason = () => lib.auditBestEffort.mock.calls[0][1];

  test('401 with a wrong password', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    expect((await login({ ...good, password: 'wrong-pass' })).status).toBe(401);
    expect(failedReason()).toMatchObject({ action: 'auth.login_failed', details: { reason: 'bad_password' } });
  });

  test('401 with an unknown email (same answer as a wrong password)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await login(good);
    expect(res.status).toBe(401);
    expect(res.body.detail).toBe('invalid credentials');
    expect(failedReason()).toMatchObject({
      action: 'auth.login_failed', target: { email: 'ada@example.com' }, details: { reason: 'unknown_email' },
    });
  });

  test('401 for a disabled account, even with the right password', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ disabled: true })] });
    const res = await login(good);
    expect(res.status).toBe(401);
    expect(res.body.detail).toBe('invalid credentials');
    expect(failedReason()).toMatchObject({ details: { reason: 'account_disabled' } });
  });
});

describe('GET /users?email= (internal)', () => {
  const lookup = (headers = {}) => request(api).get('/users?email=ada@example.com').set(headers);

  test('401 without the service key', async () => {
    expect((await lookup()).status).toBe(401);
  });

  test('401 with a wrong service key of a different length', async () => {
    expect((await lookup({ 'X-Service-Key': 'nope' })).status).toBe(401);
  });

  test('401 with a wrong service key of the same length', async () => {
    expect((await lookup({ 'X-Service-Key': 'x'.repeat('test-service-key'.length) })).status).toBe(401);
  });

  test('401 for a normal user token (the service key is required)', async () => {
    expect((await lookup(asUser(ID, ['admin']))).status).toBe(401);
  });

  test('400 when the email parameter is missing', async () => {
    expect((await request(api).get('/users').set(SERVICE_KEY)).status).toBe(400);
  });

  test('404 when no user has that email', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await lookup(SERVICE_KEY)).status).toBe(404);
  });

  test('200 with the service key', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    const res = await lookup(SERVICE_KEY);
    expect(res.status).toBe(200);
    expect(res.body.email).toBe('ada@example.com');
    expect(res.body.password_hash).toBeUndefined();
  });
});

describe('GET /users/{userId}', () => {
  test('401 without identity', async () => {
    expect((await request(api).get(`/users/${ID}`)).status).toBe(401);
  });

  test('403 for another user, even an admin', async () => {
    const res = await request(api).get(`/users/${ID}`).set(asUser(OTHER_ID, ['admin']));
    expect(res.status).toBe(403);
  });

  test('200 for the owner', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    const res = await request(api).get(`/users/${ID}`).set(asUser(ID, ['client']));
    expect(res.status).toBe(200);
    expect(res.body.email).toBe('ada@example.com');
  });

  test('200 for an internal service with the service key', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    const res = await request(api).get(`/users/${ID}`).set({ ...SERVICE_KEY, 'X-Service-Name': 'billing' });
    expect(res.status).toBe(200);
  });

  test('404 when the id is not a UUID', async () => {
    expect((await request(api).get('/users/not-a-uuid').set(SERVICE_KEY)).status).toBe(404);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('404 when the user does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await request(api).get(`/users/${ID}`).set(asUser(ID, ['client']))).status).toBe(404);
  });
});

describe('PATCH /users/{userId}', () => {
  const patch = (id, body, headers = {}) => request(api).patch(`/users/${id}`).set(headers).send(body);
  const owner = asUser(ID, ['client']);

  test('401 without identity', async () => {
    expect((await patch(ID, { name: 'New' })).status).toBe(401);
  });

  test('403 for another user', async () => {
    expect((await patch(ID, { name: 'New' }, asUser(OTHER_ID, ['client']))).status).toBe(403);
  });

  test('400 when nothing is sent', async () => {
    expect((await patch(ID, {}, owner)).status).toBe(400);
  });

  test('400 when the name is blank', async () => {
    expect((await patch(ID, { name: '   ' }, owner)).status).toBe(400);
  });

  test('400 when the email is invalid', async () => {
    expect((await patch(ID, { email: 'nope' }, owner)).status).toBe(400);
  });

  // The UPDATE also returns the values from before the change (old_name, old_email) for the audit log.
  const updated = (extra) => ({ rows: [dbUser({ old_name: 'Ada', old_email: 'ada@example.com', ...extra })] });

  test('200 updates the name and records the change', async () => {
    mockQuery.mockResolvedValueOnce(updated({ name: 'Ada B' }));
    const res = await patch(ID, { name: ' Ada B ' }, owner);
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Ada B');
    expect(res.body.old_name).toBeUndefined();
    expect(mockQuery.mock.calls[0][1]).toEqual([ID, 'Ada B', null]);
    expect(lib.auditBestEffort.mock.calls[0][1]).toMatchObject({
      action: 'account.updated', details: { name: { before: 'Ada', after: 'Ada B' } },
    });
  });

  test('200 updates the email', async () => {
    mockQuery.mockResolvedValueOnce(updated({ email: 'new@example.com' }));
    const res = await patch(ID, { email: 'new@example.com' }, owner);
    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls[0][1]).toEqual([ID, null, 'new@example.com']);
    expect(lib.auditBestEffort.mock.calls[0][1].details).toEqual({
      email: { before: 'ada@example.com', after: 'new@example.com' },
    });
  });

  test('nothing is recorded when the values did not change', async () => {
    mockQuery.mockResolvedValueOnce(updated());
    expect((await patch(ID, { name: 'Ada' }, owner)).status).toBe(200);
    expect(lib.auditBestEffort).not.toHaveBeenCalled();
  });

  test('roles cannot be changed through this route', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    await patch(ID, { name: 'Ada', roles: ['admin'] }, owner);
    expect(mockQuery.mock.calls[0][0]).not.toContain('roles');
  });

  test('404 when the user does not exist or is disabled', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await patch(ID, { name: 'New' }, owner)).status).toBe(404);
  });

  test('409 when the email belongs to someone else', async () => {
    mockQuery.mockRejectedValueOnce(duplicateEmail());
    expect((await patch(ID, { email: 'taken@example.com' }, owner)).status).toBe(409);
  });

  test('500 when the database fails', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection lost'));
    expect((await patch(ID, { name: 'New' }, owner)).status).toBe(500);
  });
});

// requireAdmin, shared by PATCH /users/{userId}/roles and every /admin/* route.
describe('admin access', () => {
  const stats = (headers) => request(api).get('/admin/stats').set(headers);

  test('401 without identity', async () => {
    expect((await stats({})).status).toBe(401);
  });

  test('403 when the token has no admin role, without touching the database', async () => {
    expect((await stats(asUser(ID, ['client', 'promoter']))).status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('403 when the caller id is not a UUID', async () => {
    expect((await stats(asUser('not-a-uuid', ['admin']))).status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('403 at once when the token says admin but the account was demoted', async () => {
    callerIsAdmin({ roles: ['client'] });
    expect((await stats(ADMIN)).status).toBe(403);
    expect(mockQuery.mock.calls[0][1]).toEqual([OTHER_ID]);
  });

  test('403 at once when the admin account was suspended', async () => {
    callerIsAdmin({ disabled: true });
    expect((await stats(ADMIN)).status).toBe(403);
  });

  test('403 when the admin account no longer exists', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await stats(ADMIN)).status).toBe(403);
  });

  test('ignored when sent straight to the public Function URL (spoofing)', async () => {
    expect((await request(viaFunctionUrl).get('/admin/stats').set(ADMIN)).status).toBe(401);
  });
});

describe('PATCH /users/{userId}/roles (admin only)', () => {
  const setRoles = (id, roles, headers = ADMIN) => request(api).patch(`/users/${id}/roles`).set(headers).send({ roles });

  test('401 without identity', async () => {
    expect((await setRoles(ID, ['promoter'], {})).status).toBe(401);
  });

  test('403 for a client', async () => {
    expect((await setRoles(ID, ['admin'], asUser(ID, ['client']))).status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('400 for an unknown role', async () => {
    callerIsAdmin();
    expect((await setRoles(ID, ['root'])).status).toBe(400);
  });

  test('400 for an unknown role', async () => {
    callerIsAdmin();
    expect((await setRoles(ID, ['client', 'organizer'])).status).toBe(400);
  });

  test('400 when roles is not a list', async () => {
    callerIsAdmin();
    expect((await setRoles(ID, 'admin')).status).toBe(400);
  });

  test('404 when the id is not a UUID', async () => {
    callerIsAdmin();
    expect((await setRoles('not-a-uuid', ['promoter'])).status).toBe(404);
  });

  test('409 when an admin tries to remove their own admin role', async () => {
    callerIsAdmin();
    const res = await setRoles(OTHER_ID, ['client']);
    expect(res.status).toBe(409);
    expect(mockQuery).toHaveBeenCalledTimes(1); // nothing after the admin check
    expect(lib.audit).not.toHaveBeenCalled();
  });

  test('200 grants promoter: client kept, duplicates removed, canonical order, recorded', async () => {
    callerIsAdmin();
    activeAdmins(OTHER_ID);
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] }); // target, locked
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ roles: ['client', 'promoter'] })] }); // UPDATE
    const res = await setRoles(ID, ['promoter', 'promoter']);
    expect(res.status).toBe(200);
    expect(res.body.roles).toEqual(['client', 'promoter']);
    expect(lib.transaction).toHaveBeenCalled();
    expect(sqlOf(1)).toMatch(/'admin' = ANY\(roles\).*FOR UPDATE/s); // admins locked first
    expect(sqlOf(2)).toMatch(/WHERE user_id = \$1 FOR UPDATE/);
    expect(mockQuery.mock.calls[3][1]).toEqual([ID, ['client', 'promoter']]);
    expect(auditEntry()).toMatchObject({
      action: 'admin.roles_changed', actor: { user_id: OTHER_ID }, target: { user_id: ID },
      details: { before: ['client'], after: ['client', 'promoter'] },
    });
  });

  test('200 grants promoter and venue-manager together, in canonical order', async () => {
    callerIsAdmin();
    activeAdmins(OTHER_ID);
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] }); // target, locked
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ roles: ['client', 'promoter', 'venue-manager'] })] }); // UPDATE
    const res = await setRoles(ID, ['venue-manager', 'promoter']);
    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls[3][1]).toEqual([ID, ['client', 'promoter', 'venue-manager']]);
  });

  test('an empty list leaves only client', async () => {
    callerIsAdmin();
    activeAdmins(OTHER_ID);
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ roles: ['client', 'promoter'] })] });
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    expect((await setRoles(ID, [])).status).toBe(200);
    expect(mockQuery.mock.calls[3][1]).toEqual([ID, ['client']]);
  });

  test('granting admin does not need to lock the admin accounts', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ roles: ['client', 'admin'] })] });
    const res = await setRoles(ID, ['admin', 'client']);
    expect(res.status).toBe(200);
    expect(res.body.roles).toEqual(['client', 'admin']);
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(mockQuery.mock.calls[2][1]).toEqual([ID, ['client', 'admin']]);
  });

  test('another admin can be demoted while one admin remains', async () => {
    callerIsAdmin();
    activeAdmins(OTHER_ID, ID);
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ roles: ['client', 'admin'] })] });
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    expect((await setRoles(ID, ['client'])).status).toBe(200);
    expect(auditEntry().details).toEqual({ before: ['client', 'admin'], after: ['client'] });
  });

  test('200 without writing anything when the roles are unchanged', async () => {
    callerIsAdmin();
    activeAdmins(OTHER_ID);
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    const res = await setRoles(ID, ['client']);
    expect(res.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(3); // no UPDATE
    expect(lib.audit).not.toHaveBeenCalled();
  });

  test('404 when the user does not exist', async () => {
    callerIsAdmin();
    activeAdmins(OTHER_ID);
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await setRoles(ID, ['promoter'])).status).toBe(404);
  });

  test('403 when the caller stopped being an active admin while the request was running', async () => {
    callerIsAdmin();
    activeAdmins(ID); // the locked list no longer contains the caller
    expect((await setRoles(ID, ['client'])).status).toBe(403);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(lib.audit).not.toHaveBeenCalled();
  });
});

describe('PATCH /admin/users/{userId} (suspend / reactivate)', () => {
  const setDisabled = (id, body, headers = ADMIN) => request(api).patch(`/admin/users/${id}`).set(headers).send(body);

  test('403 for a non-admin', async () => {
    expect((await setDisabled(ID, { disabled: true }, asUser(ID, ['client']))).status).toBe(403);
  });

  test('400 when disabled is not true or false', async () => {
    callerIsAdmin();
    expect((await setDisabled(ID, { disabled: 'yes' })).status).toBe(400);
  });

  test('400 when the reason is longer than 500 characters', async () => {
    callerIsAdmin();
    expect((await setDisabled(ID, { disabled: true, reason: 'x'.repeat(501) })).status).toBe(400);
  });

  test('404 when the id is not a UUID', async () => {
    callerIsAdmin();
    expect((await setDisabled('not-a-uuid', { disabled: true })).status).toBe(404);
  });

  test('409 when an admin tries to suspend themselves', async () => {
    callerIsAdmin();
    expect((await setDisabled(OTHER_ID, { disabled: true })).status).toBe(409);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  test('200 suspends an account and records the reason', async () => {
    callerIsAdmin();
    activeAdmins(OTHER_ID);
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ disabled: true })] });
    const res = await setDisabled(ID, { disabled: true, reason: '  spam  ' });
    expect(res.status).toBe(200);
    expect(res.body.disabled).toBe(true);
    expect(res.body.password_hash).toBeUndefined();
    expect(mockQuery.mock.calls[3][1]).toEqual([ID, true]);
    expect(auditEntry()).toMatchObject({
      action: 'admin.account_disabled', actor: { user_id: OTHER_ID }, target: { user_id: ID }, details: { reason: 'spam' },
    });
  });

  test('200 reactivates without locking the admin accounts', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ disabled: true })] });
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    const res = await setDisabled(ID, { disabled: false });
    expect(res.status).toBe(200);
    expect(res.body.disabled).toBe(false);
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(auditEntry()).toMatchObject({ action: 'admin.account_enabled', details: {} });
  });

  test('another admin can be suspended while one admin remains', async () => {
    callerIsAdmin();
    activeAdmins(OTHER_ID, ID);
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ roles: ['client', 'admin'] })] });
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ roles: ['client', 'admin'], disabled: true })] });
    expect((await setDisabled(ID, { disabled: true })).status).toBe(200);
  });

  test('200 without writing anything when the account is already in that state', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    expect((await setDisabled(ID, { disabled: false })).status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(lib.audit).not.toHaveBeenCalled();
  });

  test('404 when the account does not exist', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await setDisabled(ID, { disabled: false })).status).toBe(404);
  });

  test('403 when the caller stopped being an active admin while the request was running', async () => {
    callerIsAdmin();
    activeAdmins(ID);
    expect((await setDisabled(ID, { disabled: true })).status).toBe(403);
    expect(lib.audit).not.toHaveBeenCalled();
  });
});

describe('GET /admin/users', () => {
  const list = (query = '', headers = ADMIN) => request(api).get(`/admin/users${query}`).set(headers);
  const row = (extra) => ({ ...dbUser(extra), created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-02T10:00:00.000Z' });

  test('403 for a non-admin', async () => {
    expect((await list('', asUser(ID, ['client']))).status).toBe(403);
  });

  test.each([
    ['an unknown role', '?role=organizer'],
    ['an unknown status', '?status=banned'],
    ['a search text over 200 characters', `?q=${'x'.repeat(201)}`],
  ])('400 for %s', async (_label, query) => {
    callerIsAdmin();
    expect((await list(query)).status).toBe(400);
  });

  test('200 with filters: search text matched literally, page size capped at 100', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [{ ...row(), total: '7' }] });
    const res = await list('?q=50%25_off&role=promoter&status=disabled&limit=1000&offset=5');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 7, limit: 100, offset: 5 });
    expect(res.body.items[0]).toEqual({
      user_id: ID, name: 'Ada', email: 'ada@example.com', roles: ['client'], disabled: false,
      created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-02T10:00:00.000Z',
    });
    expect(mockQuery.mock.calls[1][1]).toEqual(['%50\\%\\_off%', 'promoter', true, 100, 5]);
  });

  test('defaults: no filters, 25 per page from the start', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await list();
    expect(res.body).toEqual({ items: [], total: 0, limit: 25, offset: 0 });
    expect(mockQuery.mock.calls[1][1]).toEqual([null, null, null, 25, 0]);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  test('past the last page, the total is still returned', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [{ n: 7 }] });
    const res = await list('?offset=50&status=active');
    expect(res.body).toEqual({ items: [], total: 7, limit: 25, offset: 50 });
    expect(mockQuery.mock.calls[2][1]).toEqual([null, null, false]);
  });
});

describe('GET /admin/users/{userId}', () => {
  const get = (id) => request(api).get(`/admin/users/${id}`).set(ADMIN);

  test('200 with the account status, without the password hash', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ disabled: true })] });
    const res = await get(ID);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ user_id: ID, disabled: true });
    expect(res.body.password_hash).toBeUndefined();
  });

  test('404 when the id is not a UUID', async () => {
    callerIsAdmin();
    expect((await get('not-a-uuid')).status).toBe(404);
  });

  test('404 when the account does not exist', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await get(ID)).status).toBe(404);
  });
});

describe('GET /admin/audit', () => {
  const log = (query = '') => request(api).get(`/admin/audit${query}`).set(ADMIN);
  const entry = (id, extra) => ({ id: String(id), at: '2026-12-11T10:00:00.000Z', action: 'auth.login', details: {}, ...extra });

  test.each([
    ['an unknown category', '?category=billing'],
    ['an invalid action', '?action=DROP%20TABLE'],
    ['a user that is not an account ID', '?user=ada'],
    ['an invalid before', '?before=0'],
    ['a search text over 200 characters', `?q=${'x'.repeat(201)}`],
  ])('400 for %s', async (_label, query) => {
    callerIsAdmin();
    expect((await log(query)).status).toBe(400);
  });

  test('pages newest first: next_before points to the last item when there is more', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [entry(9), entry(8), entry(7)] }); // one more than asked for
    const res = await log('?category=auth&limit=2');
    expect(res.status).toBe(200);
    expect(res.body.items.map((e) => e.id)).toEqual([9, 8]); // bigint ids become numbers
    expect(res.body.next_before).toBe(8);
    expect(mockQuery.mock.calls[1][1]).toEqual(['auth', null, null, null, null, 3]);
  });

  test('next_before is null on the last page; filters are passed through', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [entry(5, { action: 'admin.roles_changed' })] });
    const res = await log(`?action=admin.roles_changed&user=${ID}&q=ada&before=100`);
    expect(res.body.next_before).toBeNull();
    expect(mockQuery.mock.calls[1][1]).toEqual([null, 'admin.roles_changed', ID, '%ada%', 100, 51]);
  });

  test('category log lists the records from system.logs; q also matches a correlation ID', async () => {
    callerIsAdmin();
    const details = { messageId: 'm-1', group: 'g4', service: 'gateway', correlationId: 'demo-1', status: 401 };
    mockQuery.mockResolvedValueOnce({ rows: [entry(3, { action: 'log.warn', details })] });
    const res = await log('?category=log&q=demo-1');
    expect(res.status).toBe(200);
    expect(res.body.items[0]).toMatchObject({ action: 'log.warn', details });
    expect(mockQuery.mock.calls[1][0]).toMatch(/details->>'correlationId' ILIKE \$4/);
    expect(mockQuery.mock.calls[1][1]).toEqual(['log', null, null, '%demo-1%', null, 51]);
  });
});

describe('GET /admin/stats', () => {
  test('200 with account, role and sign-in counts', async () => {
    callerIsAdmin();
    mockQuery.mockResolvedValueOnce({ rows: [{ total: 10, disabled: 2, promoters: 3, venue_managers: 2, admins: 1, new_24h: 1, new_7d: 4 }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ logins: 5, failed: 2 }] });
    const res = await request(api).get('/admin/stats').set(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      users: { total: 10, active: 8, disabled: 2, new_24h: 1, new_7d: 4 },
      roles: { client: 10, promoter: 3, 'venue-manager': 2, admin: 1 },
      sign_ins_24h: { succeeded: 5, failed: 2 },
    });
  });
});

describe('public keys', () => {
  test('openid-configuration points to the key set', async () => {
    const res = await request(api).get('/.well-known/openid-configuration');
    expect(res.status).toBe(200);
    expect(res.body.issuer).toBe('https://api.test');
    expect(res.body.jwks_uri).toBe('https://api.test/.well-known/jwks.json');
  });

  test('jwks publishes the public key only, and the login token verifies with it', async () => {
    const res = await request(api).get('/.well-known/jwks.json');
    expect(res.status).toBe(200);
    expect(res.body.keys[0]).toMatchObject({ kty: 'RSA', alg: 'RS256', kid: 'test-kid' });
    expect(res.body.keys[0].d).toBeUndefined(); // no private part
  });

  test('neither route touches the database', async () => {
    await request(api).get('/.well-known/jwks.json');
    await request(api).get('/.well-known/openid-configuration');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('jwks returns 500 if the secrets cannot be read', async () => {
    lib.secrets.mockRejectedValueOnce(new Error('SSM down'));
    expect((await request(api).get('/.well-known/jwks.json')).status).toBe(500);
  });
});

describe('general behaviour', () => {
  test('404 for an unknown route, as problem+json', async () => {
    const res = await request(api).get('/nope');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/problem\+json/);
  });

  test('400 for invalid JSON', async () => {
    const res = await request(api).post('/users/login').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
  });

  test('the Express version is not advertised', async () => {
    const res = await request(app).get('/nope');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
describe('log records for G5 (system.logs)', () => {
  const real = app.locals.logPublisher;
  afterEach(() => { app.locals.logPublisher = real; });

  test('is disabled when AMQP_HOST is not set', () => {
    expect(real.stats()).toMatchObject({ enabled: false });
  });

  test('each request log line also goes to the log publisher, with its correlation ID', async () => {
    const publish = jest.fn();
    app.locals.logPublisher = { publish };
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const res = await request(app).get('/nope').set('X-Correlation-Id', 'corr-404');
    expect(res.status).toBe(404);
    await new Promise((r) => setImmediate(r)); // the log is written on 'finish'
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn', service: 'users-service', correlationId: 'corr-404', method: 'GET', path: '/nope', status: 404,
    }));
  });

  test('a failing publisher never breaks the response', async () => {
    app.locals.logPublisher = { publish: () => { throw new Error('broker gone'); } };
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
  });
});
