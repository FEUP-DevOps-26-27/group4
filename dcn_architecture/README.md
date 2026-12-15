# DCN Group 4 – Backend

The **Users microservice**, the **API Gateway** and the **RabbitMQ broker** of the Event Management System. You can run it locally with Docker, or deploy it to AWS (`eu-north-1`, Stockholm) with the CDK.

- [1. Run locally](#1-run-locally): for development and demos. Needs Docker only.
- [2. Deploy to AWS](#2-deploy-to-aws): for the shared environment other groups use.
- [Reference](#reference): architecture, configuration, costs, troubleshooting.

---

## 1. Run locally

Requires **Docker Desktop** (running). No AWS account, no cost.

```bash
cd dcn_architecture
cp .env.example .env             # once: then give a value to each secret in it
docker compose up --build -d     # backend on http://localhost:8080, broker on localhost:5672
```

With Node.js 22+, `node scripts/init-secrets.mjs` creates `.env` and fills in the secrets with random values.

To use it from the frontend, create `frontend/.env.local` with this line, then (re)start `npm run dev` in `frontend/`:

```
VITE_API_URL=http://localhost:8080
```

| Command | What it does |
|---|---|
| `docker compose logs -f` | Follow the logs (Ctrl+C stops following, not the stack). |
| `docker compose up --build --watch` | Start with live reload: edits in `users-service/src` or `local-gateway/server.js` restart that container. |
| `docker compose down` | Stop. Add `-v` to also wipe the database and the JWT key. |

### Local credentials

No password is written in the repository. They are environment variables, read from `.env` (git-ignored); [`.env.example`](.env.example) lists them all. Compose gives each container only the ones it needs, as files in `/run/secrets/` (Compose `secrets:`), so they do not show in `docker inspect`. After changing a value, run `docker compose up -d --force-recreate`. The names below are variables in `.env`. These are not the AWS secrets, which are SSM SecureString parameters.

| To open | Where | Login |
|---|---|---|
| Adminer (database web UI) | http://localhost:8081 | System **PostgreSQL**, server `db`, username `dcn_admin`, password `DB_PASSWORD`, database `users` |
| Database from a desktop client (DBeaver, pgAdmin, VS Code) | `localhost:55432` | username `dcn_admin`, password `DB_PASSWORD`, database `users` |
| RabbitMQ management UI | http://localhost:15672 | username `dcn_admin`, password `MQ_ADMIN_PASSWORD` |
| Grafana | http://localhost:3001 | username `admin`, password `GRAFANA_ADMIN_PASSWORD` |
| Internal Users routes (`GET /users?email=`, service-to-service) | http://localhost:8080 | header `X-Service-Key`: `SERVICE_KEY` |
| Users lookup without the gateway (`GET /users/{id}`, `GET /users?email=`), like `UsersFunctionUrl` on AWS | http://localhost:8082 | header `X-Service-Key`: `SERVICE_KEY` |
| The app itself | frontend or http://localhost:8080 | no default account: register one, then make it admin (see below) |

The Postgres password is only applied when the `db-data` volume is created. If you already had a local database, see [If it does not start](../README.md#if-it-does-not-start).

In Adminer the server is `db` (the container's name on the Docker network), not `localhost`. A desktop client runs outside Docker, so it uses `localhost:55432`. A step-by-step Adminer guide is in the [root README](../README.md#see-the-database-adminer).

**Make a user admin** (the local version of `scripts/make-admin.sh`, which does this on AWS):

```bash
docker compose exec users node -e "require('./src/index.js').handler({task:'grantRole',email:'me@mail.com',add:['admin']}).then(console.log)"
```

Then log in again: roles are read into the token at login. Roles are `client` (every account), `promoter`, `venue-manager` and `admin`; the database rejects anything else. See [Roles and access](../README.md#roles-and-access).

### What runs locally and what needs AWS

| Runs locally (Docker) | Only on AWS (deploy with `scripts/bootstrap.sh`) |
|---|---|
| Users service: register, login, JWT, profiles, roles | The public URL that other groups and the deployed frontend use |
| API gateway: routes, JWT checks, identity headers, CORS, throttling of register/login | Throttling of all other routes (20 req/s) and the Lambda Function URL |
| PostgreSQL database (+ Adminer to view it) | CloudWatch alarms and the SNS alert emails |
| RabbitMQ, with every group's user, exchanges and limits ([`local-broker/`](local-broker/)) | Budgets and the kill switch |
| Frontend (`npm run dev` in `frontend/`) | Other groups' services (G1, G2, G3, G5). They are not ours to run: their routes return `503` locally unless you set `G*_URL` to a copy running on your machine. |

Use local for day-to-day development and demos. Deploy to AWS when other groups need to reach our service, or to test the alarms and budgets.

### How the local setup maps to AWS

| AWS | Local container | Code |
|---|---|---|
| API Gateway + JWT authorizer | `gateway` (port 8080) | `local-gateway/server.js` |
| Users Lambda | `users` (internal only) | `users-service/src/app.js`, the same Express app, started by `src/server.js` |
| Users Function URL | `users-direct` (port 8082) | the same app with `ACT_AS_FUNCTION_URL=true`: service-key lookups only, `X-User-*` headers ignored, no register or login |
| RDS PostgreSQL 16 | `db` (port 55432) | `postgres:16-alpine` |
| SSM Parameter Store | variables in `.env`, mounted as `/run/secrets/*`, and a JWT key generated on first start (kept in a Docker volume) | `compose.yaml` (`secrets:`), `users-service/src/lib.js` (`readSecret`) |
| Amazon MQ (RabbitMQ) | `broker` (ports 5672, UI on 15672) | `local-broker/compose.yaml` (`rabbitmq:3.13-management-alpine`; its definitions are built at each start by `broker-init` with the passwords of `.env`) |
| (no equivalent) | `adminer` (port 8081): web UI to browse and edit the database | `adminer:4` |

The local gateway behaves like the AWS one: the same routes, the same JWT checks (issuer, audience, expiry, RS256 signature via JWKS), and the same header rules: it removes client-sent `X-User-Id`, `X-User-Roles` and `X-Service-Name`, and sets the first two from the token for the Users service only. Other groups' routes get the token in `Authorization` and no `X-User-*` headers. Unknown routes return `404`. Routes of other groups return `503` until you point them at a running service, for example `G2_URL=http://host.docker.internal:4002 docker compose up -d`. **If you change the routes in `lib/dcn-stack.ts`, change them in `local-gateway/server.js` too.**

To use different ports, set the `*_PORT` variables in `.env`. Adminer only shows the **local** database: the AWS one is in a private network with no public access.

---

## 2. Deploy to AWS

Requires **Node.js 22+**, **AWS CLI v2**, **OpenSSL** and a **bash** shell (Git Bash or WSL on Windows). New to AWS? Read [Concepts](#concepts-in-2-minutes) first.

```bash
cd dcn_architecture
aws configure                    # access key, secret key, region eu-north-1
aws sts get-caller-identity      # should print your account id
npm install
# edit cdk.json: set "budgetEmail" to your address
bash scripts/bootstrap.sh        # first deploy: secrets + cdk bootstrap + deploy + budgets
```

When it finishes, the terminal prints the outputs. **`ApiUrl`** is the backend URL: put it in `frontend/.env.local` as `VITE_API_URL`. Then confirm the **SNS subscription email** from AWS, or alarm emails will not arrive.

| Later | Command |
|---|---|
| Redeploy after a change | `bash scripts/bootstrap.sh` again: it keeps the existing secrets and rebuilds the Users service. (`scripts/deploy.sh` is faster but does **not** rebuild it: run `npm run build` in `users-service/` first.) |
| Preview changes without deploying | `npx cdk diff` |
| Delete everything (stop all charges) | `bash scripts/destroy.sh` |

What the first deploy does, and why, is explained in [What `scripts/bootstrap.sh` does](#what-scriptsbootstrapsh-does-and-why).

---

# Reference

## Concepts in 2 minutes

| Term | What it means |
|---|---|
| **AWS account** | Your container for all cloud resources and the bill. |
| **Region** | A geographic AWS location (`eu-north-1` = Stockholm). Resources live in one region. |
| **IAM** | AWS's users/permissions system. Your CLI uses IAM credentials to act on your account. |
| **CloudFormation** | AWS's engine that creates resources from a template (JSON/YAML) and tracks them as a **stack**. |
| **CDK** | A tool that lets you write that template as TypeScript. `cdk deploy` generates the template and hands it to CloudFormation. |
| **Stack** | A group of resources deployed/deleted together. This project has two. |
| **SSM Parameter Store** | A place to keep secrets/config outside the source code. |

You write TypeScript → CDK turns it into a CloudFormation template → CloudFormation creates the real resources.

---

## What gets deployed

```
                     Internet
                        │  HTTPS
                        ▼
        ┌──────────────────────────────┐
        │  API Gateway (HTTP API)      │  validates JWT, strips/sets identity headers
        └───┬──────────────┬───────────┘
            │              │ proxies to other groups' services (G1, G2, G3, G5)
            ▼              ▼
   ┌────────────────┐   (external URLs from cdk.json)
   │ Users Lambda   │──── reads secrets ───▶ SSM Parameter Store
   │ (Node/Express) │
   └───────┬────────┘            ┌──────────────────────────┐
           │ (private VPC)       │ Amazon MQ – RabbitMQ     │ ◀── other groups publish/subscribe (AMQPS)
           ▼                     └──────────────────────────┘
   ┌────────────────┐
   │ Aurora Postgres│            CloudWatch alarms ─▶ SNS ─▶ your email
   │ Serverless v2  │            AWS Budgets ─▶ email (+ kill switch Lambda)
   └────────────────┘
```

### Services used

| AWS service | Role in this project | Defined in |
|---|---|---|
| **API Gateway (HTTP API)** | Only public entry point. HTTPS, path routing, JWT validation, header sanitisation. | `lib/dcn-stack.ts` |
| **Lambda** | Runs the Users service (Express wrapped by `serverless-http`). Also a small "kill switch" function. | both stacks |
| **Aurora PostgreSQL Serverless v2** | Stores users (id, name, email, password hash, roles). Scales to 0 when idle. | `dcn-stack.ts` |
| **VPC** (private network) | Isolates the database and Lambda from the internet. No NAT gateway (it costs money). | `dcn-stack.ts` |
| **VPC interface endpoint (SSM)** | Lets the Lambda inside the VPC reach SSM without internet access. | `dcn-stack.ts` |
| **SSM Parameter Store** | Holds the JWT private key, DB password, broker password and service key. | created by `scripts/bootstrap.sh` |
| **Amazon MQ (RabbitMQ)** | Message broker for publish/subscribe between groups. | `dcn-stack.ts` |
| **CloudWatch** | Lambda logs (1-week retention) and two alarms (Lambda errors, API 5xx). | `dcn-stack.ts` |
| **SNS** | Delivers alarm emails and triggers the kill switch. | both stacks |
| **AWS Budgets** | Cost alarms to stay inside the free tier. | `scripts/budgets.sh` (kill switch in `lib/budget-stack.ts`) |

### The two stacks

* **`DcnStack`** – all the infrastructure above except budgets.
* **`DcnBudgetStack`** – the kill switch (SNS topic + Lambda). It depends on `DcnStack` automatically because it uses the Lambda name and API id from it.

The budgets themselves are **not** in CDK: CloudFormation offers `AWS::Budgets::Budget` only in us-east-1, which the organization SCP blocks. `scripts/budgets.sh` creates them with the AWS CLI and points the total budget at the kill-switch topic (stack output `KillTopicArn`).

---

## How a request flows

1. A client calls `POST /users/login` → API Gateway (public route) → Users Lambda → checks the bcrypt hash in Aurora → returns a **JWT** (RS256, 1 hour).
2. The client calls a protected route (e.g. `POST /reservations`) with `Authorization: Bearer <JWT>`.
3. API Gateway's **JWT authorizer** downloads the public keys from the Users service (`/.well-known/openid-configuration` and `/.well-known/jwks.json`), then checks signature, issuer, audience and expiry. Invalid → `401`.
4. Gateway **removes** any client-sent `X-User-Id`, `X-User-Roles`, `X-Service-Name`. For the Users service it then **sets** `X-User-Id` (token `sub` claim) and `X-User-Roles` (token `roles` claim). Other groups' services get only the token in `Authorization`: their URLs are public, so they verify the token and read the user and roles from it.
5. `/bookings/*` and `/internal/*` are not routed at all (404).

### Abuse protection on register and login

These two routes need no token, so anyone on the internet can call them. Four layers limit what an outsider can do with them:

| Layer | Where | Effect |
|---|---|---|
| CORS | Gateway (`corsPreflight`) | Browsers only let pages from `frontendOrigins` read our responses. Allowed request headers: `authorization`, `content-type` and `idempotency-key` (G3 Billing's payments). |
| Origin check | Users service | `POST /users/register` and `/users/login` answer `403` when the browser's `Origin` is not in `frontendOrigins`, so another website's frontend cannot use our login. Requests without `Origin` (curl, servers) are allowed: they could send any `Origin`, so requiring one would add nothing. |
| Per-route throttling | Gateway (`routeSettings`) | Register: 2 req/s, burst 10. Login: 5 req/s, burst 15. Totals for all callers. Over the limit → `429`. |
| Per-IP signup limit | Users service (`signups` table) | At most 5 accounts per IP per hour (20 locally). Over the limit → `429` with `Retry-After`. Rows are deleted after a day. |

The Lambda Function URL refuses register and login (`404`), so the gateway limits cannot be bypassed through it.

What remains possible: a server that is not a browser can still call login and use our tokens, within the limits above. Other groups should always check `iss`, `aud` and `exp` when they verify a token.

### Gateway routes

| Route | Target | Access |
|---|---|---|
| `POST /users/register`, `POST /users/login` | Users | Public |
| `GET /users` (`?email=`) | Users | Public at gateway, protected by `X-Service-Key` inside the app |
| `GET /.well-known/openid-configuration`, `GET /.well-known/jwks.json` | Users | Public |
| `/users/{proxy+}` | Users | JWT |
| `GET /events`, `GET /events/*` | G2 | Public at the Gateway (G2 checks the token itself on its owner-only GETs, such as `/events/{id}/places`) |
| `/events`, `/events/*`, `/promoters/*`, `/me/*` | G2 | JWT |
| `GET /reviews`, `GET /reviews/*`, `GET /ratings`, `GET /ratings/*` | G1 | Public |
| `/reviews/*`, `/ratings/*` (other methods) | G1 | JWT |
| `/venues/*` | G5 | JWT |
| `/reservations/*`, `/tickets/*`, `/ticketing/*` | G3 Ticketing | JWT |
| `/payments/*`, `/invoices/*`, `/venue-charges/*` | G3 Billing | JWT |

---

## Project layout

```
dcn-g4-infra/
├── bin/app.ts              # Entry point: creates the two stacks, sets region
├── lib/dcn-stack.ts        # Main infrastructure
├── lib/log-forwarder.ts    # Sends the Users service's warnings and errors to the broker (system.logs)
├── lib/budget-stack.ts     # Kill switch (budgets: scripts/budgets.sh)
├── users-service/          # Users service (Express): Lambda handler + local server + Dockerfile
├── local-gateway/          # Local stand-in for API Gateway (used by compose.yaml only)
├── compose.yaml            # Runs the backend locally with Docker (see section 1)
├── scripts/bootstrap.sh    # Creates secrets + deploys
├── cdk.json                # Settings you edit (see Where to change configuration)
├── package.json            # Dependencies and npm scripts
└── tsconfig.json           # TypeScript settings
```

---

## Where to change configuration

### `cdk.json` → `context` (the main knobs)

| Key | Meaning |
|---|---|
| `budgetEmail` | **Required.** Receives budget and alarm emails. Deploy fails while it still contains `example.com`. |
| `budgetLimitUsd` | Monthly budget limit in USD (default `1`). |
| `g1Url`, `g2Url`, `g3TicketingUrl`, `g3BillingUrl`, `g5Url` | Base URLs of the other groups' services. Replace the placeholders once they exist. |
| `frontendOrigins` | Web addresses the frontend is served from, e.g. `["http://localhost:5173", "https://app.example.com"]` (scheme, host and port; no path or trailing slash). Used for CORS and the origin check on register/login. Add the deployed frontend's address here, or it cannot log in. Locally: `ALLOWED_ORIGINS` in `compose.yaml`. |

You can also override per run: `npx cdk deploy -c budgetEmail=me@mail.com`.

### `lib/dcn-stack.ts`

| What | Where / default |
|---|---|
| Secret path prefix | `SSM_PREFIX = '/dcn/g4'` (must match `P` in `bootstrap.sh`) |
| JWT audience | `JWT_AUDIENCE = 'dcn-event-platform'` |
| Gateway throttling | `defaultRouteSettings` – 20 req/s, burst 40; `routeSettings` – register 2/10, login 5/15 (keep in sync with `ROUTE_LIMITS` in `local-gateway/server.js`) |
| Signup limit per IP | `SIGNUP_LIMIT_PER_IP` (5) and `SIGNUP_WINDOW_MINUTES` (60) in the Lambda environment |
| Lambda size / timeout / runtime | 512 MB, 30 s, Node.js 20, ARM64 |
| Aurora capacity | `serverlessV2MinCapacity: 0`, `serverlessV2MaxCapacity: 1` |
| Broker | `mq.m7g.medium`, RabbitMQ `3.13`, `SINGLE_INSTANCE` (off unless `brokerEnabled` is true) |
| Alarm thresholds | `UsersErrors` ≥ 1 error / 5 min, `Api5xx` ≥ 5 / 5 min |
| Log retention | 1 week |

### `lib/log-forwarder.ts`

Sends the Users service's warnings and errors to the broker's `system.logs` exchange, which carries the logs of the whole system (the Users container stores them: see the [broker README](local-broker/README.md#log-records-systemlogs)). The Users Lambda cannot reach the broker itself: it runs in subnets without internet access, and a NAT gateway is not free. So CloudWatch Logs passes the matching log lines to a second, small Lambda outside the VPC (`users-service/src/log-forwarder.js`), which publishes them as `g4-platform`. Requests do not wait for it. It is only created when `brokerEnabled` is true, and it needs `scripts/broker-setup.sh` to have created that user.

If the broker refuses a batch, Lambda retries it twice and then drops it; the lines stay in CloudWatch for a week. The errors of API Gateway itself (for example a 401 before any service is called) are not forwarded: the gateway keeps no access log on AWS.

### `lib/budget-stack.ts`

* Notification levels: 50 %, 80 %, 100 % actual and 100 % forecasted.
* Per-service budgets: Aurora, Amazon MQ, Lambda, API Gateway.
* `includeCredit: false` counts spending **before** credits. If your account has AWS credits and you only want alerts once you actually pay, set it to `true`.

### `bin/app.ts`

* Region is `eu-north-1`, the only region the organization SCP allows. It is set in `.env` (`AWS_REGION`) and as `R` in `scripts/deploy.sh`, `destroy.sh` and `remove_parameters.sh`.

---

## Prerequisites and first-time setup

1. **AWS account** – create one at aws.amazon.com. Do **not** use the root user for daily work.
2. **IAM user or SSO login** with admin permissions (for a course project, `AdministratorAccess` is the simplest).
3. Install: **Node.js 20+**, **AWS CLI v2**, **OpenSSL**, and a **bash** shell (on Windows use WSL or Git Bash).
4. Configure credentials:
   ```bash
   aws configure          # access key, secret key, region: eu-north-1
   aws sts get-caller-identity   # should print your account id
   ```
5. Install the project:
   ```bash
   npm install
   ```
6. Edit `cdk.json` (at least `budgetEmail`).

---

## Commands

| Command | What it does |
|---|---|
| `npm run build` | Type-checks the TypeScript (no output files). |
| `npx cdk synth` | Generates the CloudFormation template locally; nothing is created. Good for catching errors. |
| `npx cdk diff` | Shows what would change in AWS. |
| `npx cdk bootstrap` | One-time preparation of the account/region (see below). |
| `npx cdk deploy --all --parameters DcnStack:DbPassword=... --parameters DcnStack:MqPassword=...` | Creates/updates both stacks. The two passwords are **required**. Then run `bash scripts/budgets.sh` for the budgets. |
| `bash scripts/bootstrap.sh` (or `npm run deploy`) | **Recommended:** does everything above for you. |
| `npx cdk destroy --all` | Deletes both stacks and all their resources. |

### Recommended first deployment

```bash
npm install
npx cdk synth                 # sanity check
bash scripts/bootstrap.sh     # secrets + bootstrap + deploy
```

When it finishes, the terminal prints **Outputs**: `ApiUrl`, `UsersFunctionUrl`, `DbEndpoint`, `BrokerAmqpEndpoint`.

Then check your inbox and **confirm the SNS subscription email** ("AWS Notification – Subscription Confirmation"); without it, CloudWatch alarm emails are not delivered.

---

## What `scripts/bootstrap.sh` does, and why

The script has four jobs.

**1. Create the secrets in SSM (only the first time).**
If `/dcn/g4/db-password` does not exist yet, it generates and stores four encrypted (`SecureString`) parameters:

| Parameter | Content | Used by |
|---|---|---|
| `/dcn/g4/jwt-private-key` | RSA 2048 private key | Users Lambda signs JWTs |
| `/dcn/g4/db-password` | random password | Aurora master password + Users Lambda |
| `/dcn/g4/mq-password` | random password | RabbitMQ admin user |
| `/dcn/g4/service-key` | random hex string | Services calling Users directly (`X-Service-Key`) |

*Why it is necessary:* secrets must never be committed to Git, and CDK cannot create `SecureString` parameters. Generating them outside the code keeps the key out of the repository and the template. Because it only generates when missing, running the script again does **not** rotate your secrets (which would break the existing database).

**2. Run `cdk bootstrap`.**
This is an AWS/CDK step, not specific to this project. It creates a helper stack (`CDKToolkit`) with an S3 bucket and IAM roles. CDK uses it to upload the Lambda code before CloudFormation can use it. It is needed once per account+region and is harmless to re-run.

**3. Run `cdk deploy --all` with the passwords.**
The script reads the passwords back from SSM and passes them as CloudFormation `--parameters` (marked `noEcho`, so they are hidden in the console). Aurora and RabbitMQ need the password at creation time, and the Lambda reads the same value from SSM at runtime, so both sides always match. `--require-approval never` skips the interactive confirmation of IAM changes.

**4. Create the budgets (`scripts/budgets.sh`).**
It creates the five monthly budgets with the AWS CLI, using `budgetEmail` and `budgetLimitUsd` from `cdk.json`. It recreates them on every run, so changes to those values apply. Run it on its own after changing them: `bash scripts/budgets.sh`.

> Despite the similar name, `bootstrap.sh` ≠ `cdk bootstrap`. The script *includes* `cdk bootstrap` as one step.

---

## After deployment: what you still need to do

1. **Implement the Users service.** `users-service/index.js` is a stub that returns `501`. Replace it with your bundled Express app (`exports.handler = serverless(app)`) including dependencies (`pg`, `bcrypt`, `jsonwebtoken`, AWS SDK for SSM, etc.). The Lambda receives these environment variables:
   `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `SSM_DB_PASSWORD`, `SSM_JWT_PRIVATE_KEY`, `SSM_SERVICE_KEY`, `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_EXPIRES_IN`.
   The app must serve the two `/.well-known/` routes, put `iss = JWT_ISSUER`, `aud = JWT_AUDIENCE`, `sub = user_id` and `roles = "a,b"` (comma-separated string) in each token, and verify `X-Service-Key` on internal calls.
2. **Create the database tables.** CDK creates the empty `users` database only. Run your migrations from the Lambda (the DB is in a private network and not reachable from your laptop).
3. **Broker.** It is off by default (`"brokerEnabled": false`) and only turned on for the integration week and the demo. Until then, groups develop against [`local-broker/`](local-broker/), a local copy with the same setup (`docker compose up -d`). To turn the broker on: set `"brokerEnabled": true`, deploy, run `bash scripts/broker-setup.sh` (creates one user per group service; passwords in SSM at `/dcn/g4/mq-users/<user>`, kept across rebuilds), and send each group its user, password and the new `BrokerAmqpEndpoint`. Never share `dcn_admin`. The local broker picks up changes to the setup in `broker-setup.mjs` by itself: its `broker-init` container rebuilds the definitions from that script at every `docker compose up`. If you change the users, permissions or limits, update `scripts/test/fixtures/broker-definitions.expected.json` too (`node --test scripts/test/*.test.mjs` fails until you do).
4. **Fill in the other groups' URLs** in `cdk.json` and redeploy.

---

## Cost control

* Budgets: `bash scripts/budgets.sh` (run once after deploying `DcnBudgetStack`; `--delete` removes them).
* The kill switch (`lib/budget-stack.ts`, `lib/kill-switch/`) shuts the stack down if costs or usage run away. Confirm the SNS subscription email after the first deploy. Recovery steps are kept privately by the team.
* When you finish the course, run `bash scripts/destroy.sh` to stop all charges.

---

## Cleaning up

```bash
bash scripts/budgets.sh --delete
npx cdk destroy --all
aws ssm delete-parameters --region eu-north-1 --names \
  /dcn/g4/jwt-private-key /dcn/g4/db-password /dcn/g4/mq-password /dcn/g4/service-key
```

`destroy` removes both stacks (the database is configured to delete without a final backup). The SSM parameters are not managed by CDK, so delete them yourself. The `CDKToolkit` stack from `cdk bootstrap` stays; it is free and reusable.

---

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Set "budgetEmail" in cdk.json` | You haven't replaced the placeholder email. |
| `Unable to resolve AWS account` / credentials errors | Run `aws configure` / `aws sso login`; check `aws sts get-caller-identity`. |
| "This stack uses assets, so the toolkit stack must be deployed" | Run `npx cdk bootstrap` (the script already does). |
| `Parameters: [DbPassword, MqPassword] must have values` | You ran `cdk deploy` directly; use `bootstrap.sh` or pass `--parameters`. |
| `401` on every protected route | Token `iss`/`aud` doesn't match `JWT_ISSUER`/`JWT_AUDIENCE`, or the JWKS routes aren't implemented. |
| First request after idle is very slow or times out | Aurora is resuming from pause (can take ~15 s). Retry. |
| `ValidationException` about Aurora version or min capacity 0 | Your `aws-cdk-lib` or the engine version is too old; update `aws-cdk-lib` (`npm update`) or adjust `VER_16_6`. |
| No alarm emails | SNS subscription not confirmed (check spam). |
