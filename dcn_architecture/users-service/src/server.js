// Local entry point (docker compose). On AWS the Lambda handler in index.js is used instead.
const app = require('./app');
const { db, storeLogRecord } = require('./lib');
const { logConsumerFromEnv } = require('./log-consumer');
const { logPublisherFromEnv } = require('./log-publisher');

// Warnings and errors also go to the shared broker (system.logs). The local Users container reads them back,
// with every other service's, into the activity log (below). Disabled unless AMQP_HOST is set.
app.locals.logPublisher = logPublisherFromEnv(process.env, 'users-service');

const port = Number(process.env.PORT || 3000);
const server = app.listen(port, () => console.log(`Users service listening on :${port}`));

// Create the schema at startup so problems show up in the logs immediately, not on the first request.
db().then(() => console.log('Database ready')).catch((e) => console.error('Database not ready yet:', e.message));

// The whole system's log records, from the broker's system.logs, into the activity log (CONSUME_SYSTEM_LOGS).
const logConsumer = logConsumerFromEnv(process.env, { store: async (record) => storeLogRecord(await db(), record) });

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => Promise.all([
    app.locals.logPublisher.close(),
    logConsumer?.close(),
  ]).finally(() => process.exit(0))));
}
