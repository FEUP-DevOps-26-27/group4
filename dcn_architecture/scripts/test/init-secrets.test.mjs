// Tests for scripts/init-secrets.mjs. Run: node --test dcn_architecture/scripts/test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../init-secrets.mjs', import.meta.url));
const run = (dir) => execFileSync(process.execPath, [script, '--dir', dir], { encoding: 'utf8' });
const freshDir = () => mkdtempSync(join(tmpdir(), 'dcn-secrets-'));
// The secrets only: integration.env is derived from them.
const readAll = (dir) => Object.fromEntries(readdirSync(dir).filter((f) => f !== 'integration.env').sort().map((f) => [f, readFileSync(join(dir, f), 'utf8')]));

const NAMES = [
  'db_password', 'service_key', 'grafana_admin_password', 'mq_admin_password',
  'mq_g1-reviews', 'mq_g2-events', 'mq_g3-ticketing', 'mq_g3-billing', 'mq_g4-platform', 'mq_g5-places',
];

test('creates all 10 files, 32 url-safe chars each, no trailing newline', () => {
  const dir = freshDir();
  run(dir);
  const all = readAll(dir);
  assert.deepEqual(Object.keys(all), [...NAMES].sort());
  for (const [name, value] of Object.entries(all)) assert.match(value, /^[A-Za-z0-9_-]{32}$/, name);
  assert.equal(new Set(Object.values(all)).size, NAMES.length, 'every secret is different');
});

test('second run keeps every value', () => {
  const dir = freshDir();
  run(dir);
  const before = readAll(dir);
  const out = run(dir);
  assert.deepEqual(readAll(dir), before);
  assert.match(out, /kept db_password/);
});

test('refills an empty file but keeps the others', () => {
  const dir = freshDir();
  run(dir);
  const before = readAll(dir);
  writeFileSync(join(dir, 'service_key'), '');
  const out = run(dir);
  const after = readAll(dir);
  assert.match(after.service_key, /^[A-Za-z0-9_-]{32}$/);
  assert.match(out, /created service_key/);
  for (const n of NAMES.filter((n) => n !== 'service_key')) assert.equal(after[n], before[n], n);
});

test('replaces an empty folder that Docker created in place of a missing secret', () => {
  const dir = freshDir();
  mkdirSync(join(dir, 'db_password')); // what `docker compose up` leaves behind when the file is missing
  const out = run(dir);
  assert.match(readFileSync(join(dir, 'db_password'), 'utf8'), /^[A-Za-z0-9_-]{32}$/);
  assert.match(out, /created db_password/);
});

test('refuses a non-empty folder in place of a secret, naming it', () => {
  const dir = freshDir();
  mkdirSync(join(dir, 'db_password'));
  writeFileSync(join(dir, 'db_password', 'keep-me'), 'x');
  const res = spawnSync(process.execPath, [script, '--dir', dir], { encoding: 'utf8' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /db_password/);
  assert.equal(readFileSync(join(dir, 'db_password', 'keep-me'), 'utf8'), 'x');
});

test('strips a line break saved by an editor (CRLF) from a kept value', () => {
  // Postgres and Grafana read the file with shell $(...), which drops "\n" but keeps "\r".
  const dir = freshDir();
  run(dir);
  writeFileSync(join(dir, 'db_password'), 'my-own-password\r\n');
  const out = run(dir);
  assert.equal(readFileSync(join(dir, 'db_password'), 'utf8'), 'my-own-password');
  assert.match(out, /normalized db_password/);
});

test('never prints a secret value', () => {
  const dir = freshDir();
  const out = run(dir);
  for (const value of Object.values(readAll(dir))) assert.ok(!out.includes(value));
});

test('files are mode 0o644', { skip: process.platform === 'win32' && 'no POSIX modes on Windows' }, () => {
  const dir = freshDir();
  run(dir);
  for (const n of NAMES) assert.equal(statSync(join(dir, n)).mode & 0o777, 0o644, n);
});

const readEnv = (dir) => Object.fromEntries(readFileSync(join(dir, 'integration.env'), 'utf8').split('\n')
  .filter((l) => l && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

test('integration.env has each group\'s broker URL, with the password from its secret', () => {
  const dir = freshDir();
  run(dir);
  const pw = (user) => readFileSync(join(dir, `mq_${user}`), 'utf8');
  assert.deepEqual(readEnv(dir), {
    G1_BROKER_URL: `amqp://g1-reviews:${pw('g1-reviews')}@broker:5672`,
    G2_BROKER_URL: `amqp://g2-events:${pw('g2-events')}@broker:5672`,
    G3_TICKETING_BROKER_URL: `amqp://g3-ticketing:${pw('g3-ticketing')}@broker:5672`,
    G3_BILLING_BROKER_URL: `amqp://g3-billing:${pw('g3-billing')}@broker:5672`,
    G5_BROKER_URL: `amqp://g5-places:${pw('g5-places')}@broker:5672`,
  });
});

test('integration.env follows a password changed by hand, URL-encoded', () => {
  const dir = freshDir();
  run(dir);
  writeFileSync(join(dir, 'mq_g5-places'), 'p@ss/$word#1\r\n');
  run(dir);
  assert.equal(readEnv(dir).G5_BROKER_URL, 'amqp://g5-places:p%40ss%2F%24word%231@broker:5672');
});
