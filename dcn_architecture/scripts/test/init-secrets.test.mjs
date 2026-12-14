// Tests for scripts/init-secrets.mjs. Run: node --test dcn_architecture/scripts/test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../init-secrets.mjs', import.meta.url));
const run = (dir) => execFileSync(process.execPath, [script, '--dir', dir], { encoding: 'utf8' });
const freshDir = () => mkdtempSync(join(tmpdir(), 'dcn-secrets-'));
const readAll = (dir) => Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), 'utf8')]));

const NAMES = [
  'db_password', 'service_key', 'grafana_admin_password', 'mq_admin_password',
  'mq_g1-reviews', 'mq_g2-events', 'mq_g3-ticketing', 'mq_g3-billing', 'mq_g5-places',
];

test('creates all 9 files, 32 url-safe chars each, no trailing newline', () => {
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
