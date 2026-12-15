# DCN Group 4

## Other groups: run our platform on your machine

You need Docker. One file with passwords and one command start a local copy of everything Group 4 runs for you: the API Gateway, the Users service that signs logins, and the RabbitMQ broker with your group's user.

```bash
git clone https://github.com/FEUP-DevOps-26-27/group4.git
cd group4
cp dcn_architecture/.env.example dcn_architecture/.env   # once: then give a value to each secret in it
docker compose up -d
```

With Node.js 22+ you do not need to write the values: `node dcn_architecture/scripts/init-secrets.mjs` creates `.env` and fills in every secret with a random one. After pulling a new version, start with `docker compose up -d --build`.

The first start takes about a minute. `docker compose down` stops it, and `docker compose down -v` also deletes all accounts, queues and messages.

**Passwords and keys.** None is written in this repository. They are environment variables, read from `dcn_architecture/.env` (git-ignored, and different on every machine). [`.env.example`](dcn_architecture/.env.example) lists every variable. If one is missing, `docker compose` stops before starting anything and names it. Use only letters, digits, `-` and `_`, because some of them go inside an address.

**Changing a value** does not reach containers that already exist: run `docker compose up -d --force-recreate` afterwards. `DB_PASSWORD` is different: PostgreSQL only reads it when the database is created, so change it there too (see "Keeping an existing database" below).

| What | Address | Login |
|---|---|---|
| API Gateway: same routes and token checks as on AWS | http://localhost:8080 | Create an account with `POST /users/register` `{ "name", "email", "password" }`, then sign in with `POST /users/login` |
| Token keys (JWKS) | http://localhost:8080/.well-known/jwks.json | Tokens here have issuer `http://localhost:8080` |
| RabbitMQ (AMQP) | `amqp://<user>:<password>@localhost:5672` | Your user, e.g. `g3-ticketing`, and its password in `.env`, e.g. `MQ_G3_TICKETING_PASSWORD`: see the [broker README](dcn_architecture/local-broker/README.md) |
| RabbitMQ web UI | http://localhost:15672 | `dcn_admin` / `MQ_ADMIN_PASSWORD` in `.env` |
| Users lookup, for your server only: `GET /users/{userId}` and `GET /users?email=` | http://localhost:8082 | Header `X-Service-Key: <SERVICE_KEY in .env>` |

Give your service these values through its own environment variables (for example from your `.env`), not written in your code.

**Send requests to your own service.** Start your service on your machine, then start ours with its address. For example, if G5's service listens on port 4005:

```bash
G5_URL=http://host.docker.internal:4005 docker compose up -d          # bash, macOS, Linux
$env:G5_URL="http://host.docker.internal:4005"; docker compose up -d  # PowerShell
```

`GET http://localhost:8080/venues/42` with a token now reaches your service as `GET /venues/42`. A path on the address is kept, as on AWS: `G5_URL=http://host.docker.internal:4005/g5` gives `/g5/venues/42`. The other variables are `G1_URL`, `G2_URL`, `G3_TICKETING_URL` and `G3_BILLING_URL`. A route whose service is not set answers 503.

**Signing in** returns `{ "access_token": "<JWT>", "token_type": "Bearer", "expires_in": 3600 }`. Send the token as `Authorization: Bearer <JWT>`.

**Give an account a role** (accounts start as `client`). Use `promoter`, `venue-manager` or `admin`, then sign in again to get a token with the new role:

```bash
docker compose exec users node -e "require('./src/index.js').handler({task:'grantRole',email:'you@example.org',add:['promoter']}).then(console.log)"
```

The [integration guide](https://claude.ai/artifact/FoFrFPqUuTD89LmQePPo6h) explains how to verify tokens, the broker rules and the events each group publishes, and gives the AWS addresses.

**What changes on AWS.** Keep these in environment variables, so moving is a configuration change:

| Setting | Here | On AWS |
|---|---|---|
| Token issuer (`iss`) and JWKS | `http://localhost:8080` | the Gateway address |
| Broker URL | `amqp://<user>:<password>@localhost:5672` | `amqps://<user>:<password>@<address>:5671` (TLS) |
| Broker password | `MQ_<USER>_PASSWORD` in `dcn_architecture/.env` | sent to your group privately (kept in AWS SSM Parameter Store) |
| Users lookup address and `X-Service-Key` | `http://localhost:8082`, `SERVICE_KEY` in `dcn_architecture/.env` | the Users service address, and a key sent privately |

Also different on AWS: every route shares a limit of 20 requests a second (bursts of 40), each network can create only 5 accounts an hour, Group 4 grants the roles (send us the emails), and your service must have a public HTTPS address.

If a port is already in use on your machine, stop whatever uses it, or move ours with the variable next to it, in `.env`:

| Port | What | Variable |
|---|---|---|
| 8080 | Gateway | `GATEWAY_PORT` |
| 8081 | Adminer | `ADMINER_PORT` |
| 8082 | Users lookup | `USERS_DIRECT_PORT` |
| 5672, 15672 | RabbitMQ, its web UI | `BROKER_PORT`, `BROKER_UI_PORT` |
| 55432 | PostgreSQL | `DB_HOST_PORT` |
| 9090 | Prometheus | `PROMETHEUS_PORT` |
| 3001 | Grafana | `GRAFANA_PORT` |

For example `GRAFANA_PORT=3005`. Tokens keep the issuer `http://localhost:8080` whatever `GATEWAY_PORT` is.

## All groups together

`compose.integration.yaml` starts our platform with the real services of Groups 1, 2, 3 and 5, each built
from its own repository at a pinned commit. Everything is then reachable through the Gateway on
http://localhost:8080, with no mocks. It uses the same `.env`, including the secrets of the other groups'
databases:

```bash
docker compose -f compose.integration.yaml build  # build first: Group 2's worker reuses an image built here
docker compose -f compose.integration.yaml up -d
docker compose -f compose.integration.yaml ps
```

The first start builds every group's image and takes several minutes. Each group has one file in
[`integration/`](integration/): to take a group's newer version, change the commit in its file. Group 2's
is their own `deploy/compose.g2.yaml`. Stop with `docker compose -f compose.integration.yaml down` (add `-v`
to delete all data).

## If it does not start

**A port is in use:** see the table of ports above. On Windows, `docker compose up` can fail with "bind: An attempt was made to access a socket in a way forbidden by its access permissions" even though nothing uses the port: Windows has reserved it (see `netsh interface ipv4 show excludedportrange protocol=tcp`). Pick another port.

**"required variable ... is missing a value":** give that variable a value in `dcn_architecture/.env`, or run `node dcn_architecture/scripts/init-secrets.mjs` to fill in the missing ones.

**Upgrading from a version with the `.secrets/` folder:** stop the old containers first, or the start fails with `device or resource busy`. Your data and passwords are kept: the script copies them from `.secrets/` to `.env`. After that you can delete `.secrets/`.

```bash
node dcn_architecture/scripts/init-secrets.mjs
docker compose down --remove-orphans
docker compose up -d --build
```

If you use `compose.integration.yaml`, stop it with `down -v`: the other groups' databases have new passwords.

**Keeping an existing database:** if the Users service logs `password authentication failed`, the database was created with another password. Either delete the local data with `docker compose down -v`, or keep it and set the password of `.env` in it:

```bash
echo "ALTER USER dcn_admin PASSWORD :'pw';" | docker compose exec -T db sh -c 'psql -U dcn_admin -d users -v pw=$(cat /run/secrets/db_password)'
docker compose restart users users-direct
```

Both lines work as they are in bash and in PowerShell. The password is read inside the container, so it never appears on your command line.

---

## Group 4's own notes

| File/Folder | What it is |
|---|---|
| [`frontend/`](frontend/) | React + Vite web app, runs locally |
| [`dcn_architecture/`](dcn_architecture/) | AWS CDK infrastructure + Users service. Deploys to AWS, or runs locally with Docker. See its [README](dcn_architecture/README.md). |
|[`dcn_architecture/RESILIENCE_OBSERVABILITY.md`](dcn_architecture/RESILIENCE_OBSERVABILITY.md)| Shows what has been implemented and how to test it in terms of resilience and observability patterns|

## Frontend status

Every request goes through one function ([`src/lib/api.ts`](frontend/src/lib/api.ts)), which sends it to one of two backends:

- **Demo mode** (when environment variable `VITE_API_URL` is empty or missing): an in-browser mock backend answers. It copies our Users service and has sample data for the other groups' domains. It includes demo accounts, and its data is kept in `localStorage`.
- **Real mode** (when `VITE_API_URL` is set): requests go to the deployed API Gateway. In dev, Vite forwards `/api/*` to the gateway, so no CORS setup is needed.

What works against the real backend:

| Area | Owner | Status |
|---|---|---|
| Register, login, JWT, profile, admin role changes | G4 (us) | Ready: matches our Users service exactly. |
| Reviews and ratings | G1 | Ready: follows G1's published API ([`openapi.json`](https://github.com/FEUP-DevOps-26-27/Group-1/blob/main/openapi.json)), and `cdk.json` points `/reviews` and `/ratings` at G1's live service. Writing a review also needs G3 to be live: G1 asks G3 whether the author had a ticket. |
| Events, promoter profiles, Event studio | G2 | Ready: follows G2's published API ([`event-service.yaml`, `promoter-service.yaml`](https://github.com/FEUP-DevOps-26-27/Group-2/tree/main/openapi)). `cdk.json` points `/events`, `/promoters` and `/me` at G2's live service (`https://51-21-190-127.sslip.io`). |
| Tickets, payments, returns, invoices, venue charges | G3 | Ready: follows G3's ticketing and billing `openapi.json` files. `cdk.json` points `/reservations`, `/tickets` and `/ticketing` at G3's live Ticketing service (`https://ticketing.13-53-98-231.sslip.io`), and `/payments`, `/invoices` and `/venue-charges` at their live Billing service (`https://billing.13-53-98-231.sslip.io`). |
| Venues | G5 | Ready: follows G5's published API. `cdk.json` points `/venues` at G5's live service (`https://places.16-170-80-134.sslip.io`). |

## Roles and access

People who are not signed in are **guests**. Every account has **client**; an admin can add **promoter**, **venue-manager** and **admin** on top, in any combination. Promoters run events; venue managers own venues in Places (G5). The roles live in our Users service and travel in the token; what each role may do in a service is checked by the group that owns it.

| | Guest | Client | Promoter | Venue manager | Admin |
|---|---|---|---|---|---|
| Browse events, sign up, sign in | ✓ | ✓ | ✓ | ✓ | ✓ |
| Own profile, buy and return tickets, billing, review events you attended | | ✓ | ✓ | ✓ | ✓ |
| Event studio: register as a promoter, create drafts, book a place, publish, set ticket prices, edit, postpone and cancel own events, see their reviews | | | ✓ | | |
| Venues: search listed venues, with their ratings and, on request, their reviews | | | ✓ | ✓ | ✓ |
| My venues: submit, edit, unlist/relist and remove own venues; see and cancel their bookings | | | | ✓ | |
| Venue charges: what you owe for the venues you booked (admins see all) | | | ✓ | | ✓ |
| Users: search accounts, grant promoter/venue-manager/admin, suspend | | | | | ✓ |
| Activity log, system status, API console | | | | | ✓ |

### What promoters do, and what the frontend expects from the other groups

These follow the requirements ("as a promoter…") and the project diagram. Events use **G2's published API** ([`event-service.yaml` and `promoter-service.yaml`](https://github.com/FEUP-DevOps-26-27/Group-2/tree/main/openapi)), ticket types and venue charges **G3's** ticketing and billing `openapi.json`, venue requests **G5's** ([`openapi.yaml`](https://github.com/FEUP-DevOps-26-27/feup.devops.places/blob/main/openapi.yaml)) and reviews **G1's** ([`openapi.json`](https://github.com/FEUP-DevOps-26-27/Group-1/blob/main/openapi.json)), each as it is. The demo backend ([`mock.ts`](frontend/src/lib/mock.ts)) implements them.

| Promoter can… | Request | Owner |
|---|---|---|
| Register as a promoter (once) | `GET /promoters/{sub}` (404 until registered), then `POST /promoters` `{ taxId, contactEmail }` with a valid NIF; change it with `PUT /promoters/me` | G2 |
| Create an event | `POST /events` `{ title, description, category, maxTickets, startDateTime, endDateTime, minAge? }` → `{ eventId }`, as a `DRAFT` without a place | G2 |
| Book a place for it | `GET /events/{id}/places?city=` (places from G5 that hold `maxTickets` and are free on those days), then `PUT /events/{id}/place` `{ placeId }`. G2 books it with G5 (`POST /bookings`, service to service). | G2 → G5 |
| Edit or delete a draft, publish it | `PUT /events/{id}` `{ title, description, category, maxTickets, minAge? }`, `DELETE /events/{id}` (drafts only), `POST /events/{id}/publish` (needs a place and a future start) | G2 |
| Set ticket types and prices | `GET /ticketing/events/{id}/sales`, then `PUT /ticketing/events/{id}/ticket-types` `{ ticketTypes: [{ name, price: "25.00", quantity }] }`. The quantities add up to at most `maxTickets`; sales open with the first type. | G3 Ticketing |
| Postpone or cancel a published event | `POST /events/{id}/postpone` `{ newStartDateTime, newEndDateTime }` (G2 rebooks the place if the days change), `POST /events/{id}/cancel` `{ reason }` (G2 cancels the booking) | G2 → G5 |
| List their events | `GET /me/events?status=&page=&limit=` → `{ items, total, page, limit }` | G2 |
| See venues' ratings, and their reviews if asked | `rating` on each place offer and each venue from `GET /venues`; `GET /reviews?venueId=&target=VENUE` and `GET /ratings/venues/{venueId}` | G5, G1 |
| See ratings and reviews of their ended events | `GET /reviews?eventId=&target=EVENT` and `GET /ratings/events/{eventId}` (G2 also offers `GET /events/{id}/rating`) | G1, G2 |
| See and pay what they owe for venues | `GET /venue-charges` (promoters get only their own; a rebooking replaces the charge, and what was paid counts as `credit`), then `POST /venue-charges/{id}/payments` `{ paymentToken, billingDetails }` with an `Idempotency-Key` header | G3 Billing |

- **Ticket types belong to G3.** The event only says how many tickets there can be (`maxTickets`); the promoter sets the types (for example a theatre's stalls and balcony) and their prices in G3 once the event is published. A type with tickets sold keeps its price and can't be removed.
- **Venue ratings come from reviews.** A G1 review rates either the event (`target: EVENT`) or the venue it took place in (`target: VENUE`; G1 learns the venue from the "event completed" message). G5 reads venues' ratings from G1 (`GET /ratings/venues`), and G2 does the same for its events.

### What venue managers do (G5's API)

G5 owns these endpoints and checks the `venue-manager` role and ownership (`sub` = the venue's `venueManagerId`). Admins have no special rights in Places. G4 only stores the role, puts it in the token and lets an admin grant it.

| Venue manager can… | Request |
|---|---|
| Submit a venue | `POST /venues` with every detail: `name`, `address { street, postalCode, city }`, `coordinates { latitude, longitude }`, `capacity`, `area`, `pricePerDay` (`"800.00"`), `type`, `images`, `equipment`, `rooms` |
| Change its details | `PATCH /venues/{id}` with only the changed details |
| Unlist or relist it | `POST /venues/{id}/unlist`, `POST /venues/{id}/relist` |
| Remove it | `DELETE /venues/{id}`: 409 while it has bookings that haven't ended |
| See its bookings, and cancel one | `GET /venues/{id}/bookings`, `DELETE /venues/{id}/bookings/{bookingId}?reason=` |

- **Finding your own venues.** G5 has no "my venues" request, and its search returns Listed venues only. The My venues page takes the caller's venues from `GET /venues` (`venueManagerId` = their id), and keeps in the browser the ids of venues submitted there, to read Unlisted ones with `GET /venues/{id}`. A search that returns the caller's own venues, Unlisted included, would remove that workaround.

### What clients do, and what the frontend expects

These follow the "as a user…" requirements and the description of places, on G2's and G3's published APIs. The demo backend implements all of them.

| Client can… | Request | Owner |
|---|---|---|
| Browse and search events, signed in or not | `GET /events?category=&city=&from=&to=&page=&limit=` (published events) and `GET /events/{id}`: public, no token needed | G2 |
| Reserve tickets, choosing a ticket type where the event has several | `GET /ticketing/events/{id}/availability` → `{ salesStatus, ticketTypes: [{ ticketTypeId, name, price, available }] }`, then `POST /reservations` `{ eventId, items: [{ ticketTypeId, quantity }] }` → a reservation `HELD` for 10 minutes (`DELETE /reservations/{id}` gives it back sooner). | G3 Ticketing |
| Pay for it | `POST /payments` `{ reservationId, paymentToken, billingDetails: { name, address, taxNumber? } }` with an `Idempotency-Key` header, then poll `GET /reservations/{id}` until `CONFIRMED`: the tickets exist then. G3 uses a test payment provider; a token starting with `tok_decline` is declined, and the checkout offers that as "Simulate a declined card". | G3 Billing, G3 Ticketing |
| See their tickets | `GET /tickets/me?page=&pageSize=`: each with its event, venue, ticket type and price. After the event G3 marks them `EXPIRED`. | G3 Ticketing |
| Return a ticket and be reimbursed | `POST /tickets/{id}/return` → 202, up to 48 hours before the event. The ticket goes back on sale and G3 Billing refunds it shortly after, with a credit note. When an event is cancelled, G3 cancels and refunds its tickets itself. | G3 Ticketing, G3 Billing |
| See invoices and credit notes | `GET /invoices/me`, and each as a PDF with `GET /invoices/{id}` and `Accept: application/pdf` | G3 Billing |
| Review an ended event and its venue | `POST /reviews` `{ eventId, target: "EVENT" \| "VENUE", rating, content }`: one review per person and target, `rating` 1–5, `content` optional (up to 2000 characters). G1 answers 422 if the event hasn't ended or was cancelled, 409 if you already reviewed it, 403 if you had no ticket. The frontend offers it on the event and from My tickets, on past events. | G1 |
| Edit or delete their review | `PATCH /reviews/{reviewId}` `{ rating, content }` (the author only), `DELETE /reviews/{reviewId}` (the author, or an admin). From the Reviews page or the event. | G1 |
| Read reviews and ratings, signed in or not | `GET /reviews?eventId=&venueId=&userId=&target=`, `GET /ratings/events/{id}`, `GET /ratings/venues/{id}`: public, no token needed. | G1 |


- The rules are enforced by the services, not by the frontend: the Users service checks them for `/admin/*` and role changes, and other groups' services must verify the token and check its `roles` claim for theirs (the Gateway sends them no `X-User-*` headers). The frontend only hides what you cannot use.
- Admin actions check the admin's **current** account in the database, so removing or suspending an admin takes effect at once. Everywhere else, a new role or a removed one applies at the person's next sign-in (tokens last 1 hour).
- Safety rules: an admin cannot remove their own admin role or suspend themselves, and the last active admin cannot be removed.
- Everything is recorded in the activity log: sign-ups, sign-ins, failed sign-ins (with the reason), profile changes and admin actions. Sign-in events are kept 90 days; admin actions are kept.
- **First admin on AWS:** register on the site, then run `bash scripts/make-admin.sh you@mail.com` from `dcn_architecture/` (needs AWS credentials; also the recovery path if no admin can sign in). After that, admins manage roles in the app.

## Deployed site

The frontend is hosted on S3 + CloudFront (stack `DcnFrontendStack`): https://d1ttfjw3d5itsj.cloudfront.net

- **Automatic:** every push to `main` that changes `frontend/` or `dcn_architecture/` runs [the workflow](.github/workflows/deploy-infra.yml). It deploys the backend first, then builds the frontend against the live gateway and publishes it. Pull requests only check that it builds.
- **By hand:** `bash scripts/deploy-frontend.sh` from `dcn_architecture/` (needs Node 22+, the AWS CLI and credentials). It deploys the frontend stack only.
- If the site's address ever changes, add the new one to `frontendOrigins` in [`cdk.json`](dcn_architecture/cdk.json) and redeploy the backend, or the gateway's CORS blocks the site's API calls.

## Run the frontend

Requires Node.js 22+.

```bash
cd frontend
npm install
npm run dev        # http://localhost:5173
```

This starts in **demo mode**.

### With the real backend on your machine (recommended)

Requires Docker Desktop.

```bash
cd dcn_architecture
cp .env.example .env                                          # once: then give a value to each secret in it
docker compose up --build -d                                  # backend on http://localhost:8080
echo VITE_API_URL=http://localhost:8080 > ../frontend/.env.local
```

Then restart `npm run dev`. Details are in [Run locally](dcn_architecture/README.md#1-run-locally).

### See the database (Adminer)

The local stack includes **Adminer**, a web page for viewing the database. It only shows the **local** database, not the one on AWS.

1. Open http://localhost:8081.
2. Log in:

   | Field | Value |
   |---|---|
   | System | **PostgreSQL** (not the default MySQL) |
   | Server | `db` |
   | Username | `dcn_admin` |
   | Password | `DB_PASSWORD` in `dcn_architecture/.env` |
   | Database | `users` |

3. In the left menu, click **users** (the table name), then **Select data** to see the rows. Each row is one account: `roles` holds the user's roles, and `password_hash` holds the bcrypt hash, never the password itself.
4. Useful actions:
   - **Edit** next to a row: change a value, for example set `roles` to `{client,admin}` to make that user an admin. The user must log in again before the new roles appear in the token.
   - **SQL command** (left menu): run any query, for example `SELECT email, roles, created_at FROM users ORDER BY created_at DESC;`
   - **Search** and **Sort** above the rows: filter by email or another column.

Changes made in Adminer apply to the database immediately. To start over with an empty database, run `docker compose down -v` in `dcn_architecture/` and start the stack again.

### With the backend on AWS

1. Deploy the backend first. Follow [`dcn_architecture/README.md`](dcn_architecture/README.md): set a real `budgetEmail` in `cdk.json`, then run `bash scripts/bootstrap.sh` from Git Bash. Copy the `ApiUrl` shown in the output.
2. Create `frontend/.env.local` (it is git-ignored):

   ```
   VITE_API_URL=https://<id>.execute-api.eu-north-1.amazonaws.com
   ```

3. Restart `npm run dev`. The "Demo backend" banner disappears, and the Status page shows "Live gateway".

To go back to demo mode, delete `.env.local` or add `VITE_API_MODE=mock`.
