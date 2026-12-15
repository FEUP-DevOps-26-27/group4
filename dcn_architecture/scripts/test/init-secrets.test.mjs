// Tests for scripts/init-secrets.mjs. Run: node --test dcn_architecture/scripts/test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../init-secrets.mjs', import.meta.url));
const NAMES = [
  'DB_PASSWORD', 'SERVICE_KEY', 'GRAFANA_ADMIN_PASSWORD', 'MQ_ADMIN_PASSWORD', 'MQ_G1_REVIEWS_PASSWORD',
  'MQ_G2_EVENTS_PASSWORD', 'MQ_G3_TICKETING_PASSWORD', 'MQ_G3_BILLING_PASSWORD', 'MQ_G4_PLATFORM_PASSWORD',
  'MQ_G5_PLACES_PASSWORD', 'G1_DB_PASSWORD', 'G1_APP_DB_PASSWORD', 'G3_TICKETING_DB_PASSWORD',
  'G3_BILLING_DB_PASSWORD', 'G5_DB_PASSWORD',
];
const RANDOM = /^[A-Za-z0-9_-]{32}$/;

const freshFile = () => join(mkdtempSync(join(tmpdir(), 'dcn-env-')), '.env');
const spawn = (file) => spawnSync(process.execPath, [script, '--file', file], { encoding: 'utf8' });
function run(file) {
  const res = spawn(file);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}
const read = (file) => Object.fromEntries(readFileSync(file, 'utf8').split('\n')
  .filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

test('creates .env from .env.example, with a different random value for every secret', () => {
  const file = freshFile();
  run(file);
  const values = read(file);
  for (const n of NAMES) assert.match(values[n], RANDOM, n);
  assert.equal(new Set(NAMES.map((n) => values[n])).size, NAMES.length);
  assert.match(readFileSync(file, 'utf8'), /^# GATEWAY_PORT=8080$/m); // the rest of the example is there too
});

test('running it again changes nothing', () => {
  const file = freshFile();
  run(file);
  const before = readFileSync(file, 'utf8');
  const out = run(file);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.match(out, /kept DB_PASSWORD/);
});

test('fills only what is empty or missing, and keeps every other line', () => {
  const file = freshFile();
  writeFileSync(file, '# mine\nGATEWAY_PORT=9999\nDB_PASSWORD=chosen-by-me\nSERVICE_KEY=\nMQ_ADMIN_PASSWORD=""\n');
  run(file);
  const text = readFileSync(file, 'utf8');
  const values = read(file);
  assert.ok(text.startsWith('# mine\nGATEWAY_PORT=9999\nDB_PASSWORD=chosen-by-me\nSERVICE_KEY='));
  assert.match(values.SERVICE_KEY, RANDOM);
  assert.match(values.MQ_ADMIN_PASSWORD, RANDOM);
  assert.match(values.G5_DB_PASSWORD, RANDOM);
  assert.equal(text.match(/^SERVICE_KEY=/gm).length, 1);
});

test('takes over the values of the old .secrets/ folder, so an existing database still opens', () => {
  const file = freshFile();
  const old = join(file, '..', '.secrets');
  mkdirSync(old);
  writeFileSync(join(old, 'db_password'), 'old-db-password\r\n');
  writeFileSync(join(old, 'mq_g3-ticketing'), 'old-g3-password');
  mkdirSync(join(old, 'service_key')); // Docker used to leave an empty folder in place of a missing file
  const out = run(file);
  const values = read(file);
  assert.equal(values.DB_PASSWORD, 'old-db-password');
  assert.equal(values.MQ_G3_TICKETING_PASSWORD, 'old-g3-password');
  assert.match(values.SERVICE_KEY, RANDOM);
  assert.match(out, /copied DB_PASSWORD from \.secrets\/db_password/);
});

test('a value in .env wins over the old .secrets/ folder', () => {
  const file = freshFile();
  mkdirSync(join(file, '..', '.secrets'));
  writeFileSync(join(file, '..', '.secrets', 'db_password'), 'old');
  writeFileSync(file, 'DB_PASSWORD=new\n');
  run(file);
  assert.equal(read(file).DB_PASSWORD, 'new');
});

test('refuses an old value that would not survive in .env or in a URL, without printing it', () => {
  const file = freshFile();
  const old = join(file, '..', '.secrets');
  mkdirSync(old);
  writeFileSync(join(old, 'mq_g5-places'), 'p@ss/$word');
  const res = spawn(file);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /MQ_G5_PLACES_PASSWORD/);
  assert.ok(!(res.stdout + res.stderr).includes('p@ss'));
});

test('writes LF line endings, so the AWS scripts can source the file', () => {
  const file = freshFile();
  writeFileSync(file, 'GATEWAY_PORT=9999\r\nDB_PASSWORD=mine\r\n');
  run(file);
  assert.ok(!readFileSync(file, 'utf8').includes('\r'));
  assert.equal(read(file).DB_PASSWORD, 'mine');
});

test('never prints a secret value', () => {
  const file = freshFile();
  const out = run(file);
  const values = read(file);
  for (const n of NAMES) assert.ok(!out.includes(values[n]), n);
});

test('only the owner can read the file', { skip: process.platform === 'win32' && 'no POSIX modes on Windows' }, () => {
  const file = freshFile();
  run(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});
