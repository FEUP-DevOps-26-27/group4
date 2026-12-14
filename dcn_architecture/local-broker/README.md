# Local RabbitMQ broker (copy of Group 4's shared broker)

Use this to build and test your messaging code on your own machine. It has the same users, permissions,
exchanges and queue limits as the shared broker, so code that works here works there. Only the address and
the password change.

To also get the API Gateway and logins with real tokens, run `docker compose up -d --build` from the
repository root instead: it starts this broker together with them (see the [main README](../../README.md)).

For the broker alone you need Docker and Node.js 22+, and the whole `dcn_architecture/` folder (the broker's
setup is built from `../scripts/broker-setup.mjs` and the passwords in `../.secrets/`). From this folder:

```bash
node ../scripts/init-secrets.mjs   # once: random local passwords in ../.secrets/ (git-ignored)
docker compose up -d               # AMQP on localhost:5672, web UI on http://localhost:15672
docker compose down -v             # stop and delete all queues and messages
```

No password is written in the repository: each machine gets its own. Web UI login: `dcn_admin` and the
contents of `../.secrets/mq_admin_password` (local only).

## Your user

| Group | User | Local password (file) | Your queues start with | You publish to |
|---|---|---|---|---|
| G1 | `g1-reviews` | `.secrets/mq_g1-reviews` | `g1.` | `reviews` |
| G2 | `g2-events` | `.secrets/mq_g2-events` | `g2.` | `events` |
| G3 ticketing | `g3-ticketing` | `.secrets/mq_g3-ticketing` | `g3.ticketing.` | `ticketing.events` |
| G3 billing | `g3-billing` | `.secrets/mq_g3-billing` | `g3.billing.` | `billing.events` |
| G4 (gateway, Users) | `g4-platform` | `.secrets/mq_g4-platform` | `g4.` | (log records only) |
| G5 | `g5-places` | `.secrets/mq_g5-places` | `g5.` | `places` |

Read yours with `cat dcn_architecture/.secrets/mq_<user>` (PowerShell: `Get-Content dcn_architecture\.secrets\mq_<user>`).
Local URL: `amqp://<user>:<local password>@localhost:5672`

## Rules (the broker enforces them)

- **Publish** to your own exchange (table above). Everyone may also publish log records to `system.logs`
  (warnings and errors; format below). Only G5 may read `system.logs`: Places stores the logs of the whole system.
- **Consume** by declaring your own queue (`<your prefix>.<name>`) and binding it to any group's exchange.
- **Don't declare other groups' exchanges**: they already exist. Check them with a passive declare
  (`checkExchange` in amqplib) instead.
- **Dead letters**: declare your queue with `x-dead-letter-exchange: <your prefix>.dlx` and
  `x-dead-letter-routing-key: <queue name>`, then bind `<queue name>.dlq` to `<your prefix>.dlx` with
  routing key `<queue name>`.
- **Limits per queue**: 10,000 messages or 50 MB (new messages are then rejected), and unread messages expire
  after 7 days. **Per user**: 10 connections, 50 channels.

## Moving to the shared broker

Read the broker settings from environment variables, never from code, so only the values change:

| | Local | Shared broker |
|---|---|---|
| URL | `amqp://...@localhost:5672` | `amqps://...@<address from Group 4>:5671` (TLS) |
| Password | local password above | from Group 4 |

The shared broker is only on during the integration week and the demo. Your service must not crash when the
broker is unreachable: retry the connection in the background and keep working without it.
