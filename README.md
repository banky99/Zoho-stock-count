# Stockroom for Zoho Inventory

A small web app for counting physical inventory and creating quantity adjustments in Zoho Inventory. OAuth credentials and tokens stay on the Node server. Before an adjustment is created, the server fetches each item's latest Zoho stock and calculates the actual difference itself.

## Requirements

- Node.js 20.18.3 or later
- A Zoho Inventory organization
- A Zoho API Console server-based OAuth client

## Set up Zoho OAuth

1. In the [Zoho API Console](https://api-console.zoho.com/), create a **Server-based Applications** client.
2. Add the local callback `http://localhost:3000/api/auth/callback` and the deployed callback `https://YOUR-RENDER-SERVICE.onrender.com/api/auth/callback` as authorized redirect URIs.
3. Copy `.env.example` to `.env`, then set `ZOHO_CLIENT_ID` and `ZOHO_CLIENT_SECRET`.
4. Set `ZOHO_ACCOUNTS_URL` and `ZOHO_API_DOMAIN` to the matching Zoho data center. For example, an EU account uses `https://accounts.zoho.eu` and `https://www.zohoapis.eu`.
5. For local work, start the app with `npm start`, then open [http://localhost:3000](http://localhost:3000) and connect Zoho.

The OAuth flow requests read access to items and settings, plus permission to create inventory adjustments. A Zoho user must approve access in Zoho.

## Count inventory

Choose an organization and one warehouse, search or load items, and enter physical quantities for the items you counted. Counts cannot be submitted without a warehouse. Select **Review count** to inspect the summary and reference before posting. The server fetches current item stock from Zoho again and creates an adjustment only for quantities that differ. If Zoho cannot verify a selected item's current stock at the warehouse, the entire adjustment is stopped and an error is shown.

## CSV import and export

- **Export items** downloads the full active inventory catalog, including item ID, SKU, description, rates, reorder level, and the item's Zoho inventory and purchase/COGS account IDs.
- **Export count sheet** downloads all inventory items for the selected warehouse with `item_name`, system quantity, and a blank `counted_qty` column. The item name is the matching key; no SKU or Zoho ID is required.
- **Upload count quantities** imports physical quantities into the count sheet; it never creates or updates item details. The CSV must include `item_name` (or `name`) and one quantity column: `counted_qty`, `counted_quantity`, `quantity`, or `qty`. If a `location_id` column is present, it must identify only one warehouse and match the selected warehouse. Up to 500 counted rows can be imported at a time. Item names are matched case-insensitively after trimming whitespace. If a name is missing, unknown, or matches multiple Zoho items, no rows are imported. Importing only stages counts in the app; select **Review count** to verify them and post the adjustment.

The app creates Zoho Inventory quantity adjustments with the selected warehouse on the adjustment lines and each item's configured purchase/COGS account as the adjustment offset (`adjustment_account_id`). Zoho uses the item's inventory asset account for the balancing entry. No separate Zoho Books journal is created. If any counted item has no purchase/COGS account, the adjustment is stopped before posting.

Counts are held in the current browser session and are not persisted. OAuth tokens are held in server memory and are lost when the server restarts; reconnect after a restart. This is a single-process test app. Do not scale it to multiple instances or use it for unsupervised production stock operations.

## Render test deployment

1. Push this project to a **private** GitHub repository. `.env` is ignored; do not add credentials to GitHub.
2. In Render, create a **Blueprint** from the repository and deploy `render.yaml`.
3. In the Render service environment, set `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, `APP_ACCESS_PASSWORD` (a long, unique password), and `ZOHO_REDIRECT_URI` to the exact URL `https://YOUR-RENDER-SERVICE.onrender.com/api/auth/callback`.
4. Add that exact HTTPS callback URL to the Zoho OAuth client's authorized redirect URIs. Keep the Accounts URL and API domain in the Zoho data center used by your account.
5. Deploy/redeploy. Visit the Render URL, enter the test access password, then connect Zoho and authorize the requested read/adjustment permissions.

The app refuses to start in production if `APP_ACCESS_PASSWORD` is unset. The password gate is for a small private testing audience, not production-grade user identity or role-based authorization. The starter Blueprint uses Render's free tier; sleeping or restarting its process loses in-memory OAuth tokens, requiring Zoho to be reconnected. Persistent encrypted token storage and durable count history are intentionally not implemented in this test deployment.

## Commands

- `npm start` — run the local web app
- `npm test` — run the Node.js unit tests
