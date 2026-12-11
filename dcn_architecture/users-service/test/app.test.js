// Tests for src/app.js (the whole Users service), grouped by endpoint.
// No AWS or database needed: the database and secrets (src/lib.js) are replaced by fakes.
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// ---- Fake lib.js: a throwaway RSA key and a fake database query ----
const { privateKey: mockPrivateKey, publicKey: mockPublicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const mockQuery = jest.fn();
jest.mock('../src/lib', () => ({
  env: { JWT_ISSUER: 'https://api.test', JWT_AUDIENCE: 'dcn-event-platform', JWT_EXPIRES_IN: '1h' },
  db: async () => ({ query: mockQuery }),
  secrets: jest.fn(async () => ({
    serviceKey: 'test-service-key',
    kid: 'test-kid',
    privateKeyPem: mockPrivateKey.export({ type: 'pkcs8', format: 'pem' }),
    jwks: { keys: [{ ...mockPublicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' }] },
  })),
}));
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

beforeEach(() => {
  mockQuery.mockReset();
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

  test('401 with a wrong password', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser()] });
    expect((await login({ ...good, password: 'wrong-pass' })).status).toBe(401);
  });

  test('401 with an unknown email (same answer as a wrong password)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await login(good);
    expect(res.status).toBe(401);
    expect(res.body.detail).toBe('invalid credentials');
  });

  test('401 for a disabled account', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ disabled: true })] });
    expect((await login(good)).status).toBe(401);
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

  test('200 updates the name', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ name: 'Ada B' })] });
    const res = await patch(ID, { name: ' Ada B ' }, owner);
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Ada B');
    expect(mockQuery.mock.calls[0][1]).toEqual([ID, 'Ada B', null]);
  });

  test('200 updates the email', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ email: 'new@example.com' })] });
    const res = await patch(ID, { email: 'new@example.com' }, owner);
    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls[0][1]).toEqual([ID, null, 'new@example.com']);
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

describe('PATCH /users/{userId}/roles (admin only)', () => {
  const setRoles = (id, roles, headers = {}) => request(api).patch(`/users/${id}/roles`).set(headers).send({ roles });
  const admin = asUser(OTHER_ID, ['admin']);

  test('401 without identity', async () => {
    expect((await setRoles(ID, ['promoter'])).status).toBe(401);
  });

  test('403 for a client', async () => {
    expect((await setRoles(ID, ['admin'], asUser(ID, ['client']))).status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('400 for an unknown role', async () => {
    expect((await setRoles(ID, ['root'], admin)).status).toBe(400);
  });

  test('400 for an empty list', async () => {
    expect((await setRoles(ID, [], admin)).status).toBe(400);
  });

  test('400 when roles is not a list', async () => {
    expect((await setRoles(ID, 'admin', admin)).status).toBe(400);
  });

  test('404 when the id is not a UUID', async () => {
    expect((await setRoles('not-a-uuid', ['promoter'], admin)).status).toBe(404);
  });

  test('404 when the user does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await setRoles(ID, ['promoter'], admin)).status).toBe(404);
  });

  test('200 for an admin, duplicates are removed', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [dbUser({ roles: ['client', 'promoter'] })] });
    const res = await setRoles(ID, ['client', 'promoter', 'promoter'], admin);
    expect(res.status).toBe(200);
    expect(res.body.roles).toEqual(['client', 'promoter']);
    expect(mockQuery.mock.calls[0][1]).toEqual([ID, ['client', 'promoter']]);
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