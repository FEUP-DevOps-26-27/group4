// Tests for `broker-setup.mjs --export-definitions`: the local broker's definitions file is built from the
// generated secrets, and everything except the passwords stays as agreed with the other groups.
// Run: node --test dcn_architecture/scripts/test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../broker-setup.mjs', import.meta.url));
const expected = JSON.parse(readFileSync(new URL('./fixtures/broker-definitions.expected.json', import.meta.url), 'utf8'));
const USERS = ['g1-reviews', 'g2-events', 'g3-ticketing', 'g3-billing', 'g4-platform', 'g5-places'];

function secretsDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dcn-mq-secrets-'));
  writeFileSync(join(dir, 'mq_admin_password'), 'admin-secret\n'); // a final newline must not end up in the password
  for (const u of USERS) writeFileSync(join(dir, `mq_${u}`), `secret-for-${u}`);
  return dir;
}

function exportTo(dir) {
  const out = join(dir, 'definitions.json');
  // Empty env except PATH, so a BROKER_* variable on the machine running the tests cannot change the result.
  const res = spawnSync(process.execPath, [script, '--export-definitions', out, '--secrets-dir', dir], {
    encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  return { ...res, out };
}

test('users[].password equal the files, admin first with tag administrator', () => {
  const dir = secretsDir();
  const { status, stderr, out } = exportTo(dir);
  assert.equal(status, 0, stderr);
  const defs = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(defs.users[0], { name: 'dcn_admin', password: 'admin-secret', tags: ['administrator'] });
  for (const u of USERS) assert.equal(defs.users.find((x) => x.name === u).password, `secret-for-${u}`, u);
});

test('limits, permissions, exchanges and policies are unchanged', () => {
  const dir = secretsDir();
  const { status, stderr, out } = exportTo(dir);
  assert.equal(status, 0, stderr);
  const defs = JSON.parse(readFileSync(out, 'utf8'));
  for (const u of defs.users) delete u.password;
  assert.deepEqual(defs, expected);
});

test('missing mq_g5-places exits non-zero and names the file', () => {
  const dir = secretsDir();
  rmSync(join(dir, 'mq_g5-places'));
  const { status, stderr } = exportTo(dir);
  assert.notEqual(status, 0);
  assert.match(stderr, /mq_g5-places/);
});

test('--export-definitions without --secrets-dir is refused', () => {
  const res = spawnSync(process.execPath, [script, '--export-definitions', join(tmpdir(), 'x.json')], {
    encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /--secrets-dir/);
});

// system.logs: every group (G4 included) publishes its warnings and errors there; G4's Users service stores them.
test('every group user can publish to system.logs, and only G4 (and the admin) can read it', () => {
  const dir = secretsDir();
  const { status, stderr, out } = exportTo(dir);
  assert.equal(status, 0, stderr);
  const defs = JSON.parse(readFileSync(out, 'utf8'));
  for (const p of defs.permissions) {
    if (p.user === 'dcn_admin') continue;
    assert.match('system.logs', new RegExp(p.write), `${p.user} cannot publish to system.logs`);
    const canRead = new RegExp(p.read).test('system.logs');
    assert.equal(canRead, p.user === 'g4-platform', `${p.user} ${canRead ? 'can' : 'cannot'} read system.logs`);
  }
});

test('G4 has a broker user of its own, limited like the others, with queues under g4.', () => {
  const dir = secretsDir();
  const { status, stderr, out } = exportTo(dir);
  assert.equal(status, 0, stderr);
  const defs = JSON.parse(readFileSync(out, 'utf8'));
  const user = defs.users.find((u) => u.name === 'g4-platform');
  assert.deepEqual(user && user.limits, { 'max-connections': 10, 'max-channels': 50 });
  const perm = defs.permissions.find((p) => p.user === 'g4-platform');
  assert.match('g4.demo', new RegExp(perm.configure));
  assert.doesNotMatch('g5.demo', new RegExp(perm.configure));
  assert.ok(defs.exchanges.some((e) => e.name === 'g4.dlx' && e.type === 'direct'));
  assert.ok(defs.policies.some((p) => p.name === 'dcn-g4-platform' && p.pattern === '^g4\\.'));
});
