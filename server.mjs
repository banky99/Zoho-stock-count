import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stringifyCsv } from "./public/csv.js";

const root = fileURLToPath(new URL(".", import.meta.url));
const publicRoot = resolve(root, "public");
const port = Number(process.env.PORT || 3000);
const clientId = process.env.ZOHO_CLIENT_ID?.trim();
const clientSecret = process.env.ZOHO_CLIENT_SECRET?.trim();
const accessPassword = process.env.APP_ACCESS_PASSWORD || "";
const redirectUri =
  process.env.ZOHO_REDIRECT_URI?.trim() ||
  `http://localhost:${port}/api/auth/callback`;
const accountsUrl = normalizeZohoUrl(
  process.env.ZOHO_ACCOUNTS_URL || "https://accounts.zoho.com",
  /^https:\/\/accounts\.zoho\.(com|eu|in|com\.au|jp|ca|sa|com\.cn)$/,
  "ZOHO_ACCOUNTS_URL",
);
const apiDomain = normalizeZohoUrl(
  process.env.ZOHO_API_DOMAIN || "https://www.zohoapis.com",
  /^https:\/\/www\.zohoapis\.(com|eu|in|com\.au|jp|ca|sa|com\.cn)$/,
  "ZOHO_API_DOMAIN",
);

const scopes = [
  "ZohoInventory.items.READ",
  "ZohoInventory.settings.READ",
  "ZohoInventory.inventoryadjustments.CREATE",
].join(",");

const sessions = new Map();
const oauthStates = new Map();
const accessLoginAttempts = new Map();

function normalizeZohoUrl(value, pattern, name) {
  const normalized = value.replace(/\/+$/, "");
  if (!pattern.test(normalized)) {
    throw new Error(`${name} must be a supported HTTPS Zoho data-center URL.`);
  }
  return normalized;
}

function sessionCookieHeader(sessionId) {
  const secure = new URL(redirectUri).protocol === "https:" ? "; Secure" : "";
  return `stockcount_session=${sessionId}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`;
}

function accessCookieHeader(request) {
  const secure =
    request.headers["x-forwarded-proto"] === "https" ||
    new URL(redirectUri).protocol === "https:"
      ? "; Secure"
      : "";
  return `stockcount_access=${accessCookieValue()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`;
}

function accessCookieValue() {
  return createHmac("sha256", accessPassword)
    .update("stockcount-app-access")
    .digest("hex");
}

function hasAppAccess(request) {
  if (!accessPassword) return true;
  const cookie = request.headers.cookie || "";
  const accessCookie = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("stockcount_access="))
    ?.slice("stockcount_access=".length);
  return safeEqual(accessCookie || "", accessCookieValue());
}

function getSessionId(request) {
  const cookie = request.headers.cookie || "";
  const existing = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("stockcount_session="))
    ?.slice("stockcount_session=".length);

  if (existing && /^[a-f0-9]{64}$/.test(existing)) {
    return existing;
  }

  return randomBytes(32).toString("hex");
}

function sendJson(response, statusCode, data, headers = {}) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(data));
}

function sendRedirect(response, location, sessionId) {
  response.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store",
    "Set-Cookie": sessionCookieHeader(sessionId),
  });
  response.end();
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2_000_000) {
      throw new HttpError(413, "Request body is too large.");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function requireOAuthConfiguration() {
  if (!clientId || !clientSecret) {
    throw new HttpError(
      503,
      "Zoho OAuth is not configured. Add ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET to .env.",
    );
  }
}

function requireSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session?.refreshToken) {
    throw new HttpError(401, "Connect your Zoho Inventory account to continue.");
  }
  return session;
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left || "");
  const rightBuffer = Buffer.from(right || "");
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

async function exchangeAuthorizationCode(code) {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    code,
  });
  const response = await fetch(`${accountsUrl}/oauth/v2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  const data = await response.json();

  if (!response.ok || data.error || !data.refresh_token) {
    throw new HttpError(
      400,
      data.error_description ||
        data.error ||
        "Zoho did not return a refresh token. Reconnect and approve offline access.",
    );
  }

  return data;
}

async function getAccessToken(session) {
  if (session.accessToken && session.expiresAt > Date.now() + 60_000) {
    return session.accessToken;
  }

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: session.refreshToken,
  });
  const response = await fetch(`${accountsUrl}/oauth/v2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  const data = await response.json();

  if (!response.ok || data.error || !data.access_token) {
    session.accessToken = null;
    session.expiresAt = 0;
    throw new HttpError(
      401,
      data.error_description ||
        "Could not refresh your Zoho session. Disconnect and reconnect your account.",
    );
  }

  session.accessToken = data.access_token;
  session.expiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
  return session.accessToken;
}

async function zohoRequest(session, path, options = {}) {
  const accessToken = await getAccessToken(session);
  const response = await fetch(`${apiDomain}/inventory/v1${path}`, {
    ...options,
    headers: {
      Authorization: `Zoho-oauthtoken ${accessToken}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const data = await response.json();

  if (!response.ok || (typeof data.code === "number" && data.code !== 0)) {
    const message =
      data.message || data.error || `Zoho Inventory returned HTTP ${response.status}.`;
    const statusCode = response.status === 401 ? 401 : 502;
    throw new HttpError(statusCode, message);
  }
  return data;
}

function requiredString(value, label, maxLength = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new HttpError(400, `${label} is required and must be ${maxLength} characters or fewer.`);
  }
  return value.trim();
}

function numeric(value, label) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000_000) {
    throw new HttpError(400, `${label} must be a non-negative number.`);
  }
  return parsed;
}

function getItemStock(item, locationId) {
  if (locationId) {
    const location = (item.locations || []).find(
      (entry) => String(entry.location_id) === locationId,
    );
    if (
      !location ||
      location.location_stock_on_hand == null ||
      String(location.location_stock_on_hand).trim() === ""
    ) {
      return null;
    }
    const amount = Number(location.location_stock_on_hand);
    return Number.isFinite(amount) ? amount : null;
  }

  if (item.stock_on_hand == null || String(item.stock_on_hand).trim() === "") return null;
  const amount = Number(item.stock_on_hand);
  return Number.isFinite(amount) ? amount : null;
}

function getItemAdjustmentAccount(item) {
  const accountId = String(item?.purchase_account_id ?? "").trim();
  if (!accountId) {
    throw new HttpError(
      400,
      `Zoho has no purchase/COGS account configured for ${item?.name || "a counted item"}. No adjustment was made.`,
    );
  }
  return {
    adjustment_account_id: accountId,
    ...(item.purchase_account_name
      ? { adjustment_account_name: item.purchase_account_name }
      : {}),
  };
}

async function withConcurrency(values, concurrency, action) {
  const results = new Array(values.length);
  let next = 0;

  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next++;
        results[index] = await action(values[index]);
      }
    }),
  );
  return results;
}

async function fetchAllInventoryItems(session, organizationId) {
  const items = [];
  for (let page = 1; page <= 1000; page++) {
    const query = new URLSearchParams({
      organization_id: organizationId,
      page: String(page),
      per_page: "200",
    });
    const data = await zohoRequest(session, `/items?${query}`);
    items.push(
      ...(data.items || []).filter(
        (item) => item.status !== "inactive" && item.item_type === "inventory",
      ),
    );
    if (!data.page_context?.has_more_page) return items;
  }
  throw new HttpError(502, "Zoho returned more inventory pages than the app can export safely.");
}

function sendCsv(response, filename, csv) {
  response.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(csv);
}

function itemCsv(items) {
  const headers = [
    "item_id",
    "sku",
    "name",
    "description",
    "rate",
    "purchase_rate",
    "purchase_account_id",
    "purchase_account_name",
    "reorder_level",
    "unit",
    "inventory_account_id",
    "status",
  ];
  const rows = items.map((item) =>
    headers.map((header) => item[header] ?? ""),
  );
  return stringifyCsv(headers, rows);
}

async function handleCountSubmission(session, body) {
  const organizationId = requiredString(body.organizationId, "Organization ID", 100);
  const locationId =
    body.locationId === "" || body.locationId == null
      ? ""
      : requiredString(body.locationId, "Location ID", 100);
  if (!locationId) {
    throw new HttpError(400, "Select a warehouse before submitting a stock count.");
  }
  const date = requiredString(body.date, "Count date", 10);
  const parsedDate = Date.parse(`${date}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(parsedDate) ||
    new Date(parsedDate).toISOString().slice(0, 10) !== date
  ) {
    throw new HttpError(400, "Count date must use YYYY-MM-DD format.");
  }
  const referenceNumber =
    body.referenceNumber == null || body.referenceNumber === ""
      ? undefined
      : requiredString(body.referenceNumber, "Reference", 100);

  if (!Array.isArray(body.counted) || body.counted.length === 0 || body.counted.length > 500) {
    throw new HttpError(400, "Enter at least one counted item (up to 500 per adjustment).");
  }

  const submitted = body.counted.map((entry) => ({
    itemId: requiredString(String(entry.itemId || ""), "Item ID", 100),
    counted: numeric(entry.counted, "Counted quantity"),
  }));
  const uniqueItemIds = new Set(submitted.map((entry) => entry.itemId));
  if (uniqueItemIds.size !== submitted.length) {
    throw new HttpError(400, "An item can only be included once in a count.");
  }

  const verified = await withConcurrency(submitted, 4, async (entry) => {
    const query = new URLSearchParams({ organization_id: organizationId });
    const data = await zohoRequest(
      session,
      `/items/${encodeURIComponent(entry.itemId)}?${query}`,
    );
    const item = data.item;
    if (!item || item.item_type !== "inventory" || item.track_inventory === false) {
      throw new HttpError(400, `Item ${entry.itemId} is not a tracked inventory item.`);
    }
    const current = getItemStock(item, locationId);
    if (current === null) {
      throw new HttpError(
        400,
        `Zoho did not provide current stock for ${item.name || entry.itemId} at the selected location. No adjustment was made.`,
      );
    }
    return {
      item_id: entry.itemId,
      name: item.name,
      quantity_adjusted: entry.counted - current,
      accountSource: item,
      ...(locationId ? { location_id: locationId } : {}),
    };
  });

  const lineItems = verified
    .filter((item) => item.quantity_adjusted !== 0)
    .map(({ accountSource, ...lineItem }) => ({
      ...lineItem,
      ...getItemAdjustmentAccount(accountSource),
    }));
  if (lineItems.length === 0) {
    return { unchanged: true, message: "All counted quantities match Zoho. No adjustment was needed." };
  }

  const query = new URLSearchParams({ organization_id: organizationId });
  const adjustment = {
    date,
    reason: "Stock Count",
    adjustment_type: "quantity",
    description: "Quantity adjustment created after a physical stock count.",
    ...(referenceNumber ? { reference_number: referenceNumber } : {}),
    ...(locationId ? { location_id: locationId } : {}),
    line_items: lineItems,
  };
  const result = await zohoRequest(
    session,
    `/inventoryadjustments?${query}`,
    { method: "POST", body: JSON.stringify(adjustment) },
  );

  return {
    unchanged: false,
    adjustmentId: result.inventory_adjustment?.inventory_adjustment_id,
    message: result.message || "Inventory adjustment created.",
    changedItems: lineItems.length,
  };
}

async function serveStatic(pathname, response) {
  const files = {
    "/": "index.html",
    "/index.html": "index.html",
    "/styles.css": "styles.css",
    "/app.js": "app.js",
    "/csv.js": "csv.js",
  };
  const filename = files[pathname];
  if (!filename) {
    sendJson(response, 404, { error: "Not found." });
    return;
  }

  try {
    const content = await readFile(resolve(publicRoot, filename));
    const contentTypes = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
    };
    response.writeHead(200, {
      "Content-Type": contentTypes[extname(filename)],
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'",
      "Referrer-Policy": "no-referrer",
    });
    response.end(content);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 404, { error: "Not found." });
      return;
    }
    throw error;
  }
}

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  const sessionId = getSessionId(request);

  try {
    if (request.method === "GET" && url.pathname === "/api/status") {
      const session = sessions.get(sessionId);
      sendJson(
        response,
        200,
        {
          configured: Boolean(clientId && clientSecret),
          accessRequired: Boolean(accessPassword),
          accessGranted: hasAppAccess(request),
          connected: Boolean(session?.refreshToken),
        },
        { "Set-Cookie": sessionCookieHeader(sessionId) },
      );
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/access/login") {
      if (!safeEqual(request.headers["x-stockcount-request"] || "", "same-origin")) {
        throw new HttpError(403, "Invalid request.");
      }
      if (!accessPassword) {
        throw new HttpError(404, "App access gate is not enabled.");
      }
      const address = request.socket.remoteAddress || "unknown";
      const now = Date.now();
      const attempts = accessLoginAttempts.get(address);
      if (attempts && attempts.resetAt <= now) accessLoginAttempts.delete(address);
      const activeAttempts = accessLoginAttempts.get(address);
      if (activeAttempts?.count >= 10) {
        throw new HttpError(429, "Too many attempts. Wait 15 minutes and try again.");
      }
      const body = await readJsonBody(request);
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        typeof body.password !== "string" ||
        !safeEqual(body.password, accessPassword)
      ) {
        const current = accessLoginAttempts.get(address);
        accessLoginAttempts.set(address, {
          count: (current?.count || 0) + 1,
          resetAt: current?.resetAt > now ? current.resetAt : now + 15 * 60 * 1000,
        });
        throw new HttpError(401, "That access password is incorrect.");
      }
      accessLoginAttempts.delete(address);
      sendJson(
        response,
        200,
        { accessGranted: true },
        { "Set-Cookie": accessCookieHeader(request) },
      );
      return;
    }

    if (url.pathname.startsWith("/api/") && accessPassword && !hasAppAccess(request)) {
      throw new HttpError(401, "Enter the test access password to continue.");
    }

    if (request.method === "GET" && url.pathname === "/api/auth/start") {
      requireOAuthConfiguration();
      const state = randomBytes(32).toString("hex");
      oauthStates.set(state, { sessionId, expiresAt: Date.now() + 10 * 60 * 1000 });
      const authorizeUrl = new URL(`${accountsUrl}/oauth/v2/auth`);
      authorizeUrl.search = new URLSearchParams({
        scope: scopes,
        client_id: clientId,
        response_type: "code",
        redirect_uri: redirectUri,
        access_type: "offline",
        prompt: "consent",
        state,
      }).toString();
      sendRedirect(response, authorizeUrl.toString(), sessionId);
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/auth/callback") {
      const state = url.searchParams.get("state") || "";
      const stateEntry = oauthStates.get(state);
      oauthStates.delete(state);
      if (
        !stateEntry ||
        stateEntry.expiresAt < Date.now() ||
        !safeEqual(stateEntry.sessionId, sessionId)
      ) {
        sendRedirect(response, "/?connection=failed", sessionId);
        return;
      }
      if (url.searchParams.has("error")) {
        sendRedirect(response, "/?connection=denied", sessionId);
        return;
      }

      try {
        requireOAuthConfiguration();
        const code = requiredString(url.searchParams.get("code"), "Authorization code", 4096);
        const tokens = await exchangeAuthorizationCode(code);
        sessions.set(sessionId, {
          refreshToken: tokens.refresh_token,
          accessToken: tokens.access_token,
          expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000,
        });
        sendRedirect(response, "/?connection=success", sessionId);
      } catch (error) {
        console.error("Zoho OAuth callback failed:", error.message);
        sendRedirect(response, "/?connection=failed", sessionId);
      }
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/auth/disconnect") {
      if (!safeEqual(request.headers["x-stockcount-request"] || "", "same-origin")) {
        throw new HttpError(403, "Invalid request.");
      }
      sessions.delete(sessionId);
      sendJson(response, 200, { connected: false });
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      if (!safeEqual(request.headers["x-stockcount-request"] || "", "same-origin")) {
        throw new HttpError(403, "Invalid request.");
      }
      if (request.method === "GET" && url.pathname === "/api/organizations") {
        const session = requireSession(sessionId);
        const data = await zohoRequest(session, "/organizations");
        sendJson(response, 200, { organizations: data.organizations || [] });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/locations") {
        const session = requireSession(sessionId);
        const organizationId = requiredString(
          url.searchParams.get("organization_id") || "",
          "Organization ID",
          100,
        );
        const query = new URLSearchParams({ organization_id: organizationId });
        const data = await zohoRequest(session, `/locations?${query}`);
        sendJson(response, 200, { locations: data.locations || [] });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/items") {
        const session = requireSession(sessionId);
        const organizationId = requiredString(
          url.searchParams.get("organization_id") || "",
          "Organization ID",
          100,
        );
        const page = Math.max(1, Math.min(1000, Number(url.searchParams.get("page")) || 1));
        const query = new URLSearchParams({
          organization_id: organizationId,
          page: String(page),
          per_page: "200",
        });
        const data = await zohoRequest(session, `/items?${query}`);
        const items = (data.items || []).filter(
          (item) => item.status !== "inactive" && item.item_type === "inventory",
        );
        sendJson(response, 200, {
          items,
          pageContext: data.page_context || {},
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/items/export") {
        const session = requireSession(sessionId);
        const organizationId = requiredString(
          url.searchParams.get("organization_id") || "",
          "Organization ID",
          100,
        );
        const items = await fetchAllInventoryItems(session, organizationId);
        sendCsv(response, `zoho-items-${new Date().toISOString().slice(0, 10)}.csv`, itemCsv(items));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/counts") {
        const session = requireSession(sessionId);
        const body = await readJsonBody(request);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new HttpError(400, "Request body must be a JSON object.");
        }
        const result = await handleCountSubmission(session, body);
        sendJson(response, 200, result);
        return;
      }
      sendJson(response, 404, { error: "Not found." });
      return;
    }

    if (request.method === "GET") {
      await serveStatic(url.pathname, response);
      return;
    }
    sendJson(response, 405, { error: "Method not allowed." });
  } catch (error) {
    const statusCode = error instanceof HttpError ? error.statusCode : 500;
    if (!(error instanceof HttpError)) {
      console.error("Request failed:", error);
    }
    sendJson(response, statusCode, {
      error:
        error instanceof HttpError
          ? error.message
          : "Something went wrong while contacting Zoho Inventory.",
    });
  }
}

const server = createServer((request, response) => {
  void handleRequest(request, response);
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.NODE_ENV === "production" && !accessPassword) {
    throw new Error("APP_ACCESS_PASSWORD must be set before starting in production.");
  }
  server.listen(port, () => {
    console.log(`Stock Count for Zoho Inventory is running at http://localhost:${port}`);
    if (!clientId || !clientSecret) {
      console.log("Add Zoho OAuth credentials to .env to connect your Inventory account.");
    }
  });
}

export {
  getItemStock,
  handleCountSubmission,
  getItemAdjustmentAccount,
  numeric,
  requiredString,
  withConcurrency,
};
