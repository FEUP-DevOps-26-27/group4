// Keeps openapi.yaml and the routes in server.js in step: every documented operation must be routed, with
// the same token requirement, and every route must be documented. Run: npm test (in local-gateway/).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

process.env.JWT_ISSUER ||= 'http://localhost:8080'; // server.js requires it; nothing is started or fetched
const { routes, matchRoute } = require('../server.js');

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const SAMPLE = { userId: '550e8400-e29b-41d4-a716-446655440000', proxy: '42/details' };
// Answered by the gateway before routing, so not in the route table.
const GATEWAY_OWN = new Set(['GET /metrics']);

// Loads the gateway spec and resolves the path items it takes from another file ($ref: '<file>#/paths/...').
function loadSpec() {
  const file = path.join(__dirname, '..', 'openapi.yaml');
  const spec = yaml.load(fs.readFileSync(file, 'utf8'));
  for (const [p, item] of Object.entries(spec.paths)) {
    if (!item.$ref) continue;
    const [refFile, pointer] = item.$ref.split('#');
    const other = yaml.load(fs.readFileSync(path.join(path.dirname(file), refFile), 'utf8'));
    const key = pointer.replace('/paths/', '').replace(/~1/g, '/').replace(/~0/g, '~');
    assert.ok(other.paths[key], `${item.$ref} does not exist`);
    spec.paths[p] = { ...other.paths[key], defaultSecurity: other.security ?? [] };
  }
  return spec;
}

const operations = (spec) => Object.entries(spec.paths).flatMap(([p, item]) => METHODS
  .filter((m) => item[m])
  .map((m) => ({ method: m.toUpperCase(), path: p, op: item[m], defaultSecurity: item.defaultSecurity ?? spec.security ?? [] })));

const concrete = (p) => p.replace(/\{(\w+)\}/g, (_, name) => SAMPLE[name] ?? 'x');

// The gateway checks the token when every way of calling the operation through it needs one: a bearerAuth
// alternative and no anonymous one ({}). A serviceKey alternative is checked by the service, not the gateway.
function needsToken({ op, defaultSecurity }) {
  const security = op.security ?? defaultSecurity;
  return security.some((alt) => 'bearerAuth' in alt) && !security.some((alt) => Object.keys(alt).length === 0);
}

test('every documented operation is routed, with the same token requirement', () => {
  for (const o of operations(loadSpec())) {
    const key = `${o.method} ${o.path}`;
    if (GATEWAY_OWN.has(key)) continue;
    const route = matchRoute(o.method, concrete(o.path));
    assert.ok(route, `${key} is documented but not routed in server.js`);
    assert.equal(route[3], needsToken(o), `${key}: token ${route[3] ? 'required' : 'not required'} in server.js, ${needsToken(o) ? 'required' : 'not required'} in openapi.yaml`);
  }
});

test('every route in server.js is documented', () => {
  const ops = operations(loadSpec());
  const toRegex = (p) => new RegExp(`^${p.replace(/\{proxy\}/g, '.+').replace(/\{\w+\}/g, '[^/]+')}$`);
  const sameMethod = (o, method) => method === 'ANY' || o.method === method;
  for (const [method, routePath] of routes) {
    const base = routePath.replace(/\/[+*]$/, '');
    if (routePath.endsWith('/+')) {
      // /x/+ forwards everything under /x/ to one service: at least one operation there must be documented.
      const documented = ops.some((o) => sameMethod(o, method) && o.path.startsWith(`${base}/`));
      assert.ok(documented, `route ${method} ${routePath}: nothing under ${base}/ is documented in openapi.yaml`);
      continue;
    }
    // An exact path, or /x/* (which also answers /x itself).
    const samples = routePath.endsWith('/*') ? [base, `${base}/42`] : [routePath];
    for (const sample of samples) {
      const documented = ops.some((o) => sameMethod(o, method) && toRegex(o.path).test(sample));
      assert.ok(documented, `route ${method} ${routePath} (e.g. ${sample}) is not documented in openapi.yaml`);
    }
  }
});

test('forwarded groups are documented with all five methods', () => {
  const spec = loadSpec();
  for (const [method, routePath] of routes.filter(([m, p]) => m === 'ANY' && p.endsWith('/*'))) {
    const prefix = routePath.slice(0, -2);
    for (const p of [prefix, `${prefix}/{proxy}`]) {
      assert.ok(spec.paths[p], `${p} missing`);
      for (const m of METHODS) assert.ok(spec.paths[p][m], `${m.toUpperCase()} ${p} missing (route ${method} ${routePath})`);
    }
  }
});
