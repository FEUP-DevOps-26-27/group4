// Local entry point (docker compose). On AWS the Lambda handler in index.js is used instead.
const app = require('./app');
const { db } = require('./lib');

const port = Number(process.env.PORT || 3000);
const server = app.listen(port, () => console.log(`Users service listening on :${port}`));

// Create the schema at startup so problems show up in the logs immediately, not on the first request.
db().then(() => console.log('Database ready')).catch((e) => console.error('Database not ready yet:', e.message));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => app.locals.logPublisher.close().finally(() => process.exit(0))));
}
