# DCN Group 4

## Other groups: run our platform on your machine

You only need Docker. One command starts a local copy of everything Group 4 runs for you: the API Gateway, the Users service that signs logins, and the RabbitMQ broker with your group's user.

```bash
git clone https://github.com/FEUP-DevOps-26-27/group4.git
cd group4
docker compose up -d --build
```

The first start takes about a minute. `docker compose down` stops it, and `docker compose down -v` also deletes all accounts, queues and messages.

| What | Address | Login |
|---|---|---|
| API Gateway: same routes and token checks as on AWS | http://localhost:8080 | Create an account with `POST /users/register` `{ "name", "email", "password" }`, then sign in with `POST /users/login` |
| Token keys (JWKS) | http://localhost:8080/.well-known/jwks.json | Tokens here have issuer `http://localhost:8080` |
| RabbitMQ (AMQP) | `amqp://<user>:local-<user>-password@localhost:5672` | Your user, e.g. `g3-ticketing`: see the [broker README](dcn_architecture/local-broker/README.md) |
| RabbitMQ web UI | http://localhost:15672 | `dcn_admin` / `local-dev-password` |
| Users lookup, for your server only: `GET /users/{userId}` and `GET /users?email=` | http://localhost:8082 | Header `X-Service-Key: local-dev-service-key` |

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
| Broker password | `local-<user>-password` | sent to your group privately |
| Users lookup address and `X-Service-Key` | `http://localhost:8082`, `local-dev-service-key` | the Users service address, and a key sent privately |

Also different on AWS: every route shares a limit of 20 requests a second (bursts of 40), each network can create only 5 accounts an hour, Group 4 grants the roles (send us the emails), and your service must have a public HTTPS address.

If a port is already in use on your machine, stop whatever uses it. The ports are 8080, 8081, 8082, 5672, 15672, 55432, 9090 (Prometheus) and 3001 (Grafana).

---

## Group 4's own notes

| Folder | What it is |
|---|---|
| [`frontend/`](frontend/) | React + Vite web app, runs locally |
| [`dcn_architecture/`](dcn_architecture/) | AWS CDK infrastructure + Users service. Deploys to AWS, or runs locally with Docker. See its [README](dcn_architecture/README.md). |

## Frontend status

Every request goes through one function ([`src/lib/api.ts`](frontend/src/lib/api.ts)), which sends it to one of two backends:

- **Demo mode** (when environment variable `VITE_API_URL` is empty or missing): an in-browser mock backend answers. It copies our Users service and has sample data for the other groups' domains. It includes demo accounts, and its data is kept in `localStorage`.
- **Real mode** (when `VITE_API_URL` is set): requests go to the deployed API Gateway. In dev, Vite forwards `/api/*` to the gateway, so no CORS setup is needed.

What works against the real backend:

| Area | Owner | Status |
|---|---|---|
| Register, login, JWT, profile, admin role changes | G4 (us) | Ready: matches our Users service exactly. |
| Reviews and ratings | G1 | Ready: follows G1's published API ([`openapi.json`](https://github.com/FEUP-DevOps-26-27/Group-1/blob/main/openapi.json)), and `cdk.json` points `/reviews` and `/ratings` at G1's live service. Writing a review also needs G3 to be live: G1 asks G3 whether the author had a ticket. |
| Events, reservations, payments, venues | G2, G3, G5 | Not yet. `cdk.json` still points these routes at placeholder URLs, and the frontend guesses their API formats, so these pages may need changes once those services exist. |

## Roles and access

People who are not signed in are **guests**. Every account has **client**; an admin can add **promoter**, **venue-manager** and **admin** on top, in any combination. Promoters run events; venue managers own venues in Places (G5). The roles live in our Users service and travel in the token; what each role may do in a service is checked by the group that owns it.

| | Guest | Client | Promoter | Venue manager | Admin |
|---|---|---|---|---|---|
| Browse events, sign up, sign in | ✓ | ✓ | ✓ | ✓ | ✓ |
| Own profile, buy and return tickets, billing, review events you attended | | ✓ | ✓ | ✓ | ✓ |
| Event studio: find venues, publish, postpone and cancel own events, see their ratings and reviews | | | ✓ | | |
| Venues: search listed venues, with their ratings and, on request, their reviews | | | ✓ | ✓ | ✓ |
| My venues: submit, edit, unlist/relist and remove own venues; see and cancel their bookings | | | | ✓ | |
| Venue charges: what you owe for the venues you booked (admins see all) | | | ✓ | | ✓ |
| Users: search accounts, grant promoter/venue-manager/admin, suspend | | | | | ✓ |
| Activity log, system status, API console | | | | | ✓ |

### What promoters do, and what the frontend expects from the other groups

These follow the requirements ("as a promoter…") and the project diagram. Venue requests use **G5's published API** ([`openapi.yaml`](https://github.com/FEUP-DevOps-26-27/places/blob/main/openapi.yaml)) as it is. Reviews use **G1's published API** ([`openapi.json`](https://github.com/FEUP-DevOps-26-27/Group-1/blob/main/openapi.json)) too. The G2 and G3 formats are still **proposals**: the demo backend ([`mock.ts`](frontend/src/lib/mock.ts)) implements them, and we will adapt the frontend if a group chooses differently.

| Promoter can… | Request | Owner |
|---|---|---|
| Find venues for an event | `GET /venues?city=&minCapacity=&from=&to=&days=` (Listed venues with `days` free days in a row between `from` and `to`), then `GET /venues/{id}/availability?firstDay=&lastDay=` → `{ available, takenDays }` to offer the start days | G5 |
| Publish the event on one of them | `POST /events` `{ title, category, description, venue_id, starts_at, days, ticket_prices: [{ section, price, seats }] }`. G2 then books the venue with G5 (`POST /bookings`, service to service) and passes on G5's 409 if the days are taken. | G2 → G5 |
| See venues' ratings, and their reviews if asked | `rating` on each venue from `GET /venues`; `GET /reviews?venueId=&target=VENUE` and `GET /ratings/venues/{venueId}` | G5, G1 |
| See ratings and reviews of their own events | `GET /me/events` (each event with `rating` and `review_count`), `GET /reviews?eventId=&target=EVENT` and `GET /ratings/events/{eventId}` | G2, G1 |
| Postpone an event | `PATCH /events/{id}` `{ starts_at }`: same venue, a later date. G2 rebooks with G5 (`POST /bookings` with `replacesBookingId`). Status becomes `postponed`. | G2 → G5 |
| Cancel an event | `DELETE /events/{id}`; G2 cancels the booking (`DELETE /bookings/{id}`) | G2 → G5 |
| See what they owe for venues | `GET /venue-charges`: promoters get only their own (the booking's `amount`) | G3 Billing |

- **Ticket prices belong to the event.** G5 venues have no seating sections, so the promoter sets the price levels when publishing: one "General admission", or several (for example a theatre's stalls and balcony), each with its seats. The seats add up to at most the venue's capacity.
- **Venue ratings come from reviews.** A G1 review rates either the event (`target: EVENT`) or the venue it took place in (`target: VENUE`; G1 learns the venue from the "event ended" message). G5 reads venues' ratings from G1 (`GET /ratings/venues`), and G2 can do the same for its events.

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

These follow the "as a user…" requirements and the description of places. They are proposals too, and the demo backend implements them.

| Client can… | Request | Owner |
|---|---|---|
| Buy a ticket, choosing a price level where the event has several | `POST /reservations` `{ event_id, quantity, section }`, then pay the invoice with `POST /payments` `{ invoice_id }`. Events list their prices in `ticket_prices: [{ section, price, seats, left }]`. | G3 |
| Return a ticket and be reimbursed | `POST /tickets/{id}/return` → `{ ticket, refund }`. Allowed until the event starts (any time if it was cancelled). The seat goes back on sale. A paid ticket is refunded (a payment with `status: refunded` and a negative `amount`). An unpaid one lowers its invoice instead. | G3 Ticketing, G3 Billing |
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
   | Password | `local-dev-password` |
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
   VITE_API_URL=https://<id>.execute-api.eu-west-1.amazonaws.com
   ```

3. Restart `npm run dev`. The "Demo backend" banner disappears, and the Status page shows "Live gateway".

To go back to demo mode, delete `.env.local` or add `VITE_API_MODE=mock`.
