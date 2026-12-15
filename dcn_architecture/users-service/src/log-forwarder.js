// Lambda that sends the Users service's warnings and errors to the shared broker's system.logs exchange, which
// carries the logs of the whole system (see log-consumer.js). AWS only; docker compose uses log-publisher.js directly.
//
// Why a second Lambda: the Users Lambda runs in subnets without internet access (no NAT gateway, which is not
// free), so it cannot reach the broker, and it is frozen as soon as it has answered. CloudWatch Logs calls this
// one, outside the VPC, with the matching log lines (lib/log-forwarder.ts). Requests are not affected.
const crypto = require('crypto');
const zlib = require('zlib');
const { EXCHANGE, toMessage, publishOptions } = require('./log-publisher');

// A log line is "<time>\t<request id>\t<level>\t<JSON>\n". Anything that is not one of our warning or error
// records (stack traces, START/END lines, info records) gives null.
function parseRecord(message) {
  const start = message.indexOf('{');
  if (start === -1) return null;
  try {
    const record = JSON.parse(message.slice(start));
    return ['warn', 'error'].includes(record.level) && typeof record.service === 'string' ? record : null;
  } catch {
    return null;
  }
}

// The same UUID for the same log line, so a consumer can recognise a batch that Lambda sent twice.
function idFor(logEventId) {
  const h = crypto.createHash('sha256').update(logEventId).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function createHandler({ connect, getPassword, endpoint, user }) {
  let password; // kept between invocations

  return async (event) => {
    const batch = JSON.parse(zlib.gunzipSync(Buffer.from(event.awslogs.data, 'base64')).toString('utf8'));
    if (batch.messageType !== 'DATA_MESSAGE') return; // CloudWatch checks a new subscription with a CONTROL_MESSAGE
    const messages = batch.logEvents
      .map(({ id, message }) => ({ id, record: parseRecord(message) }))
      .filter(({ record }) => record)
      .map(({ id, record }) => toMessage(record, { group: 'g4', service: record.service, messageId: idFor(id) }));
    if (!messages.length) return;

    password ??= await getPassword();
    const url = new URL(endpoint);
    let conn;
    try {
      conn = await connect(`${url.protocol}//${encodeURIComponent(user)}:${encodeURIComponent(password)}@${url.host}`);
    } catch (e) {
      password = undefined; // it may have been changed: read it again next time
      throw e;
    }
    conn.on('error', () => {}); // the failed call below reports it
    try {
      // Confirms, because the Lambda must not end before the broker has the messages. A failure is thrown:
      // Lambda then retries the batch twice.
      const channel = await conn.createConfirmChannel();
      channel.on('error', () => {});
      for (const { key, body } of messages) {
        channel.publish(EXCHANGE, key, Buffer.from(JSON.stringify(body)), publishOptions(body));
      }
      await channel.waitForConfirms();
      console.log(`Sent ${messages.length} log records to ${EXCHANGE}`);
    } finally {
      await conn.close().catch(() => {});
    }
  };
}

async function passwordFromSsm() {
  const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm'); // provided by the Lambda runtime
  const res = await new SSMClient({}).send(new GetParameterCommand({ Name: process.env.SSM_MQ_PASSWORD, WithDecryption: true }));
  return res.Parameter.Value;
}

module.exports = {
  createHandler,
  handler: createHandler({
    connect: (url) => require('amqplib').connect(url, { timeout: 10000 }),
    getPassword: passwordFromSsm,
    endpoint: process.env.BROKER_ENDPOINT,
    user: process.env.MQ_USER,
  }),
};
