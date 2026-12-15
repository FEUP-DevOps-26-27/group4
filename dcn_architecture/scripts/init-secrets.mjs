// Fills in the secrets that docker compose needs, in dcn_architecture/.env (git-ignored). Optional: you can
// also copy .env.example to .env and write the values yourself. From any folder:
//
//   node dcn_architecture/scripts/init-secrets.mjs [--file <path to .env>]
//
// Creates .env from .env.example if there is none, then gives a random value to every secret that is empty or
// missing. A value that is already there is kept, so running it again is safe: changing the database password,
// for example, would lock the Users service out of a database created with the old one. Values are never printed.
//
// Earlier versions kept the secrets in dcn_architecture/.secrets/, one file each. Their values are copied to
// .env, so an existing database and broker keep working; the folder is no longer used after that.
//
// AWS does not use these values: there the secrets are SSM SecureString parameters (see scripts/bootstrap.sh).
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// What each secret is for is in .env.example. The first group had a file with this name in the old .secrets/
// folder; its variable is the same name in capitals, plus _PASSWORD for the RabbitMQ users of the groups.
const OLD_FILES = [
  'db_password', 'service_key', 'grafana_admin_password', 'mq_admin_password',
  'mq_g1-reviews', 'mq_g2-events', 'mq_g3-ticketing', 'mq_g3-billing', 'mq_g4-platform', 'mq_g5-places',
];
const variableOf = (oldFile) => oldFile.toUpperCase().replaceAll('-', '_') + (oldFile.startsWith('mq_g') ? '_PASSWORD' : '');
const SECRETS = [
  ...OLD_FILES.map((oldFile) => [variableOf(oldFile), oldFile]),
  ...['G1_DB_PASSWORD', 'G1_APP_DB_PASSWORD', 'G3_TICKETING_DB_PASSWORD', 'G3_BILLING_DB_PASSWORD', 'G5_DB_PASSWORD'].map((name) => [name, null]),
];

const DEFAULT_FILE = fileURLToPath(new URL('../.env', import.meta.url));
const EXAMPLE = fileURLToPath(new URL('../.env.example', import.meta.url));

// The value in the old folder, or '' if there is none.
function oldValue(dir, name) {
  const file = name && join(dir, name);
  if (!file || !existsSync(file) || !statSync(file).isFile()) return '';
  return readFileSync(file, 'utf8').trim();
}

function initSecrets(file, log = console.log) {
  const oldDir = join(dirname(file), '.secrets');
  const isNew = !existsSync(file);
  // LF only: scripts/bootstrap.sh and others read .env with bash, which would keep a "\r" in the values.
  const lines = readFileSync(isNew ? EXAMPLE : file, 'utf8').replace(/\r\n/g, '\n').trimEnd().split('\n');
  if (isNew) log('created .env from .env.example');

  for (const [name, oldName] of SECRETS) {
    const at = lines.findLastIndex((l) => l.startsWith(`${name}=`));
    const current = at === -1 ? '' : lines[at].slice(name.length + 1).trim();
    if (current && current !== '""' && current !== "''") {
      log(`kept ${name}`);
      continue;
    }
    const old = oldValue(oldDir, oldName);
    // Some values end up inside a URL (amqp://user:password@...), and "$", "#" or quotes have a meaning in .env.
    if (old && !/^[A-Za-z0-9._~-]+$/.test(old)) {
      throw new Error(`.secrets/${oldName} has characters that do not work in .env or in a URL. `
        + `Set ${name} in .env yourself, with letters, digits, "-" and "_" only.`);
    }
    const line = `${name}=${old || randomBytes(24).toString('base64url')}`;
    if (at === -1) lines.push(line);
    else lines[at] = line;
    log(old ? `copied ${name} from .secrets/${oldName}` : `created ${name}`);
  }
  writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
}

const at = process.argv.indexOf('--file');
if (at !== -1 && !process.argv[at + 1]) throw new Error('Usage: init-secrets.mjs [--file <path to .env>]');
const file = at === -1 ? DEFAULT_FILE : resolve(process.argv[at + 1]);
initSecrets(file);
console.log(`Secrets are in ${file}`);
