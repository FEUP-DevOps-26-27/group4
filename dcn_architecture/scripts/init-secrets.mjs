// Creates the local secrets that docker compose needs, one file each, in dcn_architecture/.secrets/
// (git-ignored). Run it once before the first `docker compose up`, from any folder:
//
//   node dcn_architecture/scripts/init-secrets.mjs [--dir <path>]
//
// A file that already exists and is not empty is kept: changing the database password, for example, would
// lock the Users service out of a database that was created with the old one. Empty or missing files get a
// new random value. Values are never printed; read one with `cat dcn_architecture/.secrets/<name>`
// (PowerShell: Get-Content dcn_architecture\.secrets\<name>).
//
// AWS does not use these files: there the secrets are SSM SecureString parameters (see scripts/bootstrap.sh).
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Same names as the `secrets:` entries in compose.yaml and local-broker/compose.yaml.
export const SECRET_NAMES = [
  'db_password', // Postgres user dcn_admin
  'service_key', // X-Service-Key for service-to-service calls to the Users service
  'grafana_admin_password', // Grafana user admin
  'mq_admin_password', // RabbitMQ user dcn_admin
  'mq_g1-reviews', // one RabbitMQ user per group service
  'mq_g2-events',
  'mq_g3-ticketing',
  'mq_g3-billing',
  'mq_g5-places',
];

export const DEFAULT_DIR = fileURLToPath(new URL('../.secrets', import.meta.url));

export function initSecrets(dir = DEFAULT_DIR, log = console.log) {
  mkdirSync(dir, { recursive: true });
  for (const name of SECRET_NAMES) {
    const file = resolve(dir, name);
    // `docker compose up` without the file creates an empty folder in its place (Docker Desktop does this for
    // a missing bind-mount source). Replace an empty one; never delete a folder that holds something.
    if (existsSync(file) && statSync(file).isDirectory()) {
      if (readdirSync(file).length) throw new Error(`${file} is a folder with files in it, not a secret: move it away`);
      rmdirSync(file);
    }
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (current.trim()) {
      // A value saved by an editor often ends in a line break. Postgres and Grafana read the file with shell
      // $(...), which drops "\n" but keeps "\r": the password would differ from the one the Users service sends.
      if (current !== current.trimEnd()) {
        writeFileSync(file, current.trimEnd());
        log(`normalized ${name} (removed the trailing line break)`);
      } else {
        log(`kept ${name}`);
      }
      continue;
    }
    // 0o644, not 0o600: the containers read these as non-root users (grafana, nobody, rabbitmq), and on Linux
    // a bind-mounted file keeps the host's owner and mode. The folder itself is git-ignored and local only.
    writeFileSync(file, randomBytes(24).toString('base64url'), { mode: 0o644 });
    chmodSync(file, 0o644); // writeFileSync's mode is masked by the umask
    log(`created ${name}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--dir');
  if (at !== -1 && !process.argv[at + 1]) throw new Error('Usage: init-secrets.mjs [--dir <path>]');
  const dir = at === -1 ? DEFAULT_DIR : resolve(process.argv[at + 1]);
  initSecrets(dir);
  console.log(`Secrets are in ${dir}`);
}
