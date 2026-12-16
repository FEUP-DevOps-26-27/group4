# Local RabbitMQ broker (copy of Group 4's shared broker)

Use this to build and test your messaging code on your own machine. It has the same users, permissions,
exchanges and queue limits as the shared broker, so code that works here works there. Only the address and
the password change.

To also get the API Gateway and logins with real tokens, run `docker compose up -d --build` from the
repository root instead: it starts this broker together with them (see the [main README](../../README.md)).

For the broker alone you need Docker and the whole `dcn_architecture/` folder (the broker's setup is built
from `../scripts/broker-setup.mjs` and the passwords in `../.env`). From this folder:

```bash
cp ../.env.example ../.env                   # once: then give a value to each MQ_..._PASSWORD in it
docker compose --env-file ../.env up -d      # AMQP on localhost:5672, web UI on http://localhost:15672
docker compose --env-file ../.env down -v    # stop and delete all queues and messages
```

No password is written in the repository: each machine gets its own. Web UI login: `dcn_admin` and
`MQ_ADMIN_PASSWORD` (local only).

## Your user

| Group | User | Local password (variable in `.env`) | Your queues start with | You publish to |
|---|---|---|---|---|
| G1 | `g1-reviews` | `MQ_G1_REVIEWS_PASSWORD` | `g1.` | `reviews` |
| G2 | `g2-events` | `MQ_G2_EVENTS_PASSWORD` | `g2.` | `events` |
| G3 ticketing | `g3-ticketing` | `MQ_G3_TICKETING_PASSWORD` | `g3.ticketing.` | `ticketing.events` |
| G3 billing | `g3-billing` | `MQ_G3_BILLING_PASSWORD` | `g3.billing.` | `billing.events` |
| G4 (gateway, Users) | `g4-platform` | `MQ_G4_PLATFORM_PASSWORD` | `g4.` | (log records only; also the only reader of `system.logs`) |
| G5 | `g5-places` | `MQ_G5_PLACES_PASSWORD` | `g5.` | `places` |

Local URL: `amqp://<user>:<local password>@localhost:5672`

## Rules (the broker enforces them)

- **Publish** to your own exchange (table above). Everyone may also publish log records to `system.logs`
  (warnings and errors; format below). Only G4 may read `system.logs`: its Users service stores the logs of the
  whole system.
- **Consume** by declaring your own queue (`<your prefix>.<name>`) and binding it to any group's exchange.
- **Don't declare other groups' exchanges**: they already exist. Check them with a passive declare
  (`checkExchange` in amqplib) instead.
- **Dead letters**: declare your queue with `x-dead-letter-exchange: <your prefix>.dlx` and
  `x-dead-letter-routing-key: <queue name>`, then bind `<queue name>.dlq` to `<your prefix>.dlx` with
  routing key `<queue name>`.
- **Limits per queue**: 10,000 messages or 50 MB (new messages are then rejected), and unread messages expire
  after 7 days. **Per user**: 10 connections, 50 channels.

## Log records (`system.logs`)

G4's Users service stores the logs of the whole system. Every service publishes its **warnings and errors** (not
every request) to the topic exchange `system.logs`; only `g4-platform` can read it.

**Who reads it:** the Users service (`users-service/src/log-consumer.js`) reads queue `g4.users.system-logs`,
bound with `#`, and saves each record in its activity log. Admins see them on the frontend's Activity page, tab
*System logs*, or with `GET /admin/audit?category=log` (`q=<correlation ID>` finds one request). Records are
kept 7 days. Delivery is at least once: a record is acknowledged only once it is saved, and the `messageId` makes a
repeat a no-op. A record it cannot read, or that the database refuses, goes to `g4.users.system-logs.dlq`. This runs in the Users container
(local and `compose.integration.yaml`). On AWS the Users service is a Lambda, which cannot hold a consumer:
there a Lambda event source mapping reads the same queue and calls `users-service/src/log-store.js`, which
saves the records with the same rules (`lib/system-log-store.ts`). The queue and the mapping's broker login (Secrets
Manager `dcn/g4/mq-g4-platform`) are set by `scripts/broker-setup.mjs`: run it again after deploying. A record
it cannot read, or that the database refuses, is skipped and counted in its logs (a mapping can only retry a whole batch).

**Routing key:** `<group>.<service>.<level>`, for example `g4.gateway.error` or `g3.billing.warn`. Levels are
`warn` and `error`. The Users service binds one queue with `#` to receive everything.

**Message:** JSON (`content-type: application/json`, AMQP `type` `LogRecord`), in the same envelope as the
other messages between groups:

```json
{
  "messageId": "8a1c4f0e-2b7d-4c1e-9f0a-3d5e6c7b8a91",
  "type": "LogRecord",
  "occurredAt": "2026-12-14T10:00:01.000Z",
  "schemaVersion": 1,
  "payload": {
    "group": "g4",
    "service": "gateway",
    "level": "warn",
    "correlationId": "3f1c2a9e-8d4b-4c1e-9f0a-2b7d6e5c4a31",
    "method": "GET",
    "path": "/venues/42",
    "status": 401,
    "durationMs": 3,
    "error": "Unauthorized"
  }
}
```

`group`, `service` and `level` are always present. `correlationId` is the request's `X-Correlation-Id`, so one
request can be followed across services. The other fields are what the service logs, and may differ between
services.

**Publishing rules:** a log record must never slow down or break a request. Publish without waiting for an
answer, keep records in memory while the broker is down (a bounded number, oldest dropped first) and send them
when it is back. The `system.logs` queue that G4 declares has the same limits as any other queue (10,000
messages or 50 MB, then new messages are rejected), so do not publish one record per request.

G4's gateway and Users service do this with `users-service/src/log-publisher.js` (copied to
`local-gateway/`); any group can copy it. Locally, set `LOG_PUBLISH_MIN_LEVEL=error` to send errors only. On AWS a
separate Lambda does it for the Users service (`lib/log-forwarder.ts`). Lambda can send a batch twice: a repeated
record has the same `messageId`, so drop the ones already stored.

## Moving to the shared broker

Read the broker settings from environment variables, never from code, so only the values change:

| | Local | Shared broker |
|---|---|---|
| URL | `amqp://...@localhost:5672` | `amqps://...@<address from Group 4>:5671` (TLS) |
| Password | local password above | from Group 4 |

The shared broker is only on during the integration week and the demo. Your service must not crash when the
broker is unreachable: retry the connection in the background and keep working without it.
