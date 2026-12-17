# Inventory Issues for Zoho Inventory

A small web app for requesting, approving, and issuing inventory from Zoho Inventory. OAuth credentials and tokens stay on the Node server. Every request is checked against live warehouse stock, reviewed by a separate approver, and rechecked immediately before a storekeeper posts it to Zoho.

## Requirements

- Node.js 20.18.3 or later
- PostgreSQL 14 or later
- A Zoho Inventory organization
- A Zoho API Console server-based OAuth client

## Set up the application

1. In the [Zoho API Console](https://api-console.zoho.com/), create a **Server-based Applications** client.
2. Add the local callback `http://localhost:3000/api/auth/callback` and your deployed callback URL as authorized redirect URIs.
3. Create a PostgreSQL database and copy `.env.example` to `.env`. For Neon, install the CLI with `npm i -g neon@latest`, then link and deploy your Postgres service with `neon init -y --org-id <org-id> --project-id <project-id> --branch <branch> --services postgres` and `neon deploy`. The CLI pulls the pooled connection string into `.env` as `DATABASE_URL`; use `npx neon@latest` in place of `neon` if the global install is unavailable.
4. Set `DATABASE_URL`, `BOOTSTRAP_ADMIN_EMAIL`, and a unique `BOOTSTRAP_ADMIN_PASSWORD` of at least 14 characters. These bootstrap credentials create the first admin only when the database has no users.
5. Generate a 32-byte encryption key with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` and set `TOKEN_ENCRYPTION_KEY`. Keep it secret and stable; stored Zoho refresh tokens cannot be decrypted if this key is changed or lost.
6. Set `ZOHO_CLIENT_ID` and `ZOHO_CLIENT_SECRET`. Set `ZOHO_ACCOUNTS_URL` and `ZOHO_API_DOMAIN` to the matching Zoho data center. For example, an EU account uses `https://accounts.zoho.eu` and `https://www.zohoapis.eu`. Optionally set `ZOHO_REQUESTS_PER_MINUTE` to keep the app under your Zoho organization’s per-minute limit; the default is 20 requests/minute. The server retries brief rate limits and reports longer Zoho rate limits immediately so requests do not remain pending for minutes.
7. Run `npm ci`, then `npm start`. Sign in at [http://localhost:3000](http://localhost:3000), then connect your Zoho account.

The OAuth flow requests read access to Inventory items and settings, read access to Zoho Books settings and accountants (the chart-of-accounts API requires `ZohoBooks.accountants.READ`), and permission to create inventory adjustments. A Zoho user must approve access in Zoho. If the requested permissions change, disconnect and reconnect Zoho to grant the updated access.

Neon connection URLs enable TLS through their `sslmode` parameter. The app preserves SSL options from the URL; for a hosted PostgreSQL service whose URL does not specify SSL, set `DATABASE_SSL=true`. Certificate verification remains enabled unless `DATABASE_SSL_REJECT_UNAUTHORIZED=false` is explicitly configured.

## Issue inventory

Open **Inventory issue** to request stock for a department, cost center, project, or work order. A standard issue record should identify its date, organization and source warehouse, reason, reference, authenticated requester, intended recipient, item and SKU, quantity and unit of measure, and any relevant project or cost allocation. This app records those details along with notes and supporting documents. Select the organization and warehouse, search item lines by name or SKU, and optionally choose an active expense or COGS account from Zoho's chart of accounts. The selected item's current on-hand quantity at that warehouse is shown on its issue line; if Zoho does not return location stock, the app says so rather than showing organization-wide stock. Leaving the account selector on its default uses the item's configured purchase/COGS account.

The app checks live warehouse stock before creating the Zoho quantity adjustment. Lot-tracked items can load available batches and select a batch per line; add another line to split an item across batches. Serial-tracked items can load and select available serial numbers, one per whole unit. Bin/storage IDs can be provided for items that require bin allocation. Zoho revalidates the stock and tracking allocations when the negative adjustment is created.

Each request requires one separate approver before a storekeeper (or admin) can post it. The authenticated requester, approver, and issuing storekeeper are recorded with actor- and time-stamped audit events; approval and posting are distinct steps. The requester can specify an intended recipient, and the storekeeper confirms who received the stock at handoff. An admin can configure exact department and cost-center routing rules under **User access**. A matching cost center takes precedence over a department rule; unmatched requests remain in the shared approver queue. A mapped approver is the only non-admin approver who can approve or reject that request. Approvers cannot approve their own requests. The history and approval queues show the current owner/stage (assigned approver, approver queue, storekeeper queue, or admin review). The storekeeper revalidates current Zoho stock and tracking allocations immediately before posting. Successful issues create Zoho Inventory negative quantity adjustments, using the configured Zoho inventory valuation method; the app does not calculate or override FIFO, average, or standard cost. Department, cost center, project, work-order, recipient, and handoff details are stored in the adjustment description; account IDs are submitted per line and validated by Zoho.

Issues, workflow status, approver assignments, actor/time-stamped audit events, and attachments are stored in PostgreSQL. Issue lines retain the Zoho item ID, name, SKU, quantity, unit, and adjustment account as a submission-time snapshot. Startup applies migration-safe schema updates to existing databases. Uploaded documents are private database records (PDF, PNG, JPEG, TXT, or CSV; up to five files and 7 MB total per issue). Admins can enable or disable inventory issue, issue history, approvals, and reports per role. Both the navigation and corresponding API routes enforce those settings; admins retain access to all sections. Consumption reports summarize posted issues by department, project, item, requester, and month.

Zoho Inventory documents **Inventory Adjustments** as the stock transaction used to account for movements outside normal sales and purchasing. Its API record includes a date, reason, reference, adjustment type, and line items with item, quantity, unit, account, and location, plus batch/serial/storage allocations when applicable. This app wraps a negative quantity adjustment in its own requisition and independent approval workflow. See [Zoho Inventory Inventory Adjustments API](https://www.zoho.com/inventory/api/v1/inventoryadjustments/).

If Zoho denies the chart-of-accounts request, the app reports the Zoho Books endpoint and response code. Confirm that Zoho Books is enabled for the selected organization and that the connected Zoho user can access it. The chart-of-accounts endpoint requires the `ZohoBooks.accountants.READ` OAuth scope. Disconnect and reconnect Zoho after deploying a scope change so the stored refresh token reflects the updated consent.

If a Zoho posting result is uncertain, the request is locked to prevent an accidental duplicate stock deduction. An admin must verify in Zoho that no adjustment was created before using **Confirm no Zoho post & unlock**. Keep regular encrypted PostgreSQL backups; database backups and the `TOKEN_ENCRYPTION_KEY` must be protected together.

The app creates Zoho Inventory quantity adjustments with the selected warehouse on the adjustment lines and each item's configured purchase/COGS account as the adjustment offset (`adjustment_account_id`). Zoho uses the item's inventory asset account for the balancing entry. No separate Zoho Books journal is created. If any requested item has no purchase/COGS account, the request is stopped before it can be posted.

Issue requests, workflow events, attachments, accounts, sessions, and encrypted Zoho refresh tokens are persisted in PostgreSQL. Access tokens remain in server memory and are refreshed from the stored token when needed.

If the Zoho callback fails, check the server logs. In production, `TOKEN_ENCRYPTION_KEY` must be set to a stable, random 32-byte key (64 hex characters or base64); the app validates it on startup because it is required to safely store Zoho refresh tokens. Also confirm that `ZOHO_REDIRECT_URI` exactly matches the authorized callback URL in the Zoho API Console.

## Render deployment

1. Push this project to a **private** GitHub repository. `.env` is ignored; never add credentials to GitHub.
2. Create a Render Blueprint from the repository and deploy `render.yaml`. The blueprint provisions a persistent PostgreSQL database.
3. Set `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` (at least 14 characters), `TOKEN_ENCRYPTION_KEY` (64 hex characters), `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, and the exact `ZOHO_REDIRECT_URI` in the web service environment.
4. Add the HTTPS callback URL to the Zoho OAuth client's authorized redirect URIs. Keep the Accounts URL and API domain in the Zoho data center used by your account.
5. Deploy, visit the service URL, sign in with the bootstrap admin account, and connect Zoho. Remove the bootstrap password from the service environment after the first account is created. Start the OAuth connection from the deployed app so Zoho returns to the correct callback.

The web service uses Render's free plan in this starter blueprint; it may sleep between requests, but PostgreSQL and encrypted Zoho refresh tokens persist across restarts. The scheduled GitHub Actions workflow pings `/healthz` every 10 minutes to reduce idle sleep; it must be on the default GitHub branch with Actions enabled. This is best-effort, and Render may still restart a free service. Keeping it awake this way uses nearly all of the workspace's 750 free instance hours each month. For higher availability, choose an always-on web-service plan. Back up PostgreSQL and retain the encryption key before production use.

## Commands

- `npm start` — run the local web app
- `npm run build` — validate JavaScript syntax (the Node app runs directly without a compilation step)
- `npm test` — run the Node.js unit tests
