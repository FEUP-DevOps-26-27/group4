// Lambda that stores the whole system's log records on AWS, as log-consumer.js does in the Users container.
// The Users Lambda cannot hold a broker consumer, so Lambda's event source mapping for Amazon MQ reads queue
// g4.users.system-logs (bound to system.logs with "#", declared by scripts/broker-setup.mjs) and calls this
// function with batches of messages. See lib/system-log-store.ts.
//
// Each record is checked with the same rules as the container's consumer (parseLogRecord) and saved in the
// activity log (storeLogRecord), where admins see it on the Activity page.
//   - A record that cannot be read, or that the database refuses whenever it is tried, is skipped and counted:
//     the event source mapping can only retry a whole batch, so failing for it would deliver the same bad
//     message forever.
//   - When saving fails (the database is down), the function throws: the batch goes back to the queue and is
//     delivered again. Records already saved are skipped then, thanks to their message id.
const { db, storeLogRecord } = require('./lib');
const { parseLogRecord, isRefused } = require('./log-consumer');

// The event: { rmqMessagesByQueue: { "<queue>::<vhost>": [{ basicProperties, redelivered, data }] } },
// with data in base64. It has no routing key; the group and service are in the record itself.
function recordsOf(event) {
  const out = { records: [], rejected: 0 };
  for (const messages of Object.values(event?.rmqMessagesByQueue ?? {})) {
    for (const m of messages ?? []) {
      const record = typeof m?.data === 'string' ? parseLogRecord(Buffer.from(m.data, 'base64')) : null;
      if (record) out.records.push(record);
      else out.rejected += 1;
    }
  }
  return out;
}

function createHandler({ pool = db, store = storeLogRecord, log = console } = {}) {
  return async (event) => {
    const { records, rejected: unreadable } = recordsOf(event);
    let rejected = unreadable;
    let stored = 0;
    if (records.length) {
      const p = await pool();
      for (const record of records) {
        try {
          await store(p, record);
          stored += 1;
        } catch (e) {
          if (!isRefused(e)) throw e;
          rejected += 1;
        }
      }
    }
    // "info", not "warn": this function's lines must not look like records to send back to system.logs.
    if (rejected) log.log(JSON.stringify({ level: 'info', message: 'skipped log records that cannot be read or saved', rejected }));
    return { stored, rejected };
  };
}

module.exports = { handler: createHandler(), createHandler, recordsOf };
