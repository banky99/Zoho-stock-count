import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scrypt as callbackScrypt,
  timingSafeEqual,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { stringifyCsv } from "./public/csv.js";
import { Persistence } from "./persistence.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const publicRoot = resolve(root, "public");
const port = Number(process.env.PORT || 3000);
const clientId = process.env.ZOHO_CLIENT_ID?.trim();
const clientSecret = process.env.ZOHO_CLIENT_SECRET?.trim();
const bootstrapAdminEmail = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
const bootstrapAdminPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD;
const bootstrapAdminName = process.env.BOOTSTRAP_ADMIN_NAME?.trim() || "System administrator";
const persistence = new Persistence();
const scrypt = promisify(callbackScrypt);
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
  "ZohoBooks.settings.READ",
  "ZohoBooks.accountants.READ",
].join(",");
const sectionNames = {
  stockCount: "Stock count",
  inventoryIssue: "Inventory issue",
  issueHistory: "Issue history",
  approvals: "Approvals",
  reports: "Reports",
};
const configurableRoles = ["requester", "approver", "storekeeper"];

const zohoSessions = new Map();
const oauthStates = new Map();
let countJobWorkerRunning = false;
let countJobWorkerRequested = false;

function createLoginAttemptLimiter(maxAttempts = 10, windowMs = 15 * 60 * 1000) {
  const attempts = new Map();

  function getCount(key, now) {
    const entry = attempts.get(key);
    if (!entry) return 0;
    if (entry.resetAt <= now) {
      attempts.delete(key);
      return 0;
    }
    return entry.count;
  }

  function increment(key, now) {
    const entry = attempts.get(key);
    if (!entry || entry.resetAt <= now) {
      attempts.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }
    entry.count += 1;
  }

  return {
    isBlocked(address, email = "", now = Date.now()) {
      const addressCount = getCount(`ip:${address}`, now);
      const emailCount = email ? getCount(`account:${email}`, now) : 0;
      return addressCount >= maxAttempts || emailCount >= maxAttempts;
    },
    recordFailure(address, email = "", now = Date.now()) {
      increment(`ip:${address}`, now);
      if (email) increment(`account:${email}`, now);
    },
    reset(address, email = "") {
      attempts.delete(`ip:${address}`);
      if (email) attempts.delete(`account:${email}`);
    },
  };
}

const loginAttempts = createLoginAttemptLimiter();

function createZohoRequestRateLimiter(requestsPerMinute = 50, windowMs = 60_000) {
  const timestamps = [];
  const maxRequests = Number.isFinite(requestsPerMinute) && requestsPerMinute > 0
    ? requestsPerMinute
    : 50;

  return {
    async acquire() {
      while (true) {
        const now = Date.now();
        const recent = timestamps.filter((time) => now - time < windowMs);
        if (recent.length < maxRequests) {
          recent.push(now);
          timestamps.length = 0;
          timestamps.push(...recent);
          return;
        }
        const oldest = recent[0];
        const waitMs = Math.max(100, oldest + windowMs - now + 50);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    },
  };
}

function getRetryAfterDelayMs(value, now = Date.now()) {
  if (value === null) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const retryAt = Date.parse(value);
  return Number.isNaN(retryAt) ? null : Math.max(0, retryAt - now);
}

const zohoRequestRateLimiter = createZohoRequestRateLimiter(
  Number.parseInt(process.env.ZOHO_REQUESTS_PER_MINUTE || "20", 10),
);

async function waitForZohoRateLimit() {
  await zohoRequestRateLimiter.acquire();
}

async function fetchWithZohoRateLimit(url, options = {}, retryGatewayErrors = true) {
  let lastResponse;
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await waitForZohoRateLimit();
    const response = await fetch(url, {
      ...options,
      signal: options.signal || AbortSignal.timeout(30_000),
    });
    lastResponse = response;
    if (response.status === 429) {
      const retryAfterDelayMs = getRetryAfterDelayMs(response.headers.get("retry-after"));
      if (retryAfterDelayMs !== null && retryAfterDelayMs <= 5_000 && attempt < maxAttempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, retryAfterDelayMs));
        continue;
      }
      return response;
    }
    if (!retryGatewayErrors || ![502, 503, 504].includes(response.status)) return response;
    if (attempt === maxAttempts - 1) return response;
    const delayMs = 1000 * (2 ** attempt) + Math.floor(Math.random() * 500);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return lastResponse;
}

function normalizeZohoUrl(value, pattern, name) {
  const normalized = value.replace(/\/+$/, "");
  if (!pattern.test(normalized)) {
    throw new Error(`${name} must be a supported HTTPS Zoho data-center URL.`);
  }
  return normalized;
}

function authCookieHeader(token, request, maxAge = 7 * 24 * 60 * 60) {
  const secure =
    request.headers["x-forwarded-proto"] === "https" ||
    new URL(redirectUri).protocol === "https:"
      ? "; Secure"
      : "";
  return `stockroom_auth=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function getAuthToken(request) {
  const cookie = request.headers.cookie || "";
  const token = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("stockroom_auth="))
    ?.slice("stockroom_auth=".length);
  return token && /^[a-f0-9]{64}$/.test(token) ? token : "";
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
    role: user.role,
    active: user.active,
  };
}

function requireRole(user, roles) {
  if (!roles.includes(user.role)) {
    throw new HttpError(403, "Your account does not have permission to perform this action.");
  }
}

async function requireSectionAccess(user, section) {
  if (user.role !== "admin" && !(await persistence.getRoleSectionAccess(user.role))[section]) {
    throw new HttpError(403, `Your role does not have access to the ${sectionNames[section]} section.`);
  }
}

async function requireAnySectionAccess(user, sections) {
  if (user.role === "admin") return;
  const access = await persistence.getRoleSectionAccess(user.role);
  if (!sections.some((section) => access[section])) {
    throw new HttpError(
      403,
      `Your role does not have access to ${sections.map((section) => sectionNames[section]).join(" or ")}.`,
    );
  }
}

function normalizeSectionAccess(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "Section access settings must be an object.");
  }
  const sections = Object.keys(sectionNames);
  const roleKeys = Object.keys(value).sort();
  if (roleKeys.join(",") !== [...configurableRoles].sort().join(",")) {
    throw new HttpError(400, "Section settings must include requester, approver, and storekeeper roles.");
  }
  return Object.fromEntries(configurableRoles.map((role) => {
    const roleSettings = value[role];
    if (!roleSettings || typeof roleSettings !== "object" || Array.isArray(roleSettings)) {
      throw new HttpError(400, `Section settings for ${role} must be an object.`);
    }
    if (
      Object.keys(roleSettings).sort().join(",") !== [...sections].sort().join(",") ||
      sections.some((section) => typeof roleSettings[section] !== "boolean")
    ) {
      throw new HttpError(400, `Section settings for ${role} must include a boolean for every section.`);
    }
    return [role, Object.fromEntries(sections.map((section) => [section, roleSettings[section]]))];
  }));
}

function tokenEncryptionKey() {
  const value = process.env.TOKEN_ENCRYPTION_KEY || "";
  const key = /^[a-f0-9]{64}$/i.test(value)
    ? Buffer.from(value, "hex")
    : Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must be 32 random bytes encoded as 64 hex characters or base64.");
  }
  return key;
}

function encryptSecret(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${encrypted.toString("base64")}`;
}

function decryptSecret(value) {
  if (!value) return "";
  const [version, ivText, tagText, encryptedText] = value.split(":");
  if (version !== "v1" || !ivText || !tagText || !encryptedText) {
    throw new Error("The stored Zoho token has an unsupported encryption format.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    tokenEncryptionKey(),
    Buffer.from(ivText, "base64"),
  );
  decipher.setAuthTag(Buffer.from(tagText, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedText, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

async function verifyPassword(password, storedHash) {
  const [algorithm, saltHex, hashHex] = String(storedHash || "").split("$");
  if (algorithm !== "scrypt" || !/^[a-f0-9]{32}$/i.test(saltHex || "") ||
      !/^[a-f0-9]{128}$/i.test(hashHex || "")) {
    return false;
  }
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

function validatePassword(password) {
  if (typeof password !== "string" || password.length < 14 || password.length > 128) {
    throw new HttpError(400, "Password must be between 14 and 128 characters.");
  }
  return password;
}

function validateRole(role) {
  if (!["admin", "requester", "approver", "storekeeper"].includes(role)) {
    throw new HttpError(400, "Role must be admin, requester, approver, or storekeeper.");
  }
  return role;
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

function sendRedirect(response, location) {
  response.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store",
  });
  response.end();
}

async function readJsonBody(request, maxSize = 12_000_000) {
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxSize) {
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
  constructor(statusCode, message, { uncertain = false } = {}) {
    super(message);
    this.statusCode = statusCode;
    this.uncertain = uncertain;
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

function requireSession(user) {
  if (!user?.zoho_refresh_token) {
    throw new HttpError(401, "Connect your Zoho Inventory account to continue.");
  }
  let session = zohoSessions.get(user.id);
  if (!session) {
    session = {
      userId: user.id,
      refreshToken: decryptSecret(user.zoho_refresh_token),
      accessToken: null,
      expiresAt: 0,
    };
    zohoSessions.set(user.id, session);
  }
  return session;
}

async function findAuthenticatedUser(request) {
  const token = getAuthToken(request);
  return token ? persistence.getSession(hashToken(token)) : null;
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
  const response = await fetchWithZohoRateLimit(`${accountsUrl}/oauth/v2/token`, {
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
  const response = await fetchWithZohoRateLimit(`${accountsUrl}/oauth/v2/token`, {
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

async function zohoRequestFrom(session, baseUrl, path, options = {}) {
  const accessToken = await getAccessToken(session);
  const service = baseUrl.includes("/books/") ? "Books" : "Inventory";
  const method = String(options.method || "GET").toUpperCase();
  const mutating = ["POST", "PUT", "PATCH", "DELETE"].includes(method);
  let response;
  try {
    response = await fetchWithZohoRateLimit(`${baseUrl}${path}`, {
      ...options,
      headers: {
        Authorization: `Zoho-oauthtoken ${accessToken}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
    }, !mutating);
  } catch (error) {
    if (error?.name === "TimeoutError") {
      throw new HttpError(
        504,
        `Zoho ${service} request timed out. Please try again.`,
        { uncertain: mutating },
      );
    }
    if (mutating) error.uncertain = true;
    throw error;
  }
  const responseText = await response.text();
  let data;
  if (responseText) {
    try {
      data = JSON.parse(responseText);
    } catch {
      const htmlSnippet = responseText.replace(/\s+/g, " ").trim();
      const shortText = htmlSnippet.length > 220 ? `${htmlSnippet.slice(0, 220)}…` : htmlSnippet;
      if (response.status >= 500) {
        throw new HttpError(
          502,
          `Zoho ${service} temporarily failed for ${path.split("?")[0]} (HTTP ${response.status}). ${shortText}`,
          { uncertain: mutating },
        );
      }
      throw new HttpError(
        response.status === 401 ? 401 : 502,
        `Zoho ${service} returned an unreadable response for ${path.split("?")[0]} (HTTP ${response.status}): ${shortText}`,
        { uncertain: mutating && response.ok },
      );
    }
  }

  if (response.status === 429) {
    const retryAfterDelayMs = getRetryAfterDelayMs(response.headers.get("retry-after"));
    const retryMessage = retryAfterDelayMs === null
      ? "Try again shortly."
      : `Try again in about ${Math.ceil(retryAfterDelayMs / 1000)} seconds.`;
    throw new HttpError(
      429,
      data?.message || `Zoho ${service} is rate-limiting requests. ${retryMessage}`,
    );
  }

  if (!response.ok || (typeof data?.code === "number" && data.code !== 0)) {
    const zohoCode = Number.isFinite(Number(data?.code)) ? `, Zoho code ${data.code}` : "";
    const message = data?.message || data?.error || "Zoho rejected the request.";
    throw new HttpError(
      response.status === 401 ? 401 : 502,
      `Zoho ${service} request to ${path.split("?")[0]} failed (HTTP ${response.status}${zohoCode}): ${message}`,
      { uncertain: mutating && response.status >= 500 },
    );
  }
  return data;
}

async function zohoRequest(session, path, options = {}) {
  return zohoRequestFrom(session, `${apiDomain}/inventory/v1`, path, options);
}

async function zohoBooksRequest(session, path, options = {}) {
  return zohoRequestFrom(session, `${apiDomain}/books/v3`, path, options);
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

export function filterExpenseAccounts(accounts) {
  const eligibleTypes = new Set(["cost_of_goods_sold", "expense", "other_expense"]);
  return (Array.isArray(accounts) ? accounts : [])
    .filter((account) =>
      account?.account_id &&
      account?.account_name &&
      String(account.is_active).toLowerCase() !== "false" &&
      String(account.status || "").toLowerCase() !== "inactive" &&
      eligibleTypes.has(String(account.account_type || "").toLowerCase()),
    )
    .map((account) => ({
      account_id: String(account.account_id),
      account_name: String(account.account_name),
      account_type: String(account.account_type).toLowerCase(),
    }))
    .sort((left, right) => left.account_name.localeCompare(right.account_name));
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

function optionalString(value, label, maxLength = 200) {
  if (value == null || value === "") return "";
  if (typeof value !== "string" || value.length > maxLength) {
    throw new HttpError(400, `${label} must be ${maxLength} characters or fewer.`);
  }
  return value.trim();
}

function issueDate(value) {
  const date = requiredString(value, "Issue date", 10);
  const parsedDate = Date.parse(`${date}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(parsedDate) ||
    new Date(parsedDate).toISOString().slice(0, 10) !== date
  ) {
    throw new HttpError(400, "Issue date must use YYYY-MM-DD format.");
  }
  return date;
}

function normalizeIssueSubmission(body) {
  const organizationId = requiredString(body.organizationId, "Organization ID", 100);
  const locationId = requiredString(body.locationId, "Location ID", 100);
  const date = issueDate(body.date);
  const reason = requiredString(body.reason, "Issue reason", 100);
  const metadata = {
    department: optionalString(body.department, "Department", 100),
    costCenter: optionalString(body.costCenter, "Cost center", 100),
    project: optionalString(body.project, "Project", 100),
    workOrder: optionalString(body.workOrder, "Work order", 100),
    referenceNumber: optionalString(body.referenceNumber, "Reference", 100),
    documentReference: optionalString(body.documentReference, "Document reference", 300),
    requestedBy: optionalString(body.requestedBy, "Requested by", 100),
    approvedBy: optionalString(body.approvedBy, "Approved by", 100),
    issuedBy: optionalString(body.issuedBy, "Issued by", 100),
    receivedBy: optionalString(body.receivedBy, "Received by", 100),
    notes: optionalString(body.notes, "Notes", 500),
  };

  if (!Array.isArray(body.lines) || body.lines.length === 0 || body.lines.length > 200) {
    throw new HttpError(400, "Add at least one issue line (up to 200 per issue).");
  }

  const lines = body.lines.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(400, "Each issue line must be a JSON object.");
    }
    const itemId = requiredString(String(entry.itemId || ""), "Item ID", 100);
    const quantity = numeric(entry.quantity, "Issue quantity");
    if (quantity <= 0) {
      throw new HttpError(400, "Issue quantity must be greater than zero.");
    }

    const serialNumbers = entry.serialNumbers == null ? [] : entry.serialNumbers;
    if (!Array.isArray(serialNumbers) || serialNumbers.length > 500) {
      throw new HttpError(400, "Serial numbers must be provided as a list.");
    }
    const normalizedSerialNumbers = serialNumbers.map((serialNumber) =>
      requiredString(serialNumber, "Serial number", 200),
    );
    if (
      normalizedSerialNumbers.length &&
      (!Number.isInteger(quantity) || normalizedSerialNumbers.length !== quantity)
    ) {
      throw new HttpError(400, "Select exactly one serial number for each whole unit issued.");
    }

    const batches = entry.batches == null ? [] : entry.batches;
    if (!Array.isArray(batches) || batches.length > 100) {
      throw new HttpError(400, "Batch allocations must be provided as a list.");
    }
    const normalizedBatches = batches.map((batch) => {
      if (!batch || typeof batch !== "object" || Array.isArray(batch)) {
        throw new HttpError(400, "Each batch allocation must be a JSON object.");
      }
      return {
        batchId: requiredString(String(batch.batchId || ""), "Batch ID", 100),
        quantity: numeric(batch.quantity, "Batch issue quantity"),
      };
    });
    if (
      normalizedBatches.some((batch) => batch.quantity <= 0) ||
      (normalizedBatches.length &&
        Math.abs(normalizedBatches.reduce((sum, batch) => sum + batch.quantity, 0) - quantity) > 1e-9)
    ) {
      throw new HttpError(400, "Batch allocations must be positive and add up to the issue quantity.");
    }

    return {
      itemId,
      quantity,
      adjustmentAccountId: optionalString(entry.adjustmentAccountId, "Expense account ID", 100),
      adjustmentAccountName: optionalString(entry.adjustmentAccountName, "Expense account name", 200),
      serialNumbers: normalizedSerialNumbers,
      batches: normalizedBatches,
      storageId: optionalString(entry.storageId, "Bin ID", 100),
    };
  });
  const serials = lines.flatMap((line) => line.serialNumbers.map((serial) => `${line.itemId}:${serial}`));
  if (new Set(serials).size !== serials.length) {
    throw new HttpError(400, "A serial number can only be issued once per item.");
  }

  return { organizationId, locationId, date, reason, metadata, lines };
}

async function prepareIssueSubmission(session, body, request = zohoRequest) {
  const issue = normalizeIssueSubmission(body);
  const quantitiesByItem = new Map();
  for (const line of issue.lines) {
    quantitiesByItem.set(line.itemId, (quantitiesByItem.get(line.itemId) || 0) + line.quantity);
  }

  const query = new URLSearchParams({ organization_id: issue.organizationId });
  const verifiedItems = new Map();
  await withConcurrency([...quantitiesByItem.keys()], 2, async (itemId) => {
    const data = await request(
      session,
      `/items/${encodeURIComponent(itemId)}?${query}`,
    );
    const item = data.item;
    if (!item || item.item_type !== "inventory" || item.track_inventory === false) {
      throw new HttpError(400, `Item ${itemId} is not a tracked inventory item.`);
    }
    const stock = getItemStock(item, issue.locationId);
    if (stock === null) {
      throw new HttpError(
        400,
        `Zoho did not provide current stock for ${item.name || itemId} at the selected location. No issue was created.`,
      );
    }
    if (quantitiesByItem.get(itemId) > stock) {
      throw new HttpError(
        400,
        `Issue quantity for ${item.name || itemId} exceeds the ${stock} units currently available at the selected location. No issue was created.`,
      );
    }
    verifiedItems.set(itemId, item);
  });

  const batchLookups = new Map();
  const serialLookups = new Map();
  const batchQuantities = new Map();
  for (const line of issue.lines) {
    for (const batch of line.batches) {
      const key = `${line.itemId}:${batch.batchId}`;
      batchQuantities.set(key, (batchQuantities.get(key) || 0) + batch.quantity);
    }
  }
  for (const [key, quantity] of batchQuantities) {
    const [itemId, batchId] = key.split(":");
    const batchQuery = new URLSearchParams({
      organization_id: issue.organizationId,
      item_id: itemId,
      location_id: issue.locationId,
      include_empty_batches: "false",
      per_page: "200",
    });
    if (!batchLookups.has(itemId)) {
      batchLookups.set(itemId, request(session, `/items/batches?${batchQuery}`));
    }
    const { batches = [] } = await batchLookups.get(itemId);
    const batch = batches.find((candidate) =>
      String(candidate.batch_id) === batchId && candidate.status !== "inactive",
    );
    if (!batch || Number(batch.balance_quantity) < quantity) {
      throw new HttpError(
        400,
        `Selected batch ${batchId} is unavailable or has insufficient stock at this warehouse. No issue was created.`,
      );
    }
  }
  const lineItems = await Promise.all(issue.lines.map(async (line) => {
    const item = verifiedItems.get(line.itemId);
    const adjustmentAccountId =
      line.adjustmentAccountId || String(item.purchase_account_id || "").trim();
    if (!adjustmentAccountId) {
      throw new HttpError(
        400,
        `Choose an expense account for ${item.name || line.itemId}. No issue was created.`,
      );
    }

    const lineItem = {
      item_id: line.itemId,
      name: item.name,
      quantity_adjusted: -line.quantity,
      adjustment_account_id: adjustmentAccountId,
      location_id: issue.locationId,
    };
    const adjustmentAccountName =
      line.adjustmentAccountName || item.purchase_account_name;
    if (adjustmentAccountName) {
      lineItem.adjustment_account_name = adjustmentAccountName;
    }

    if (line.batches.length) {
      lineItem.batches = line.batches.map(({ batchId, quantity }) => ({
        batch_id: batchId,
        out_quantity: quantity,
      }));
    }

    if (line.serialNumbers.length) {
      const batchId = line.batches.length === 1 ? line.batches[0].batchId : "";
      const serialLookupKey = `${line.itemId}:${batchId}`;
      if (!serialLookups.has(serialLookupKey)) {
        const serialQuery = new URLSearchParams({
          organization_id: issue.organizationId,
          item_id: line.itemId,
          location_id: issue.locationId,
          show_transacted_out: "false",
          per_page: "200",
        });
        if (batchId) serialQuery.set("batch_id", batchId);
        serialLookups.set(serialLookupKey, request(session, `/items/serialnumbers?${serialQuery}`));
      }
      const { serial_numbers: availableSerials = [] } = await serialLookups.get(serialLookupKey);
      const available = new Set(
        availableSerials
          .filter((serial) => serial.status === "active" && !serial.is_transacted_out)
          .map((serial) => String(serial.serialnumber)),
      );
      if (line.serialNumbers.some((serial) => !available.has(serial))) {
        throw new HttpError(
          400,
          `One or more selected serial numbers for ${item.name || line.itemId} are unavailable at this warehouse. No issue was created.`,
        );
      }
      lineItem.serial_numbers = line.serialNumbers;
    }

    if (line.storageId) {
      lineItem.storages = [{ storage_id: line.storageId, out_quantity: line.quantity }];
    }
    return lineItem;
  }));

  const { metadata } = issue;
  const description = [
    "Inventory issue",
    `Department: ${metadata.department || "—"}`,
    `Cost center: ${metadata.costCenter || "—"}`,
    `Project: ${metadata.project || "—"}`,
    `Work order: ${metadata.workOrder || "—"}`,
    `Document reference: ${metadata.documentReference || "—"}`,
    `Requested by: ${metadata.requestedBy}`,
    `Approved by (recorded): ${metadata.approvedBy}`,
    `Issued by: ${metadata.issuedBy || "—"}`,
    `Received by: ${metadata.receivedBy || "—"}`,
    `Notes: ${metadata.notes || "—"}`,
  ].join("\n");
  const adjustment = {
    date: issue.date,
    reason: issue.reason,
    adjustment_type: "quantity",
    description,
    ...(metadata.referenceNumber ? { reference_number: metadata.referenceNumber } : {}),
    location_id: issue.locationId,
    line_items: lineItems,
  };
  return { issue, verifiedItems, adjustment, query };
}

async function handleIssueSubmission(session, body, request = zohoRequest) {
  const prepared = await prepareIssueSubmission(session, body, request);
  const result = await request(
    session,
    `/inventoryadjustments?${prepared.query}`,
    { method: "POST", body: JSON.stringify(prepared.adjustment) },
  );
  return {
    adjustmentId: result.inventory_adjustment?.inventory_adjustment_id,
    message: result.message || "Inventory issue created in Zoho Inventory.",
    issuedItems: prepared.adjustment.line_items.length,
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

async function fetchCountItemSummaries(session, organizationId, itemIds, request) {
  const remainingIds = new Set(itemIds);
  const items = new Map();
  for (let page = 1; page <= 1000; page++) {
    const query = new URLSearchParams({
      organization_id: organizationId,
      page: String(page),
      per_page: "200",
    });
    const data = await request(session, `/items?${query}`);
    if (!Array.isArray(data.items)) {
      throw new HttpError(502, "Zoho returned an invalid item list during count verification.");
    }
    for (const item of data.items) {
      const itemId = String(item.item_id || "");
      if (remainingIds.has(itemId)) {
        items.set(itemId, item);
        remainingIds.delete(itemId);
      }
    }
    if (remainingIds.size === 0 || !data.page_context?.has_more_page) return items;
  }
  throw new HttpError(502, "Zoho returned more inventory pages than the app can verify safely.");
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

function normalizeCountAdjustmentOptions(fieldsData, tagsData, tagOptionsData) {
  const configuredFields = fieldsData.fields ?? fieldsData.customfields ?? [];
  const configuredTags = tagsData.reporting_tags ?? tagsData.reportingtags ?? [];
  if (!Array.isArray(configuredFields)) {
    throw new HttpError(502, "Zoho did not return adjustment custom-field configuration.");
  }
  if (!Array.isArray(configuredTags)) {
    throw new HttpError(502, "Zoho did not return reporting-tag configuration.");
  }
  const fields = configuredFields
    .filter((field) => field.customfield_id && field.is_active !== false)
    .map((field) => {
      const optionList = [
        field.options,
        field.dropdown_options,
        field.picklist_options,
        field.allowed_values,
      ].find(Array.isArray) || [];
      const options = optionList.map((option) => (
        typeof option === "string"
          ? { value: option, label: option }
          : {
            value: String(option.value ?? option.option_value ?? option.option_name ?? option.name ?? ""),
            label: String(option.option_name ?? option.name ?? option.value ?? option.option_value ?? ""),
          }
      )).filter((option) => option.value && option.label);
      return {
        id: String(field.customfield_id),
        label: String(field.field_name_formatted || field.label || field.field_name || field.customfield_id),
        required: field.is_mandatory === true,
        options,
      };
    });
  const tags = configuredTags
    .filter((tag) => tag.is_active !== false && tag.is_draft !== true && tag.status !== "inactive")
    .map((tag) => ({
      id: String(tag.tag_id),
      label: String(tag.tag_name || tag.tag_id),
      required: tag.is_mandatory === true,
      options: (tagOptionsData.get(String(tag.tag_id))?.results || [])
        .filter((option) => option.option_id !== "untagged")
        .map((option) => ({
          value: String(option.option_id),
          label: String(option.option_name || ""),
        }))
        .filter((option) => option.value && option.label),
    }));
  return { fields, reportingTags: tags };
}

async function getCountAdjustmentOptions(session, organizationId, request = zohoRequest) {
  const query = new URLSearchParams({ organization_id: organizationId });
  const [fieldsData, tagsData] = await Promise.all([
    request(
      session,
      `/settings/fields?${new URLSearchParams({
        organization_id: organizationId,
        entity: "inventory_adjustment",
      })}`,
    ),
    request(session, `/reportingtags?${query}`),
  ]);
  const configuredTags = tagsData.reporting_tags ?? tagsData.reportingtags ?? [];
  if (!Array.isArray(configuredTags)) {
    throw new HttpError(502, "Zoho returned an invalid reporting-tag list.");
  }
  const eligibleTags = configuredTags.filter(
    (tag) => tag.is_active !== false && tag.is_draft !== true && tag.status !== "inactive",
  );
  const tagOptions = await Promise.all(eligibleTags.map(async (tag) => {
    const tagId = String(tag.tag_id || "");
    if (!tagId) throw new HttpError(502, "Zoho returned a reporting tag without an ID.");
    const options = await request(
      session,
      `/reportingtags/${encodeURIComponent(tagId)}/options/all?${query}`,
    );
    if (!Array.isArray(options.results)) {
      throw new HttpError(502, `Zoho did not return options for reporting tag "${tag.tag_name || tagId}".`);
    }
    return [tagId, options];
  }));
  return normalizeCountAdjustmentOptions(fieldsData, tagsData, new Map(tagOptions));
}

function normalizeCountSubmission(body) {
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
  const description =
    body.description == null || body.description === ""
      ? "Quantity adjustment created after a physical stock count."
      : requiredString(body.description, "Description", 1000);

  if (!Array.isArray(body.counted) || body.counted.length === 0 || body.counted.length > 1000) {
    throw new HttpError(400, "Enter at least one counted item (up to 1,000 per adjustment).");
  }

  const submitted = body.counted.map((entry) => ({
    itemId: requiredString(String(entry.itemId || ""), "Item ID", 100),
    counted: numeric(entry.counted, "Counted quantity"),
  }));
  const uniqueItemIds = new Set(submitted.map((entry) => entry.itemId));
  if (uniqueItemIds.size !== submitted.length) {
    throw new HttpError(400, "An item can only be included once in a count.");
  }
  return { organizationId, locationId, date, referenceNumber, description, submitted };
}

async function handleCountSubmission(
  session,
  body,
  request = zohoRequest,
  {
    onProgress = async () => {},
    onPosting = async () => {},
    onPosted = async () => {},
  } = {},
) {
  const { organizationId, locationId, date, referenceNumber, description, submitted } =
    normalizeCountSubmission(body);
  const itemSummaries = submitted.length > 1
    ? await fetchCountItemSummaries(
      session,
      organizationId,
      submitted.map((entry) => entry.itemId),
      request,
    )
    : new Map();
  const verified = await withConcurrency(submitted, 4, async (entry) => {
    let item = itemSummaries.get(entry.itemId);
    if (!item || getItemStock(item, locationId) === null) {
      const query = new URLSearchParams({ organization_id: organizationId });
      const data = await request(
        session,
        `/items/${encodeURIComponent(entry.itemId)}?${query}`,
      );
      item = data.item;
    }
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
    await onProgress();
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

  const adjustmentOptions = await getCountAdjustmentOptions(session, organizationId, request);
  const submittedTags = body.reportingTags == null ? [] : body.reportingTags;
  if (!Array.isArray(submittedTags)) {
    throw new HttpError(400, "Reporting tags must be provided as a list.");
  }
  const selectedTags = submittedTags.map((tag) => {
    if (!tag || typeof tag !== "object" || Array.isArray(tag)) {
      throw new HttpError(400, "Each reporting tag must be an object.");
    }
    return {
      tagId: requiredString(String(tag.tagId || ""), "Reporting tag", 100),
      optionId: requiredString(String(tag.optionId || ""), "Reporting tag option", 100),
    };
  });
  if (new Set(selectedTags.map((tag) => tag.tagId)).size !== selectedTags.length) {
    throw new HttpError(400, "A reporting tag can only be selected once.");
  }
  const reportingTags = selectedTags.map((selected) => {
    const configuredTag = adjustmentOptions.reportingTags.find((tag) => tag.id === selected.tagId);
    if (!configuredTag || !configuredTag.options.some((option) => option.value === selected.optionId)) {
      throw new HttpError(400, "Select a valid reporting tag option configured for inventory adjustments.");
    }
    return { tag_id: selected.tagId, tag_option_id: selected.optionId };
  });
  const missingTag = adjustmentOptions.reportingTags.find(
    (tag) => tag.required && !selectedTags.some((selected) => selected.tagId === tag.id),
  );
  if (missingTag) {
    throw new HttpError(400, `Select an option for the required reporting tag "${missingTag.label}".`);
  }

  const submittedFields = body.customFields == null ? [] : body.customFields;
  if (!Array.isArray(submittedFields)) {
    throw new HttpError(400, "Custom fields must be provided as a list.");
  }
  const selectedFields = submittedFields.map((field) => {
    if (!field || typeof field !== "object" || Array.isArray(field)) {
      throw new HttpError(400, "Each custom field must be an object.");
    }
    return {
      fieldId: requiredString(String(field.fieldId || ""), "Custom field", 100),
      value: requiredString(String(field.value ?? ""), "Custom field value", 1000),
    };
  });
  if (new Set(selectedFields.map((field) => field.fieldId)).size !== selectedFields.length) {
    throw new HttpError(400, "A custom field can only be submitted once.");
  }
  const customFields = selectedFields.map((selected) => {
    const configuredField = adjustmentOptions.fields.find((field) => field.id === selected.fieldId);
    if (!configuredField) {
      throw new HttpError(400, "Select a custom field configured for inventory adjustments.");
    }
    if (
      configuredField.options.length &&
      !configuredField.options.some((option) => option.value === selected.value)
    ) {
      throw new HttpError(400, `Select a valid option for the "${configuredField.label}" custom field.`);
    }
    return {
      customfield_id: configuredField.id,
      label: configuredField.label,
      value: selected.value,
    };
  });
  const missingField = adjustmentOptions.fields.find(
    (field) => field.required && !selectedFields.some((selected) => selected.fieldId === field.id),
  );
  if (missingField) {
    throw new HttpError(400, `Enter a value for the required custom field "${missingField.label}".`);
  }

  const query = new URLSearchParams({ organization_id: organizationId });
  const adjustment = {
    date,
    reason: "Stock Count",
    adjustment_type: "quantity",
    description,
    ...(customFields.length ? { custom_fields: customFields } : {}),
    ...(referenceNumber ? { reference_number: referenceNumber } : {}),
    ...(locationId ? { location_id: locationId } : {}),
    line_items: lineItems.map((lineItem) => ({
      ...lineItem,
      ...(reportingTags.length ? { tags: reportingTags } : {}),
    })),
  };
  await onPosting();
  const result = await request(
    session,
    `/inventoryadjustments?${query}`,
    { method: "POST", body: JSON.stringify(adjustment) },
  );
  await onPosted();

  return {
    unchanged: false,
    adjustmentId: result.inventory_adjustment?.inventory_adjustment_id,
    message: result.message || "Inventory adjustment created.",
    changedItems: lineItems.length,
  };
}

function startCountJobWorker() {
  if (countJobWorkerRunning) {
    countJobWorkerRequested = true;
    return;
  }
  countJobWorkerRunning = true;
  void (async () => {
    try {
      while (true) {
        countJobWorkerRequested = false;
        const job = await persistence.claimNextCountJob();
        if (!job) {
          if (countJobWorkerRequested) continue;
          break;
        }
        await processCountJob(job);
      }
    } catch (error) {
      console.error("Stock count worker failed:", error);
    } finally {
      countJobWorkerRunning = false;
      if (countJobWorkerRequested) startCountJobWorker();
    }
  })();
}

async function processCountJob(job) {
  let posting = false;
  let posted = false;
  try {
    const user = await persistence.getUserById(job.created_by);
    if (!user?.active) {
      throw new HttpError(401, "The account that submitted this count is no longer active.");
    }
    const result = await handleCountSubmission(
      requireSession(user),
      job.payload,
      zohoRequest,
      {
        onProgress: () => persistence.incrementCountJobProgress(job.id),
        onPosting: async () => {
          await persistence.setCountJobStage(job.id, "posting", "Creating Zoho adjustment");
          posting = true;
        },
        onPosted: async () => {
          posted = true;
        },
      },
    );
    await persistence.completeCountJob(job.id, result);
  } catch (error) {
    const status = posting && (error.uncertain || posted) ? "uncertain" : "failed";
    try {
      await persistence.failCountJob(
        job.id,
        status,
        String(error.message || error).slice(0, 2000),
      );
    } catch (persistenceError) {
      console.error("Could not save stock count job failure:", persistenceError);
    }
  }
}

function publicCountJob(job) {
  return {
    jobId: job.id,
    status: job.status,
    stage: job.stage,
    progressCurrent: job.progress_current,
    progressTotal: job.progress_total,
    result: job.result,
    error: job.error,
  };
}

function validateEmail(value) {
  const email = requiredString(value, "Email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Enter a valid email address.");
  }
  return email;
}

function parseIssueAttachments(entries) {
  if (entries == null) return [];
  if (!Array.isArray(entries) || entries.length > 5) {
    throw new HttpError(400, "Attach up to five documents per issue.");
  }
  let total = 0;
  const allowedTypes = new Map([
    ["application/pdf", [".pdf"]],
    ["image/png", [".png"]],
    ["image/jpeg", [".jpg", ".jpeg"]],
    ["text/plain", [".txt"]],
    ["text/csv", [".csv"]],
  ]);
  return entries.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(400, "Each attachment must be a JSON object.");
    }
    const name = requiredString(entry.name, "Attachment file name", 180)
      .replace(/[\\/\u0000-\u001f\u007f]/g, "_");
    const contentType = requiredString(entry.contentType, "Attachment type", 100).toLowerCase();
    const base64 = requiredString(entry.data, "Attachment data", 6_000_000);
    if (!allowedTypes.get(contentType)?.includes(extname(name).toLowerCase())) {
      throw new HttpError(400, "Attachments must be PDF, PNG, JPEG, plain text, or CSV files with a matching extension.");
    }
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
      throw new HttpError(400, "Attachment data is not valid base64.");
    }
    const content = Buffer.from(base64, "base64");
    if (!content.length || content.length > 4_000_000) {
      throw new HttpError(400, "Each attachment must be no larger than 4 MB.");
    }
    if (
      (contentType === "application/pdf" && content.subarray(0, 5).toString() !== "%PDF-") ||
      (contentType === "image/png" && content.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") ||
      (contentType === "image/jpeg" && content.subarray(0, 3).toString("hex") !== "ffd8ff") ||
      ((contentType === "text/plain" || contentType === "text/csv") && content.includes(0))
    ) {
      throw new HttpError(400, "An attachment's contents do not match its file type.");
    }
    total += content.length;
    if (total > 7_000_000) {
      throw new HttpError(400, "Combined attachments must be no larger than 7 MB.");
    }
    return { name, contentType, content };
  });
}

function issuePayloadFromRecord(record) {
  const metadata = record.metadata || {};
  const date = record.issue_date instanceof Date
    ? record.issue_date.toISOString().slice(0, 10)
    : String(record.issue_date).slice(0, 10);
  return {
    organizationId: record.organization_id,
    locationId: record.location_id,
    date,
    reason: record.reason,
    ...metadata,
    referenceNumber: record.reference_number || "",
    requestedBy: record.requested_by,
    approvedBy: record.approved_by || "",
    issuedBy: record.issued_by || "",
    receivedBy: metadata.receivedBy || "",
    lines: record.lines.map((line) => ({
      itemId: line.item_id,
      quantity: Number(line.quantity),
      adjustmentAccountId: line.adjustment_account_id,
      adjustmentAccountName: line.adjustment_account_name,
      batches: line.batches,
      serialNumbers: line.serial_numbers,
      storageId: line.storage_id,
    })),
  };
}

function reportDate(value, label) {
  return issueDate(value || "");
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

async function handleAuthenticatedApi(request, response, url, user) {
  const { pathname } = url;
  const zohoSession = () => requireSession(user);

  if (request.method === "GET" && pathname === "/api/organizations") {
    await requireAnySectionAccess(user, ["stockCount", "inventoryIssue"]);
    const data = await zohoRequest(zohoSession(), "/organizations");
    sendJson(response, 200, { organizations: data.organizations || [] });
    return;
  }
  if (request.method === "GET" && pathname === "/api/locations") {
    await requireAnySectionAccess(user, ["stockCount", "inventoryIssue"]);
    const organizationId = requiredString(url.searchParams.get("organization_id") || "", "Organization ID", 100);
    const query = new URLSearchParams({ organization_id: organizationId });
    const data = await zohoRequest(zohoSession(), `/locations?${query}`);
    if (!Array.isArray(data.locations)) {
      throw new HttpError(502, "Zoho returned an invalid warehouse list.");
    }
    sendJson(response, 200, { locations: data.locations });
    return;
  }
  if (request.method === "GET" && pathname === "/api/count-adjustment-options") {
    await requireSectionAccess(user, "stockCount");
    const organizationId = requiredString(
      url.searchParams.get("organization_id") || "",
      "Organization ID",
      100,
    );
    sendJson(response, 200, await getCountAdjustmentOptions(zohoSession(), organizationId));
    return;
  }
  if (request.method === "GET" && pathname === "/api/accounts") {
    await requireSectionAccess(user, "inventoryIssue");
    const organizationId = requiredString(url.searchParams.get("organization_id") || "", "Organization ID", 100);
    const accounts = [];
    for (let page = 1; page <= 1000; page++) {
      const query = new URLSearchParams({
        organization_id: organizationId,
        page: String(page),
        per_page: "200",
      });
      let data;
      try {
        data = await zohoBooksRequest(zohoSession(), `/chartofaccounts?${query}`);
      } catch (error) {
        if (
          error instanceof HttpError &&
          (error.statusCode === 401 || /not authorized|unauthorized/i.test(error.message))
        ) {
          throw new HttpError(
            error.statusCode,
            `Zoho Books denied access to its chart of accounts. Confirm Books is enabled for this organization and your Zoho user can access it; then reconnect Zoho to renew the Books settings permission. ${error.message}`,
          );
        }
        throw error;
      }
      accounts.push(...filterExpenseAccounts(data.chartofaccounts || data.accounts));
      if (!data.page_context?.has_more_page) {
        sendJson(response, 200, { accounts });
        return;
      }
    }
    throw new HttpError(502, "Zoho returned more expense accounts than the app can load safely.");
  }
  if (request.method === "GET" && pathname === "/api/item-tracking") {
    await requireSectionAccess(user, "inventoryIssue");
    const organizationId = requiredString(url.searchParams.get("organization_id") || "", "Organization ID", 100);
    const itemId = requiredString(url.searchParams.get("item_id") || "", "Item ID", 100);
    const locationId = requiredString(url.searchParams.get("location_id") || "", "Location ID", 100);
    const type = requiredString(url.searchParams.get("type") || "", "Tracking type", 20);
    const query = new URLSearchParams({
      organization_id: organizationId,
      item_id: itemId,
      location_id: locationId,
      per_page: "200",
    });
    if (type === "batches") {
      query.set("include_empty_batches", "false");
      const data = await zohoRequest(zohoSession(), `/items/batches?${query}`);
      sendJson(response, 200, {
        batches: (data.batches || []).filter(
          (batch) => batch.status !== "inactive" && Number(batch.balance_quantity) > 0,
        ),
      });
      return;
    }
    if (type === "serial-numbers") {
      query.set("show_transacted_out", "false");
      const batchId = url.searchParams.get("batch_id");
      if (batchId) query.set("batch_id", requiredString(batchId, "Batch ID", 100));
      const data = await zohoRequest(zohoSession(), `/items/serialnumbers?${query}`);
      sendJson(response, 200, {
        serialNumbers: (data.serial_numbers || []).filter(
          (serial) => serial.status === "active" && !serial.is_transacted_out,
        ),
      });
      return;
    }
    throw new HttpError(400, "Tracking type must be batches or serial-numbers.");
  }
  if (request.method === "GET" && pathname === "/api/item-stock") {
    await requireSectionAccess(user, "inventoryIssue");
    const organizationId = requiredString(url.searchParams.get("organization_id") || "", "Organization ID", 100);
    const itemId = requiredString(url.searchParams.get("item_id") || "", "Item ID", 100);
    const locationId = requiredString(url.searchParams.get("location_id") || "", "Location ID", 100);
    const query = new URLSearchParams({ organization_id: organizationId });
    const data = await zohoRequest(
      zohoSession(),
      `/items/${encodeURIComponent(itemId)}?${query}`,
    );
    const item = data.item;
    if (!item || item.item_type !== "inventory" || item.track_inventory === false) {
      throw new HttpError(404, "Zoho did not return a tracked inventory item.");
    }
    sendJson(response, 200, {
      quantity: getItemStock(item, locationId),
      unit: String(item.unit || ""),
    });
    return;
  }
  if (request.method === "GET" && pathname === "/api/items") {
    await requireAnySectionAccess(user, ["stockCount", "inventoryIssue"]);
    const organizationId = requiredString(url.searchParams.get("organization_id") || "", "Organization ID", 100);
    const page = Math.max(1, Math.min(1000, Number(url.searchParams.get("page")) || 1));
    const query = new URLSearchParams({
      organization_id: organizationId,
      page: String(page),
      per_page: "200",
    });
    const data = await zohoRequest(zohoSession(), `/items?${query}`);
    const items = (data.items || []).filter(
      (item) => item.status !== "inactive" && item.item_type === "inventory",
    );
    sendJson(response, 200, { items, pageContext: data.page_context || {} });
    return;
  }
  if (request.method === "GET" && pathname === "/api/items/export") {
    await requireAnySectionAccess(user, ["stockCount", "inventoryIssue"]);
    const organizationId = requiredString(url.searchParams.get("organization_id") || "", "Organization ID", 100);
    const items = await fetchAllInventoryItems(zohoSession(), organizationId);
    sendCsv(response, `zoho-items-${new Date().toISOString().slice(0, 10)}.csv`, itemCsv(items));
    return;
  }
  const countJobMatch = pathname.match(/^\/api\/counts\/([a-f0-9-]{36})$/i);
  const countRequestMatch = pathname.match(/^\/api\/counts\/request\/([a-zA-Z0-9-]{1,100})$/);
  if (request.method === "GET" && countRequestMatch) {
    await requireSectionAccess(user, "stockCount");
    requireRole(user, ["admin", "storekeeper"]);
    const job = await persistence.getCountJobByRequestId(user.id, countRequestMatch[1]);
    if (!job) throw new HttpError(404, "Stock count submission not found.");
    sendJson(response, 200, publicCountJob(job));
    return;
  }
  if (request.method === "GET" && countJobMatch) {
    await requireSectionAccess(user, "stockCount");
    requireRole(user, ["admin", "storekeeper"]);
    const job = await persistence.getCountJob(countJobMatch[1]);
    if (!job || (job.created_by !== user.id && user.role !== "admin")) {
      throw new HttpError(404, "Stock count job not found.");
    }
    sendJson(response, 200, publicCountJob(job));
    return;
  }
  if (request.method === "POST" && pathname === "/api/counts") {
    await requireSectionAccess(user, "stockCount");
    requireRole(user, ["admin", "storekeeper"]);
    const body = await readJsonBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "Request body must be a JSON object.");
    }
    normalizeCountSubmission(body);
    const clientRequestId = requiredString(
      String(body.clientRequestId || ""),
      "Count submission ID",
      100,
    );
    if (!/^[a-zA-Z0-9-]+$/.test(clientRequestId)) {
      throw new HttpError(400, "Count submission ID is invalid.");
    }
    const job = await persistence.createCountJob({
      userId: user.id,
      clientRequestId,
      payload: body,
    });
    sendJson(response, 202, {
      jobId: job.id,
      status: job.status,
    });
    if (job.status === "queued") startCountJobWorker();
    return;
  }

  if (request.method === "GET" && pathname === "/api/admin/users") {
    requireRole(user, ["admin"]);
    sendJson(response, 200, { users: await persistence.listUsers() });
    return;
  }
  if (request.method === "GET" && pathname === "/api/admin/section-access") {
    requireRole(user, ["admin"]);
    const settings = {};
    for (const role of configurableRoles) {
      settings[role] = await persistence.getRoleSectionAccess(role);
    }
    sendJson(response, 200, { sections: sectionNames, settings });
    return;
  }
  if (request.method === "PUT" && pathname === "/api/admin/section-access") {
    requireRole(user, ["admin"]);
    const body = await readJsonBody(request, 32_000);
    const settings = normalizeSectionAccess(body?.settings);
    await persistence.saveRoleSectionAccess(settings);
    sendJson(response, 200, { settings });
    return;
  }
  if (request.method === "GET" && pathname === "/api/admin/approval-routing") {
    requireRole(user, ["admin"]);
    sendJson(response, 200, { rules: await persistence.listApprovalRoutingRules() });
    return;
  }
  if (request.method === "POST" && pathname === "/api/admin/approval-routing") {
    requireRole(user, ["admin"]);
    const body = await readJsonBody(request, 32_000);
    const matchType = requiredString(body?.matchType, "Routing type", 20);
    if (!["department", "cost_center"].includes(matchType)) {
      throw new HttpError(400, "Routing type must be department or cost_center.");
    }
    const matchValue = requiredString(body?.matchValue, "Department or cost center", 100);
    const approverId = requiredString(body?.approverId, "Approver", 100);
    const approver = (await persistence.listUsers()).find(
      (candidate) =>
        candidate.id === approverId &&
        candidate.role === "approver" &&
        candidate.active,
    );
    if (!approver) {
      throw new HttpError(400, "Choose an active user with the approver role.");
    }
    const rule = await persistence.saveApprovalRoutingRule({
      matchType,
      matchValue,
      approverId,
      updatedBy: user.id,
    });
    sendJson(response, 200, { rule });
    return;
  }
  const routingMatch = pathname.match(/^\/api\/admin\/approval-routing\/([a-f0-9-]+)$/i);
  if (request.method === "DELETE" && routingMatch) {
    requireRole(user, ["admin"]);
    if (!await persistence.deleteApprovalRoutingRule(routingMatch[1])) {
      throw new HttpError(404, "Approval routing rule not found.");
    }
    sendJson(response, 200, { deleted: true });
    return;
  }
  if (request.method === "POST" && pathname === "/api/account/password") {
    const body = await readJsonBody(request, 32_000);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "Request body must be a JSON object.");
    }
    const credentials = await persistence.getUserByEmail(user.email);
    if (!await verifyPassword(body.currentPassword, credentials?.password_hash)) {
      throw new HttpError(401, "Current password is incorrect.");
    }
    const newPassword = validatePassword(body.newPassword);
    if (newPassword === body.currentPassword) {
      throw new HttpError(400, "Choose a new password different from your current password.");
    }
    await persistence.setPassword(user.id, await hashPassword(newPassword));
    const token = getAuthToken(request);
    if (token) await persistence.deleteSession(hashToken(token));
    sendJson(response, 200, { changed: true }, {
      "Set-Cookie": authCookieHeader("", request, 0),
    });
    return;
  }
  if (request.method === "POST" && pathname === "/api/admin/users") {
    requireRole(user, ["admin"]);
    const body = await readJsonBody(request, 32_000);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "Request body must be a JSON object.");
    }
    const password = validatePassword(body.password);
    try {
      const created = await persistence.createUser({
        email: validateEmail(body.email),
        displayName: requiredString(body.displayName, "Display name", 100),
        role: validateRole(body.role),
        passwordHash: await hashPassword(password),
      });
      sendJson(response, 201, { user: created });
    } catch (error) {
      if (error.code === "23505") throw new HttpError(409, "An account with that email already exists.");
      throw error;
    }
    return;
  }
  const userMatch = pathname.match(/^\/api\/admin\/users\/([a-f0-9-]+)$/i);
  if (request.method === "PATCH" && userMatch) {
    requireRole(user, ["admin"]);
    const targetId = userMatch[1];
    if (targetId === user.id) throw new HttpError(400, "Use a different admin account to update your own access.");
    const body = await readJsonBody(request, 32_000);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "Request body must be a JSON object.");
    }
    const passwordHash = body.password ? await hashPassword(validatePassword(body.password)) : null;
    const updated = await persistence.updateUser({
      id: targetId,
      role: validateRole(body.role),
      active: body.active === true,
      passwordHash,
    });
    if (!updated) throw new HttpError(404, "User not found.");
    sendJson(response, 200, { user: updated });
    return;
  }

  if (request.method === "POST" && pathname === "/api/issues") {
    await requireSectionAccess(user, "inventoryIssue");
    const body = await readJsonBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "Request body must be a JSON object.");
    }
    const attachments = parseIssueAttachments(body.attachments);
    const submitted = { ...body, requestedBy: user.display_name, approvedBy: "", issuedBy: "" };
    const prepared = await prepareIssueSubmission(zohoSession(), submitted);
    prepared.issue.metadata.requestedBy = user.display_name;
    prepared.issue.metadata.approvedBy = "";
    prepared.issue.metadata.issuedBy = "";
    prepared.issue.metadata.receivedBy = optionalString(body.receivedBy, "Received by", 100);
    prepared.issue.lines = prepared.issue.lines.map((line, index) => ({
      ...line,
      itemName: prepared.adjustment.line_items[index].name,
      adjustmentAccountId: prepared.adjustment.line_items[index].adjustment_account_id,
      adjustmentAccountName: prepared.adjustment.line_items[index].adjustment_account_name || "",
    }));
    const assignedApproverId = await persistence.resolveIssueApprover(
      prepared.issue.metadata,
      user.id,
    );
    const issueId = await persistence.createIssue(
      prepared.issue,
      user.id,
      attachments,
      assignedApproverId,
    );
    sendJson(response, 201, {
      issueId,
      status: "pending_approval",
      message: "Issue request submitted for approval.",
    });
    return;
  }
  if (request.method === "GET" && pathname === "/api/issues") {
    const status = url.searchParams.get("status") || "";
    await requireSectionAccess(
      user,
      ["pending_approval", "approved"].includes(status) ? "approvals" : "issueHistory",
    );
    if (status && !["pending_approval", "approved", "rejected", "posting", "posting_failed", "issued"].includes(status)) {
      throw new HttpError(400, "Unknown issue status.");
    }
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 50));
    const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
    const issues = await persistence.listIssues({ userId: user.id, role: user.role, status, limit, offset });
    sendJson(response, 200, { issues });
    return;
  }
  const attachmentMatch = pathname.match(/^\/api\/issues\/([a-f0-9-]+)\/attachments\/([a-f0-9-]+)$/i);
  if (request.method === "GET" && attachmentMatch) {
    await requireAnySectionAccess(user, ["approvals", "issueHistory"]);
    const [, issueId, attachmentId] = attachmentMatch;
    const attachment = await persistence.getAttachment(issueId, attachmentId, user.id, user.role);
    if (!attachment) throw new HttpError(404, "Attachment not found.");
    const safeName = encodeURIComponent(attachment.original_name).replace(/['()]/g, escape);
    response.writeHead(200, {
      "Content-Type": attachment.content_type,
      "Content-Disposition": `attachment; filename*=UTF-8''${safeName}`,
      "Content-Length": attachment.content.length,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(attachment.content);
    return;
  }
  const transitionMatch = pathname.match(/^\/api\/issues\/([a-f0-9-]+)\/(approve|reject|issue|retry)$/i);
  if (request.method === "POST" && transitionMatch) {
    const [, issueId, action] = transitionMatch;
    if (action === "approve" || action === "reject") {
      await requireSectionAccess(user, "approvals");
      requireRole(user, ["admin", "approver"]);
      const body = await readJsonBody(request, 32_000);
      const reason = action === "reject"
        ? requiredString(body?.reason, "Rejection reason", 500)
        : "";
      const transition = await persistence.transitionIssue(
        issueId,
        user,
        action,
        reason ? { reason } : {},
      );
      if (transition.missing) throw new HttpError(404, "Issue not found.");
      sendJson(response, 200, { status: transition.status });
      return;
    }
    if (action === "retry") {
      requireRole(user, ["admin"]);
      const transition = await persistence.transitionIssue(issueId, user, "retry", {});
      if (transition.missing) throw new HttpError(404, "Issue not found.");
      sendJson(response, 200, { status: "approved" });
      return;
    }
    await requireSectionAccess(user, "inventoryIssue");
    requireRole(user, ["admin", "storekeeper"]);
    const claimed = await persistence.transitionIssue(issueId, user, "claim", {});
    if (claimed.missing) throw new HttpError(404, "Issue not found.");
    const record = await persistence.getIssue(issueId, { userId: user.id, role: user.role });
    let prepared;
    try {
      prepared = await prepareIssueSubmission(zohoSession(), issuePayloadFromRecord(record));
    } catch (error) {
      await persistence.transitionIssue(issueId, user, "release", {
        error: String(error.message || error).slice(0, 500),
      });
      throw error;
    }
    let result;
    try {
      result = await zohoRequest(
        zohoSession(),
        `/inventoryadjustments?${prepared.query}`,
        { method: "POST", body: JSON.stringify(prepared.adjustment) },
      );
    } catch (error) {
      await persistence.transitionIssue(issueId, user, "posting_failed", {
        error: String(error.message || error).slice(0, 1000),
      });
      throw new HttpError(
        502,
        `Zoho did not confirm the stock issue. The request is locked for admin review to prevent duplicate posting. ${error.message}`,
      );
    }
    const adjustmentId = result.inventory_adjustment?.inventory_adjustment_id;
    if (!adjustmentId) {
      const error = "Zoho's response did not include an adjustment ID.";
      await persistence.transitionIssue(issueId, user, "posting_failed", { error });
      throw new HttpError(
        502,
        "Zoho returned an uncertain result. The request is locked for admin review to prevent duplicate posting.",
      );
    }
    await persistence.transitionIssue(issueId, user, "issued", {
      adjustmentId,
    });
    sendJson(response, 200, { status: "issued", adjustmentId, message: result.message || "Inventory issue posted." });
    return;
  }
  const issueMatch = pathname.match(/^\/api\/issues\/([a-f0-9-]+)$/i);
  if (request.method === "GET" && issueMatch) {
    await requireAnySectionAccess(user, ["approvals", "issueHistory"]);
    const issue = await persistence.getIssue(issueMatch[1], { userId: user.id, role: user.role });
    if (!issue) throw new HttpError(404, "Issue not found.");
    sendJson(response, 200, { issue });
    return;
  }
  if (request.method === "GET" && pathname === "/api/reports/consumption") {
    await requireSectionAccess(user, "reports");
    requireRole(user, ["admin", "approver", "storekeeper"]);
    const todayDate = new Date().toISOString().slice(0, 10);
    const monthStart = `${todayDate.slice(0, 7)}-01`;
    const from = reportDate(url.searchParams.get("from") || monthStart, "Start date");
    const to = reportDate(url.searchParams.get("to") || todayDate, "End date");
    if (from > to) throw new HttpError(400, "Start date must be on or before end date.");
    sendJson(response, 200, await persistence.report({ from, to }));
    return;
  }
  sendJson(response, 404, { error: "Not found." });
}

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  try {
    if (request.method === "GET" && url.pathname === "/healthz") {
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/status") {
      const user = await findAuthenticatedUser(request);
      const sections = user ? await persistence.getRoleSectionAccess(user.role) : {};
      sendJson(response, 200, {
        configured: Boolean(clientId && clientSecret),
        authenticated: Boolean(user),
        user: publicUser(user),
        sections,
        connected: Boolean(user?.zoho_refresh_token),
      });
      return;
    }
    const oauthNavigation = request.method === "GET" &&
      ["/api/auth/start", "/api/auth/callback"].includes(url.pathname);
    if (url.pathname.startsWith("/api/") && !oauthNavigation &&
        !safeEqual(request.headers["x-stockcount-request"] || "", "same-origin")) {
      throw new HttpError(403, "Invalid request.");
    }
    if (request.method === "POST" && url.pathname === "/api/login") {
      const address = request.socket.remoteAddress || "unknown";
      const now = Date.now();
      const body = await readJsonBody(request, 32_000);
      const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      if (loginAttempts.isBlocked(address, email, now)) {
        throw new HttpError(429, "Too many sign-in attempts. Wait 15 minutes and try again.");
      }
      const password = typeof body?.password === "string" ? body.password : "";
      const user = email ? await persistence.getUserByEmail(email) : null;
      const valid = await verifyPassword(
        password,
        user?.password_hash || `scrypt$00000000000000000000000000000000$${"0".repeat(128)}`,
      );
      if (!user || !user.active || !valid) {
        loginAttempts.recordFailure(address, email, now);
        throw new HttpError(401, "Email or password is incorrect.");
      }
      loginAttempts.reset(address, email, now);
      const token = randomBytes(32).toString("hex");
      await persistence.createSession(
        hashToken(token),
        user.id,
        new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      );
      sendJson(response, 200, { user: publicUser(user) }, {
        "Set-Cookie": authCookieHeader(token, request),
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/logout") {
      const token = getAuthToken(request);
      if (token) await persistence.deleteSession(hashToken(token));
      sendJson(response, 200, { loggedOut: true }, {
        "Set-Cookie": authCookieHeader("", request, 0),
      });
      return;
    }
    const user = await findAuthenticatedUser(request);
    if (url.pathname.startsWith("/api/") && !user) {
      throw new HttpError(401, "Sign in with your individual account to continue.");
    }
    if (request.method === "GET" && url.pathname === "/api/auth/start") {
      requireOAuthConfiguration();
      const state = randomBytes(32).toString("hex");
      oauthStates.set(state, { userId: user.id, expiresAt: Date.now() + 10 * 60 * 1000 });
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
      sendRedirect(response, authorizeUrl.toString());
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/auth/callback") {
      const state = url.searchParams.get("state") || "";
      const stateEntry = oauthStates.get(state);
      oauthStates.delete(state);
      if (!user || !stateEntry || stateEntry.expiresAt < Date.now() || stateEntry.userId !== user.id) {
        sendRedirect(response, "/?connection=failed");
        return;
      }
      if (url.searchParams.has("error")) {
        sendRedirect(response, "/?connection=denied");
        return;
      }
      try {
        requireOAuthConfiguration();
        const code = requiredString(url.searchParams.get("code"), "Authorization code", 4096);
        const tokens = await exchangeAuthorizationCode(code);
        await persistence.setZohoToken(user.id, encryptSecret(tokens.refresh_token));
        zohoSessions.set(user.id, {
          userId: user.id,
          refreshToken: tokens.refresh_token,
          accessToken: tokens.access_token,
          expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000,
        });
        sendRedirect(response, "/?connection=success");
      } catch (error) {
        console.error("Zoho OAuth callback failed:", error.message);
        sendRedirect(response, "/?connection=failed");
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/disconnect") {
      zohoSessions.delete(user.id);
      await persistence.setZohoToken(user.id, null);
      sendJson(response, 200, { connected: false });
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      await handleAuthenticatedApi(request, response, url, user);
      return;
    }
    if (request.method === "GET") {
      await serveStatic(url.pathname, response);
      return;
    }
    sendJson(response, 405, { error: "Method not allowed." });
  } catch (error) {
    const statusCode = error instanceof HttpError
      ? error.statusCode
      : Number.isInteger(error.statusCode)
        ? error.statusCode
      : error.code === "23505"
        ? 409
        : 500;
    if (!(error instanceof HttpError) && statusCode === 500) {
      console.error("Request failed:", error);
    }
    sendJson(response, statusCode, {
      error: error instanceof HttpError || statusCode !== 500
        ? error.message
        : "Something went wrong while contacting Zoho Inventory.",
    });
  }
}

const server = createServer((request, response) => {
  void handleRequest(request, response);
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void (async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL must point to a PostgreSQL database before starting.");
    }
    if (process.env.NODE_ENV === "production") tokenEncryptionKey();
    await persistence.initialize();
    if (await persistence.userCount() === 0) {
      if (!bootstrapAdminEmail || !bootstrapAdminPassword) {
        throw new Error(
          "Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD to create the first administrator.",
        );
      }
      validatePassword(bootstrapAdminPassword);
      await persistence.createUser({
        email: validateEmail(bootstrapAdminEmail),
        displayName: requiredString(bootstrapAdminName, "Bootstrap admin name", 100),
        role: "admin",
        passwordHash: await hashPassword(bootstrapAdminPassword),
      });
      console.log(`Created initial administrator account for ${bootstrapAdminEmail}. Remove the bootstrap password from the environment after first sign-in.`);
    }
    server.listen(port, () => {
      console.log(`Agile StockFlow for Zoho Inventory is running at http://localhost:${port}`);
      startCountJobWorker();
      if (!clientId || !clientSecret) {
        console.log("Add Zoho OAuth credentials to .env to connect your Inventory account.");
      }
    });
  })().catch(async (error) => {
    console.error("Application startup failed:", error.message);
    await persistence.close();
    process.exitCode = 1;
  });
}

export {
  createZohoRequestRateLimiter,
  createLoginAttemptLimiter,
  fetchWithZohoRateLimit,
  getRetryAfterDelayMs,
  getItemStock,
  handleCountSubmission,
  handleIssueSubmission,
  getItemAdjustmentAccount,
  hashPassword,
  numeric,
  normalizeIssueSubmission,
  parseIssueAttachments,
  requiredString,
  normalizeSectionAccess,
  verifyPassword,
  withConcurrency,
};
