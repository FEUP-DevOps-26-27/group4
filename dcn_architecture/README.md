# DCN Group 4 – AWS Infrastructure (CDK)

Infrastructure-as-code for **Group 4** of the Event Management System: the **Users microservice**, the **API Gateway** and the **RabbitMQ message broker**. Everything is written in TypeScript with the **AWS CDK** and deployed to **eu-west-1 (Ireland)**.

This guide assumes you have never used AWS before.

---

## 1. Concepts in 2 minutes

| Term | What it means |
|---|---|
| **AWS account** | Your container for all cloud resources and the bill. |
| **Region** | A geographic AWS location (`eu-west-1` = Ireland). Resources live in one region. |
| **IAM** | AWS's users/permissions system. Your CLI uses IAM credentials to act on your account. |
| **CloudFormation** | AWS's engine that creates resources from a template (JSON/YAML) and tracks them as a **stack**. |
| **CDK** | A tool that lets you write that template as TypeScript. `cdk deploy` generates the template and hands it to CloudFormation. |
| **Stack** | A group of resources deployed/deleted together. This project has two. |
| **SSM Parameter Store** | A place to keep secrets/config outside the source code. |

You write TypeScript → CDK turns it into a CloudFormation template → CloudFormation creates the real resources.

---

## 2. What gets deployed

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
| **AWS Budgets** | Cost alarms to stay inside the free tier. | `lib/budget-stack.ts` |

### The two stacks

* **`DcnStack`** – all the infrastructure above except budgets.
* **`DcnBudgetStack`** – budgets + kill switch. It depends on `DcnStack` automatically because it uses the Lambda name and API id from it.

---

## 3. How a request flows

1. A client calls `POST /users/login` → API Gateway (public route) → Users Lambda → checks the bcrypt hash in Aurora → returns a **JWT** (RS256, 1 hour).
2. The client calls a protected route (e.g. `POST /reservations`) with `Authorization: Bearer <JWT>`.
3. API Gateway's **JWT authorizer** downloads the public keys from the Users service (`/.well-known/openid-configuration` and `/.well-known/jwks.json`), then checks signature, issuer, audience and expiry. Invalid → `401`.
4. Gateway **removes** any client-sent `X-User-Id`, `X-User-Roles`, `X-Service-Name`, then **sets** `X-User-Id` (token `sub` claim) and `X-User-Roles` (token `roles` claim) and forwards to the owning service.
5. `/bookings/*` and `/internal/*` are not routed at all (404).

### Gateway routes

| Route | Target | Access |
|---|---|---|
| `POST /users/register`, `POST /users/login` | Users | Public |
| `GET /users` (`?email=`) | Users | Public at gateway, protected by `X-Service-Key` inside the app |
| `GET /.well-known/openid-configuration`, `GET /.well-known/jwks.json` | Users | Public |
| `/users/{proxy+}` | Users | JWT |
| `GET /events` | G2 | Public |
| `/events`, `/events/*`, `/promoters/*`, `/me/*` | G2 | JWT |
| `/reviews/*` | G1 | JWT |
| `/venues/*` | G5 | JWT |
| `/reservations/*`, `/tickets/*`, `/ticketing/*` | G3 Ticketing | JWT |
| `/payments/*`, `/invoices/*`, `/venue-charges/*` | G3 Billing | JWT |

---

## 4. Project layout

```
dcn-g4-infra/
├── bin/app.ts              # Entry point: creates the two stacks, sets region
├── lib/dcn-stack.ts        # Main infrastructure
├── lib/budget-stack.ts     # Budgets + kill switch
├── users-service/index.js  # Lambda code (PLACEHOLDER – replace with your Express app)
├── scripts/bootstrap.sh    # Creates secrets + deploys (see section 6)
├── cdk.json                # Settings you edit (see section 5)
├── package.json            # Dependencies and npm scripts
└── tsconfig.json           # TypeScript settings
```

---

## 5. Where to change configuration

### `cdk.json` → `context` (the main knobs)

| Key | Meaning |
|---|---|
| `budgetEmail` | **Required.** Receives budget and alarm emails. Deploy fails while it still contains `example.com`. |
| `budgetLimitUsd` | Monthly budget limit in USD (default `1`). |
| `g1Url`, `g2Url`, `g3TicketingUrl`, `g3BillingUrl`, `g5Url` | Base URLs of the other groups' services. Replace the placeholders once they exist. |

You can also override per run: `npx cdk deploy -c budgetEmail=me@mail.com`.

### `lib/dcn-stack.ts`

| What | Where / default |
|---|---|
| Secret path prefix | `SSM_PREFIX = '/dcn/g4'` (must match `P` in `bootstrap.sh`) |
| JWT audience | `JWT_AUDIENCE = 'dcn-event-platform'` |
| Gateway throttling | `defaultRouteSettings` – 20 req/s, burst 40 |
| Lambda size / timeout / runtime | 512 MB, 30 s, Node.js 20, ARM64 |
| Aurora capacity | `serverlessV2MinCapacity: 0`, `serverlessV2MaxCapacity: 1` |
| Broker | `mq.t3.micro`, RabbitMQ `3.13`, `SINGLE_INSTANCE` |
| Alarm thresholds | `UsersErrors` ≥ 1 error / 5 min, `Api5xx` ≥ 5 / 5 min |
| Log retention | 1 week |

### `lib/budget-stack.ts`

* Notification levels: 50 %, 80 %, 100 % actual and 100 % forecasted.
* Per-service budgets: Aurora, Amazon MQ, Lambda, API Gateway.
* `includeCredit: false` counts spending **before** credits. If your account has AWS credits and you only want alerts once you actually pay, set it to `true`.

### `bin/app.ts`

* Region is hardcoded to `eu-west-1`. If you change it, also change `R` in `scripts/bootstrap.sh`.

---

## 6. Prerequisites and first-time setup

1. **AWS account** – create one at aws.amazon.com. Do **not** use the root user for daily work.
2. **IAM user or SSO login** with admin permissions (for a course project, `AdministratorAccess` is the simplest).
3. Install: **Node.js 20+**, **AWS CLI v2**, **OpenSSL**, and a **bash** shell (on Windows use WSL or Git Bash).
4. Configure credentials:
   ```bash
   aws configure          # access key, secret key, region: eu-west-1
   aws sts get-caller-identity   # should print your account id
   ```
5. Install the project:
   ```bash
   npm install
   ```
6. Edit `cdk.json` (at least `budgetEmail`).

---

## 7. Commands

| Command | What it does |
|---|---|
| `npm run build` | Type-checks the TypeScript (no output files). |
| `npx cdk synth` | Generates the CloudFormation template locally; nothing is created. Good for catching errors. |
| `npx cdk diff` | Shows what would change in AWS. |
| `npx cdk bootstrap` | One-time preparation of the account/region (see below). |
| `npx cdk deploy --all --parameters DcnStack:DbPassword=... --parameters DcnStack:MqPassword=...` | Creates/updates both stacks. The two passwords are **required**. |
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

## 8. What `scripts/bootstrap.sh` does, and why

The script has three jobs.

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

> Despite the similar name, `bootstrap.sh` ≠ `cdk bootstrap`. The script *includes* `cdk bootstrap` as one step.

---

## 9. After deployment: what you still need to do

1. **Implement the Users service.** `users-service/index.js` is a stub that returns `501`. Replace it with your bundled Express app (`exports.handler = serverless(app)`) including dependencies (`pg`, `bcrypt`, `jsonwebtoken`, AWS SDK for SSM, etc.). The Lambda receives these environment variables:
   `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `SSM_DB_PASSWORD`, `SSM_JWT_PRIVATE_KEY`, `SSM_SERVICE_KEY`, `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_EXPIRES_IN`.
   The app must serve the two `/.well-known/` routes, put `iss = JWT_ISSUER`, `aud = JWT_AUDIENCE`, `sub = user_id` and `roles = "a,b"` (comma-separated string) in each token, and verify `X-Service-Key` on internal calls.
2. **Create the database tables.** CDK creates the empty `users` database only. Run your migrations from the Lambda (the DB is in a private network and not reachable from your laptop).
3. **Share broker access** with the other groups: endpoint from `BrokerAmqpEndpoint`, user `dcn_admin`, password:
   ```bash
   aws ssm get-parameter --region eu-west-1 --name /dcn/g4/mq-password --with-decryption --query Parameter.Value --output text
   ```
   The broker is publicly reachable (so other groups can connect), which is why the password is long and random.
4. **Fill in the other groups' URLs** in `cdk.json` and redeploy.

---

## 10. Cost control

* Costs depend on the account: new accounts receive AWS credits that cover these services for a limited time; older accounts pay normal rates. Check **Billing → Free Tier** in the console.
* Likely paid items: **Aurora Serverless v2** (free while paused at 0 ACU, but not part of the always-free tier), the **SSM VPC endpoint** (~$7/month), and **Amazon MQ** after any free period.
* **Budgets** email you at 50/80/100 % of `budgetLimitUsd`.
* At **100 % actual total spend**, the **kill switch** sets the Users Lambda's reserved concurrency to 0 and the API throttle to 0. It does **not** stop Aurora or the broker. To re-enable the API afterwards:
  ```bash
  aws lambda delete-function-concurrency --function-name <UsersFn name>
  aws apigatewayv2 update-stage --api-id <api id> --stage-name '$default' \
    --default-route-settings ThrottlingRateLimit=20,ThrottlingBurstLimit=40
  ```
  (Find the names in the console under Lambda / API Gateway.)
* When you finish the course, run `npx cdk destroy --all` to stop all charges.

---

## 11. Cleaning up

```bash
npx cdk destroy --all
aws ssm delete-parameters --region eu-west-1 --names \
  /dcn/g4/jwt-private-key /dcn/g4/db-password /dcn/g4/mq-password /dcn/g4/service-key
```

`destroy` removes both stacks (the database is configured to delete without a final backup). The SSM parameters are not managed by CDK, so delete them yourself. The `CDKToolkit` stack from `cdk bootstrap` stays; it is free and reusable.

---

## 12. Troubleshooting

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
