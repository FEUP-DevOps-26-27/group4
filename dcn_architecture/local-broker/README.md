# Local RabbitMQ broker (copy of Group 4's shared broker)

Use this to build and test your messaging code on your own machine. It has the same users, permissions,
exchanges and queue limits as the shared broker, so code that works here works there. Only the address and
the password change.

To also get the API Gateway and logins with real tokens, run `docker compose up -d --build` from the
repository root instead: it starts this broker together with them (see the [main README](../../README.md)).

For the broker alone you need Docker. Copy this folder (or the whole repo), then:

```bash
docker compose up -d       # AMQP on localhost:5672, web UI on http://localhost:15672
docker compose down -v     # stop and delete all queues and messages
```

Web UI login: `dcn_admin` / `local-dev-password` (local only).

## Your user

| Group | User | Local password | Your queues start with | You publish to |
|---|---|---|---|---|
| G1 | `g1-reviews` | `local-g1-reviews-password` | `g1.` | `reviews` |
| G2 | `g2-events` | `local-g2-events-password` | `g2.` | `events` |
| G3 ticketing | `g3-ticketing` | `local-g3-ticketing-password` | `g3.ticketing.` | `ticketing.events` |
| G3 billing | `g3-billing` | `local-g3-billing-password` | `g3.billing.` | `billing.events` |
| G5 | `g5-places` | `local-g5-places-password` | `g5.` | `places` |

Local URL: `amqp://<user>:<local password>@localhost:5672`

## Rules (the broker enforces them)

- **Publish** to your own exchange (table above). Everyone may also publish log events to `system.logs`.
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
