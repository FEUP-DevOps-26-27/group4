// Live demo of the AWS log forwarder (users-service/src/log-forwarder.js) against the local broker, without AWS.
// Gives it log lines as CloudWatch Logs would, and reads system.logs as G4 (the user that stores the whole
// system's logs) to show what arrives.
//
//   docker compose up -d broker                   (from dcn_architecture/, with .env filled in)
//   (cd users-service && npm ci)                  once
//   node scripts/test/log-forwarder-demo.mjs
//
// Only the password source is replaced: MQ_G4_PLATFORM_PASSWORD in .env instead of SSM.
// The queue it creates is temporary. Exit code: 0 if exactly the warning and the error arrive.
// (If the users container is running, it stores these records in the activity log too.)
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const require = createRequire(new URL('../../users-service/package.json', import.meta.url));
const amqp = require('amqplib');
const { createHandler } = require('./src/log-forwarder.js');

process.loadEnvFile(fileURLToPath(new URL('../../.env', import.meta.url)));
const secret = (user) => process.env[`MQ_${user.toUpperCase().replaceAll('-', '_')}_PASSWORD`];
const host = `127.0.0.1:${process.env.BROKER_PORT || 5672}`;
const run = `demo-${Date.now()}`; // correlation ID of this run: other services may be publishing too

const record = (level, status) => ({
  ts: new Date().toISOString(), level, service: 'users-service', correlationId: run, method: 'POST', path: '/users/login', status,
});
const lambdaLine = (r) => `${r.ts}\tb7aa64af-0795-4646-86b6-8d6b70e59be4\tINFO\t${JSON.stringify(r)}\n`;
const lines = [
  ['info record   ', lambdaLine(record('info', 200))],
  ['warning record', lambdaLine(record('warn', 401))],
  ['error record  ', lambdaLine(record('error', 500))],
  ['stack trace   ', 'x\ty\tERROR\tError: connection error\n    at query (index.js:1)\n'],
];

async function main() {
  const reader = await amqp.connect(`amqp://g4-platform:${encodeURIComponent(secret('g4-platform'))}@${host}`);
  const channel = await reader.createChannel();
  const { queue } = await channel.assertQueue(`g4.${run}`, { exclusive: true });
  await channel.bindQueue(queue, 'system.logs', '#');
  const received = [];
  await channel.consume(queue, (m) => {
    const body = JSON.parse(m.content);
    if (body.payload.correlationId === run) received.push({ key: m.fields.routingKey, body });
  }, { noAck: true });

  console.log('Log lines given to the forwarder:');
  for (const [name, line] of lines) console.log(`  ${name} ${line.split('\n')[0].slice(0, 110)}`);

  const forward = createHandler({
    connect: (url) => amqp.connect(url), getPassword: async () => secret('g4-platform'),
    endpoint: `amqp://${host}`, user: 'g4-platform',
  });
  const data = { messageType: 'DATA_MESSAGE', logEvents: lines.map(([, message], i) => ({ id: `${run}-${i}`, message })) };
  await forward({ awslogs: { data: gzipSync(JSON.stringify(data)).toString('base64') } });
  await new Promise((r) => setTimeout(r, 500));

  console.log('\nReceived from system.logs:');
  for (const { key, body } of received) console.log(`  ${key}\n${JSON.stringify(body, null, 2).replace(/^/gm, '    ')}`);
  await reader.close();

  const ok = received.map((r) => r.key).join() === 'g4.users-service.warn,g4.users-service.error';
  console.log(`\nRESULT: ${ok ? 'OK (the warning and the error arrived, the other two lines did not)' : 'FAILED'}`);
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => {
  console.error(`${e.message || e.code}\nIs the local broker running (docker compose up -d broker)?`);
  process.exitCode = 1;
});
