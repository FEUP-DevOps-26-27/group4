# DCN Group 4

| Folder | What it is |
|---|---|
| [`frontend/`](frontend/) | React + Vite web app, runs locally |
| [`dcn_architecture/`](dcn_architecture/) | AWS CDK infrastructure + Users service (Lambda). Runs on AWS only, see its [README](dcn_architecture/README.md). |

## Frontend status

The frontend is a real API client, not just a mock. Every request goes through one function ([`src/lib/api.ts`](frontend/src/lib/api.ts)), which sends it to one of two backends:

- **Demo mode** (when environment variable `VITE_API_URL` is empty or missing): an in-browser mock backend answers. It copies our Users service and has sample data for the other groups' domains. It includes demo accounts, and its data is kept in `localStorage`.
- **Real mode** (when `VITE_API_URL` is set): requests go to the deployed API Gateway. In dev, Vite forwards `/api/*` to the gateway, so no CORS setup is needed.

What works against the real backend:

| Area | Owner | Status |
|---|---|---|
| Register, login, JWT, profile, admin role changes | G4 (us) | Ready: matches our Users service exactly. |
| Events, reservations, payments, reviews, venues | G1, G2, G3, G5 | Not yet. `cdk.json` still points these routes at placeholder URLs, and the frontend guesses their API formats, so these pages may need changes once those services exist. |

## Run the frontend

Requires Node.js 22+.

```bash
cd frontend
npm install
npm run dev        # http://localhost:5173
```

This starts in **demo mode**. To use the **real backend**:

1. Deploy the backend first. Follow [`dcn_architecture/README.md`](dcn_architecture/README.md): set a real `budgetEmail` in `cdk.json`, then run `bash scripts/bootstrap.sh` from Git Bash. Copy the `ApiUrl` shown in the output.
2. Create `frontend/.env.local` (it is git-ignored):

   ```
   VITE_API_URL=https://<id>.execute-api.eu-west-1.amazonaws.com
   ```

3. Restart `npm run dev`. The "Demo backend" banner disappears, and the Status page shows "Live gateway".

To go back to demo mode, delete `.env.local` or add `VITE_API_MODE=mock`.
