// .env.example must list every variable the compose files read, so that a fresh clone plus a filled-in .env is
// enough to start. Run: node --test dcn_architecture/scripts/test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const root = new URL('../../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

const FILES = [
  'compose.yaml', 'compose.integration.yaml', 'dcn_architecture/compose.yaml', 'dcn_architecture/local-broker/compose.yaml',
  ...readdirSync(new URL('integration/', root)).map((f) => `integration/${f}`),
];
// Set by Docker Compose itself.
const NOT_OURS = ['COMPOSE_PROJECT_NAME'];

const withoutComments = (text) => text.replace(/^\s*#.*$/gm, '');
const example = read('dcn_architecture/.env.example');

for (const file of FILES) {
  test(`.env.example lists every variable of ${file}`, () => {
    const text = withoutComments(read(file));
    const used = [...text.matchAll(/(?<!\$)\$\{([A-Za-z0-9_]+)|^\s+environment: ([A-Z0-9_]+)\s*$/gm)].map((m) => m[1] || m[2]);
    const missing = [...new Set(used)].filter((v) => !NOT_OURS.includes(v) && !new RegExp(`^(# )?${v}=`, 'm').test(example));
    assert.deepEqual(missing, []);
  });
}

test('.env.example has no secret values', () => {
  const set = example.split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=./.test(l));
  assert.deepEqual(set, ['AWS_REGION=eu-north-1']);
});
