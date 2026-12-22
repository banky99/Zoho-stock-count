# Inventory Issues for Zoho Inventory

Inventory Issues is a Node.js web application for requesting, approving, and posting inventory issues to Zoho Inventory. It is designed as a controlled stock-movement workflow: requesters submit issues, an approver independently reviews them, and an authorized storekeeper posts them to Zoho.

The application is intentionally scoped to inventory consumption and issue control. It does not replace Zoho Inventory and does not calculate inventory valuation. Zoho continues to determine FIFO, average, or standard cost behavior.

## Core workflow

1. A requester creates an issue against an organization and warehouse.
2. The app checks live warehouse stock before the request is accepted.
3. A separate approver approves or rejects the request.
4. A storekeeper or admin rechecks stock and tracking allocations.
5. The app posts a negative Zoho Inventory quantity adjustment.
6. PostgreSQL records issue details, assigned owners, actors, timestamps, audit events, and attachments.

Mapped approvers can be assigned by department or cost center. A cost-center rule takes precedence over a department rule. Unmatched requests remain in the shared approver queue. A requester cannot approve their own request.

## Features

- Request inventory for departments, cost centers, projects, work orders, or recipients
- Live warehouse stock checks instead of organization-wide stock assumptions
- Independent approval and posting stages
- Department and cost-center approval routing
- Role-based access for requester, approver, storekeeper, and admin roles
- Per-role access controls for issue entry, history, approvals, and reports
- Lot, serial, and storage/bin allocation support where supported by Zoho
- Private database-backed attachments
- Consumption reports by department, project, item, requester, and month
- Migration-safe PostgreSQL schema initialization
- Encrypted storage of Zoho refresh tokens
- Login attempt limiting and server-side session storage
- Bounded Zoho request rates and short retry handling

## Technology

- Node.js 20.18.3 or later
- Native Node HTTP server
- ES modules
- Vanilla HTML, CSS, and JavaScript
- PostgreSQL 14 or later
- `pg` PostgreSQL client
- Zoho Inventory OAuth and REST APIs
- Render Blueprint deployment support
- GitHub Actions keepalive workflow

The server, static assets, OAuth flow, API routes, and persistence initialization are in the repository's existing application entry points:

- `server.mjs` - HTTP server, authentication, API routes, and Zoho integration
- `persistence.mjs` - PostgreSQL schema and persistence operations
- `public/` - browser interface
- `server.test.mjs` - Node test suite
- `render.yaml` - Render deployment blueprint
- `.github/workflows/render-keepalive.yml` - optional Render health ping

This repository does not contain a build-time frontend framework or generated bundle. `npm start` runs the Node server directly.

## Requirements

- Node.js 20.18.3 or later
- PostgreSQL 14 or later
- A Zoho Inventory organization
- A Zoho API Console server-based OAuth client
- A stable encryption key for stored Zoho refresh tokens

## Local setup

1. Clone the repository:

   ```bash
   git clone https://github.com/banky99/Zoho-stock-count.git
   cd Zoho-stock-count
   npm ci
   ```

2. Create a PostgreSQL database.

3. Copy `.env.example` to `.env`.

4. Configure the environment variables described below.

5. Start the application:

   ```bash
   npm start
   ```

6. Open `http://localhost:3000`.

If the database has no users, the server creates the first administrator from `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD`.

### Zoho OAuth setup

Create a **Server-based Applications** OAuth client in the [Zoho API Console](https://api-console.zoho.com/).

Register these authorized redirect URIs:

- Local: `http://localhost:3000/api/auth/callback`
- Production: `https://<your-production-domain>/api/auth/callback`

The exact production callback must match `ZOHO_REDIRECT_URI`. Use the Accounts URL and API domain for the Zoho data center used by the account.

The app requests:

- `ZohoInventory.items.READ`
- `ZohoInventory.settings.READ`
- `ZohoInventory.inventoryadjustments.CREATE`
- `ZohoBooks.settings.READ`
- `ZohoBooks.accountants.READ`

The chart-of-accounts request requires Zoho Books to be enabled and accessible to the connected Zoho user. If Zoho scopes change, disconnect and reconnect Zoho to obtain updated consent.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `ZOHO_CLIENT_ID` | Yes | Zoho OAuth client ID |
| `ZOHO_CLIENT_SECRET` | Yes | Zoho OAuth client secret |
| `ZOHO_REDIRECT_URI` | Production | Exact OAuth callback URL |
| `ZOHO_ACCOUNTS_URL` | No | Zoho accounts domain; defaults to `https://accounts.zoho.com` |
| `ZOHO_API_DOMAIN` | No | Zoho API domain; defaults to `https://www.zohoapis.com` |
| `ZOHO_REQUESTS_PER_MINUTE` | No | Local Zoho API throttle; defaults to 20 |
| `BOOTSTRAP_ADMIN_EMAIL` | First run | Email used to create the initial administrator |
| `BOOTSTRAP_ADMIN_PASSWORD` | First run | Initial administrator password; at least 14 characters |
| `BOOTSTRAP_ADMIN_NAME` | No | Initial administrator display name |
| `TOKEN_ENCRYPTION_KEY` | Production | Stable 32-byte key, preferably 64 hexadecimal characters |
| `DATABASE_SSL` | No | Set to `true` for hosted PostgreSQL that requires TLS |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | No | Certificate verification flag; defaults to enabled |
| `NODE_ENV` | Hosting | Set to `production` on hosted deployments |
| `PORT` | No | HTTP port; defaults to 10000 for the server and 3000 for local OAuth callback configuration |

Generate `TOKEN_ENCRYPTION_KEY` with:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Keep this key secret and stable. Changing or losing it makes stored Zoho refresh tokens undecryptable.

Neon and other hosted PostgreSQL URLs commonly enable TLS in `sslmode`. The app also preserves that URL behavior. For a hosted PostgreSQL URL that does not enable SSL, set `DATABASE_SSL=true`.

## Neon setup

A Neon connection string can be used as `DATABASE_URL`. A typical workflow is:

```bash
npm i -g neon@latest
neon init -y --org-id <org-id> --project-id <project-id> --branch <branch> --services postgres
neon deploy
```

Use `npx neon@latest` instead of `neon` if the global CLI is unavailable. Configure the pooled PostgreSQL connection string and keep `DATABASE_SSL` consistent with the service's TLS requirements.

## Render deployment

1. Create or use the GitHub repository while keeping `.env` and local credentials out of source control.
2. In Render, create a Blueprint from the repository and deploy `render.yaml`.
3. Set the following service environment variables:
   - `ZOHO_CLIENT_ID`
   - `ZOHO_CLIENT_SECRET`
   - `ZOHO_REDIRECT_URI`
   - `BOOTSTRAP_ADMIN_EMAIL`
   - `BOOTSTRAP_ADMIN_PASSWORD`
   - `TOKEN_ENCRYPTION_KEY`
4. Register the exact HTTPS callback URL in the Zoho OAuth client.
5. Deploy and sign in with the bootstrap administrator.
6. Connect Zoho from the deployed application.
7. Remove `BOOTSTRAP_ADMIN_PASSWORD` from the service environment after the first administrator exists.

`render.yaml` provisions a Render PostgreSQL database and a free web service. The free service can sleep or restart, and PostgreSQL and encrypted Zoho tokens remain stored in the database. `.github/workflows/render-keepalive.yml` may ping the health endpoint every ten minutes to reduce idle sleep, but this is best-effort and does not guarantee uptime.

The keepalive workflow uses nearly all of Render's free monthly instance-hours if left running continuously. Choose an always-on plan for production availability.

## Stock posting behavior

For an issue line, the app submits a negative Zoho Inventory quantity adjustment with:

- Selected organization and warehouse
- Issue date and reason
- Issue reference and workflow metadata
- Zoho item ID and quantity
- Unit of measure
- Adjustment account ID
- Batch, serial, or storage allocation when applicable

The app uses the item's configured purchase/COGS account as the adjustment offset when no account override is selected. Zoho supplies the inventory asset account used for the balancing entry. No separate Zoho Books journal is created.

If an item has no purchase/COGS account, the issue cannot be posted. The storekeeper rechecks current warehouse stock and tracking allocations immediately before posting.

If a Zoho posting result is uncertain, the issue is locked to prevent duplicate stock deductions. An administrator must verify in Zoho that no adjustment exists before using **Confirm no Zoho post & unlock**.

## Data and attachments

PostgreSQL stores:

- Application users, password hashes, roles, and sessions
- Encrypted Zoho refresh tokens
- Issue requests and workflow status
- Approver assignments
- Actor and timestamp audit events
- Submission-time item snapshots
- Routing rules and role section settings
- Private PDF, PNG, JPEG, TXT, and CSV attachments

Attachment uploads are limited to five files and 7 MB total per issue.

Startup applies migration-safe schema updates to existing databases. It also moves interrupted `posting` records into `posting_failed` so an administrator can verify Zoho before retrying.

## Backup and recovery

Back up PostgreSQL regularly and store backups separately from application credentials.

Keep `TOKEN_ENCRYPTION_KEY` with restricted backups of the environment configuration. A database backup cannot recover encrypted Zoho refresh tokens without the matching key.

When restoring a database, restore the matching key and database snapshot together. Changing `TOKEN_ENCRYPTION_KEY` will make existing Zoho refresh tokens unreadable.

## Security notes

- Do not commit `.env`, OAuth secrets, database credentials, encryption keys, or backups.
- Use strong, unique administrator passwords.
- Restrict PostgreSQL access and use TLS for hosted databases.
- Protect the Render or hosting environment variables and GitHub Actions settings.
- Treat the public repository as public source code only; it must not contain credentials or private Zoho data.
- Zoho refresh tokens are encrypted at rest in PostgreSQL. Access tokens are held by the server and refreshed as needed.
- Remove or rotate bootstrap credentials after initial setup.

## Commands

| Command | Purpose |
| --- | --- |
| `npm start` | Run the local web application |
| `npm run build` | Validate JavaScript syntax |
| `npm test` | Run the Node.js test suite |
| `npm ci` | Install exact dependencies from `package-lock.json` |

`npm run build` validates the server, persistence module, and browser JavaScript. The Node application runs directly and does not require a separate compilation step.
