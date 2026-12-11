# DCN Group 4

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
| Events, reservations, payments, reviews, venues | G1, G2, G3, G5 | Not yet. `cdk.json` still points these routes at placeholder URLs, and the frontend guesses their API formats, so these pages may need changes once those services exist. |

## Roles and access

People who are not signed in are **guests**. Every account has **client**; an admin can add **venue-manager** and **admin** on top.

| | Guest | Client | Venue manager | Admin |
|---|---|---|---|---|
| Browse events, sign up, sign in | ✓ | ✓ | ✓ | ✓ |
| Own profile, tickets, billing, reviews | | ✓ | ✓ | ✓ |
| Event studio (create and manage own events) | | | ✓ | |
| Venues and venue charges | | | ✓ | ✓ |
| Users: search accounts, grant venue-manager/admin, suspend | | | | ✓ |
| Activity log, system status, API console | | | | ✓ |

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
