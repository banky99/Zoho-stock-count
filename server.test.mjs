import test from "node:test";
import assert from "node:assert/strict";
import {
  getItemStock,
  filterExpenseAccounts,
  handleIssueSubmission,
  numeric,
  normalizeIssueSubmission,
  parseIssueAttachments,
  requiredString,
  normalizeSectionAccess,
  hashPassword,
  verifyPassword,
  withConcurrency,
  createZohoRequestRateLimiter,
  createLoginAttemptLimiter,
  fetchWithZohoRateLimit,
  getRetryAfterDelayMs,
} from "./server.mjs";
import { Persistence, PersistenceError } from "./persistence.mjs";

test("getItemStock reads stock for the selected location", () => {
  const item = {
    stock_on_hand: 18,
    locations: [
      { location_id: "north", location_stock_on_hand: "5" },
      { location_id: "south", location_stock_on_hand: "13" },
    ],
  };

  assert.equal(getItemStock(item, "south"), 13);
  assert.equal(getItemStock(item, ""), 18);
});

test("getItemStock reports unavailable location stock rather than guessing", () => {
  assert.equal(getItemStock({ stock_on_hand: 18, locations: [] }, "north"), null);
  assert.equal(getItemStock({ stock_on_hand: "", locations: [] }, ""), null);
  assert.equal(
    getItemStock({ locations: [{ location_id: "north", location_stock_on_hand: null }] }, "north"),
    null,
  );
});

test("createZohoRequestRateLimiter blocks second request until the window resets", async () => {
  const limiter = createZohoRequestRateLimiter(1, 100);
  await limiter.acquire();

  const startedAt = Date.now();
  const second = limiter.acquire();
  const status = await Promise.race([
    second.then(() => "released"),
    new Promise((resolve) => setTimeout(() => resolve("blocked"), 25)),
  ]);

  assert.equal(status, "blocked");
  await second;
  assert.ok(Date.now() - startedAt >= 90);
});

test("login attempt limiting applies independently by IP and account", () => {
  const limiter = createLoginAttemptLimiter(10, 60_000);
  const now = Date.now();

  for (let attempt = 0; attempt < 9; attempt++) {
    limiter.recordFailure("shared-ip", "one@example.com", now);
  }
  assert.equal(limiter.isBlocked("shared-ip", "another@example.com", now), false);
  limiter.recordFailure("different-ip", "one@example.com", now);
  assert.equal(limiter.isBlocked("different-ip", "one@example.com", now), true);

  limiter.reset("different-ip", "one@example.com", now);
  assert.equal(limiter.isBlocked("different-ip", "one@example.com", now), false);

  limiter.recordFailure("shared-ip", "another@example.com", now);
  assert.equal(limiter.isBlocked("shared-ip", "another@example.com", now), true);
});

test("getRetryAfterDelayMs handles seconds and HTTP dates", () => {
  const retryAt = Date.UTC(2030, 0, 1);
  assert.equal(getRetryAfterDelayMs("2"), 2000);
  assert.equal(getRetryAfterDelayMs(new Date(retryAt).toUTCString(), retryAt - 5000), 5000);
  assert.equal(getRetryAfterDelayMs(new Date(retryAt - 1000).toUTCString(), retryAt), 0);
  assert.equal(getRetryAfterDelayMs(null), null);
});

test("fetchWithZohoRateLimit returns a 429 without Retry-After instead of waiting", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("rate limited", { status: 429 });
  try {
    const startedAt = Date.now();
    const response = await fetchWithZohoRateLimit("https://example.test");
    assert.equal(response.status, 429);
    assert.ok(Date.now() - startedAt < 500);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("requiredString trims valid values and rejects invalid input", () => {
  assert.equal(requiredString("  org-1 ", "Organization"), "org-1");
  assert.throws(() => requiredString("", "Organization"), /Organization is required/);
  assert.throws(() => requiredString("long", "Name", 3), /3 characters or fewer/);
});

test("role section settings require a complete, boolean access matrix", () => {
  const settings = Object.fromEntries(["requester", "approver", "storekeeper"].map((role) => [
    role,
    {
      inventoryIssue: true,
      issueHistory: true,
      approvals: false,
      reports: false,
    },
  ]));
  assert.deepEqual(normalizeSectionAccess(settings), settings);
  assert.throws(
    () => normalizeSectionAccess({ ...settings, requester: { inventoryIssue: true } }),
    /must include a boolean for every section/,
  );
  assert.throws(
    () => normalizeSectionAccess({ ...settings, admin: settings.requester }),
    /must include requester, approver, and storekeeper/,
  );
});

test("numeric accepts non-negative quantities and rejects invalid amounts", () => {
  assert.equal(numeric("2.5", "Issue quantity"), 2.5);
  assert.throws(() => numeric(-1, "Issue quantity"), /non-negative number/);
  assert.throws(() => numeric("not a number", "Issue quantity"), /non-negative number/);
});

test("expense account choices include active expense and COGS accounts only", () => {
  assert.deepEqual(filterExpenseAccounts([
    { account_id: "cogs-1", account_name: "Cost of Goods Sold", account_type: "cost_of_goods_sold" },
    { account_id: "expense-1", account_name: "Office Expense", account_type: "expense", is_active: true },
    { account_id: "other-expense-1", account_name: "Other Expense", account_type: "other_expense" },
    { account_id: "income-1", account_name: "Sales", account_type: "income" },
    { account_id: "inactive-1", account_name: "Old Expense", account_type: "expense", is_active: false },
    { account_id: "inactive-2", account_name: "Closed Expense", account_type: "expense", status: "inactive" },
  ]), [
    { account_id: "cogs-1", account_name: "Cost of Goods Sold", account_type: "cost_of_goods_sold" },
    { account_id: "expense-1", account_name: "Office Expense", account_type: "expense" },
    { account_id: "other-expense-1", account_name: "Other Expense", account_type: "other_expense" },
  ]);
});

test("withConcurrency preserves result order and limits parallel work", async () => {
  let active = 0;
  let maximumActive = 0;
  const results = await withConcurrency([3, 2, 1], 2, async (value) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return value * 2;
  });

  assert.deepEqual(results, [6, 4, 2]);
  assert.equal(maximumActive, 2);
});

const issueRequest = {
  organizationId: "org-1",
  locationId: "warehouse-1",
  date: "2026-10-18",
  reason: "Internal Consumption",
  department: "R&D",
  costCenter: "CC-10",
  project: "Prototype A",
  workOrder: "WO-22",
  referenceNumber: "REQ-7",
  documentReference: "https://example.test/requisition/7",
  requestedBy: "Requester",
  approvedBy: "Supervisor",
  issuedBy: "Storekeeper",
  receivedBy: "Recipient",
  requestedFor: "Prototype team",
  notes: "Prototype testing",
  lines: [{
    itemId: "item-1",
    quantity: 2,
    adjustmentAccountId: "expense-1",
    adjustmentAccountName: "Testing and QA",
    batches: [{ batchId: "batch-1", quantity: 2 }],
    serialNumbers: [],
    storageId: "bin-1",
  }],
};

test("normalizeIssueSubmission keeps optional workflow names and requires valid allocation", () => {
  const normalized = normalizeIssueSubmission(issueRequest);
  assert.equal(normalized.lines[0].quantity, 2);
  assert.equal(normalized.metadata.requestedBy, "Requester");
  assert.equal(normalized.metadata.requestedFor, "Prototype team");
  assert.equal(normalized.metadata.approvedBy, "Supervisor");
  assert.throws(
    () => normalizeIssueSubmission({
      ...issueRequest,
      lines: [{ ...issueRequest.lines[0], quantity: 3 }],
    }),
    /Batch allocations must be positive and add up/,
  );
});

test("issue creation persists the Zoho SKU and unit snapshots", async () => {
  const queries = [];
  const client = {
    async query(sql, values = []) {
      queries.push({ sql, values });
      return { rows: [] };
    },
    release() {},
  };
  const persistence = new Persistence({
    async connect() {
      return client;
    },
  });
  const issue = normalizeIssueSubmission(issueRequest);
  issue.lines[0] = {
    ...issue.lines[0],
    itemName: "Prototype part",
    itemSku: "PART-1",
    unit: "ea",
  };

  await persistence.createIssue(issue, "requester-1", []);

  const lineInsert = queries.find(({ sql }) => sql.includes("INSERT INTO inventory_issue_lines"));
  assert.ok(lineInsert);
  assert.match(lineInsert.sql, /item_sku/);
  assert.match(lineInsert.sql, /unit/);
  assert.equal(lineInsert.values[4], "PART-1");
  assert.equal(lineInsert.values[6], "ea");
});

test("password hashes verify without storing plaintext", async () => {
  const password = "long secure test password";
  const hashed = await hashPassword(password);
  assert.match(hashed, /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
  assert.notEqual(hashed, password);
  assert.equal(await verifyPassword(password, hashed), true);
  assert.equal(await verifyPassword("different password", hashed), false);
  assert.equal(await verifyPassword(password, "invalid"), false);
});

test("attachment validation accepts JPEG extensions and rejects mismatched content", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  assert.equal(parseIssueAttachments([{
    name: "photo.jpeg",
    contentType: "image/jpeg",
    data: jpeg.toString("base64"),
  }])[0].content.length, jpeg.length);
  assert.throws(() => parseIssueAttachments([{
    name: "photo.png",
    contentType: "image/png",
    data: jpeg.toString("base64"),
  }]), /contents do not match/);
});

function mockPersistence(issue, actorId = "approver-1") {
  const queries = [];
  const client = {
    async query(sql, values = []) {
      queries.push({ sql, values });
      if (sql.startsWith("SELECT id, status, created_by")) {
        return { rows: issue ? [issue] : [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const persistence = new Persistence({
    async connect() { return client; },
  });
  return { persistence, queries, actorId };
}

test("approval transitions reject self-approval and commit a separate approver", async () => {
  const issue = { id: "issue-1", status: "pending_approval", created_by: "requester-1" };
  const { persistence, queries } = mockPersistence(issue);
  await assert.rejects(
    persistence.transitionIssue("issue-1", { id: "requester-1", role: "approver" }, "approve"),
    (error) => error instanceof PersistenceError && error.statusCode === 403,
  );
  assert.ok(queries.some(({ sql }) => sql === "ROLLBACK"));

  queries.length = 0;
  const transition = await persistence.transitionIssue(
    "issue-1",
    { id: "approver-1", role: "approver" },
    "approve",
  );
  assert.equal(transition.status, "approved");
  assert.ok(queries.some(({ sql }) => sql.includes("UPDATE inventory_issues SET status = $2")));
  assert.ok(queries.some(({ sql }) => sql === "COMMIT"));
});

test("issuing an approved request records the handoff recipient", async () => {
  const { persistence, queries } = mockPersistence({
    id: "issue-1",
    status: "approved",
    created_by: "requester-1",
  });
  const transition = await persistence.transitionIssue(
    "issue-1",
    { id: "storekeeper-1", role: "storekeeper" },
    "claim",
    { receivedBy: "Alex Recipient" },
  );
  const update = queries.find(({ sql }) => sql.includes("jsonb_build_object('receivedBy'"));
  assert.equal(transition.status, "claim");
  assert.deepEqual(update.values, ["issue-1", "storekeeper-1", "Alex Recipient"]);
});

test("only the configured approver can review a routed request", async () => {
  const issue = {
    id: "issue-1",
    status: "pending_approval",
    created_by: "requester-1",
    assigned_approver_id: "approver-1",
  };
  const { persistence, queries } = mockPersistence(issue);
  await assert.rejects(
    persistence.transitionIssue("issue-1", { id: "approver-2", role: "approver" }, "approve"),
    (error) => error instanceof PersistenceError && error.statusCode === 403,
  );
  assert.ok(queries.some(({ sql }) => sql === "ROLLBACK"));

  const transition = await persistence.transitionIssue(
    "issue-1",
    { id: "approver-1", role: "approver" },
    "approve",
  );
  assert.equal(transition.status, "approved");
});

test("approval routing resolves cost center before department and excludes the requester", async () => {
  let captured;
  const persistence = new Persistence({
    async query(sql, values) {
      captured = { sql, values };
      return { rows: [{ approver_id: "cost-center-approver" }] };
    },
  });
  assert.equal(
    await persistence.resolveIssueApprover(
      { costCenter: " CC-10 ", department: " Research " },
      "requester-1",
    ),
    "cost-center-approver",
  );
  assert.deepEqual(captured.values, ["requester-1", "cc-10", "research"]);
  assert.match(captured.sql, /ORDER BY CASE r\.match_type WHEN 'cost_center' THEN 0 ELSE 1 END/);
  assert.match(captured.sql, /u\.id <> \$1/);
});

test("startup reconciliation locks interrupted inventory issue postings", async () => {
  const queries = [];
  const persistence = new Persistence({
    async query(sql) {
      queries.push(sql);
      return { rows: [] };
    },
  });

  await persistence.initialize();

  assert.ok(!queries.some((sql) =>
    sql.includes("CREATE TABLE IF NOT EXISTS inventory_count_jobs"),
  ));
  assert.ok(queries.some((sql) =>
    sql.includes("ADD COLUMN IF NOT EXISTS item_sku") &&
    sql.includes("ADD COLUMN IF NOT EXISTS unit"),
  ));
  assert.ok(queries.some((sql) =>
    sql.includes("SET status = 'posting_failed'") &&
    sql.includes("WHERE status = 'posting'"),
  ));
  assert.ok(queries.some((sql) => sql.includes("Check Zoho before retrying")));
});

test("role section defaults preserve least-privilege app access and admins retain all sections", async () => {
  const persistence = new Persistence({
    async query() {
      return { rows: [] };
    },
  });
  assert.deepEqual(await persistence.getRoleSectionAccess("requester"), {
    inventoryIssue: true,
    issueHistory: true,
    approvals: false,
    reports: false,
  });
  assert.ok(Object.values(await persistence.getRoleSectionAccess("admin")).every(Boolean));
});

test("legacy stock-count access is ignored without removing other saved role settings", async () => {
  const persistence = new Persistence({
    async query() {
      return {
        rows: [{
          settings: {
            stockCount: true,
            inventoryIssue: false,
            issueHistory: true,
            approvals: true,
            reports: false,
          },
        }],
      };
    },
  });
  assert.deepEqual(await persistence.getRoleSectionAccess("requester"), {
    inventoryIssue: false,
    issueHistory: true,
    approvals: true,
    reports: false,
  });
});

test("admin can unlock an uncertain posting only after explicit retry action", async () => {
  const { persistence, queries } = mockPersistence({
    id: "issue-1",
    status: "posting",
    created_by: "requester-1",
  });
  const transition = await persistence.transitionIssue(
    "issue-1",
    { id: "admin-1", role: "admin" },
    "retry",
  );
  assert.equal(transition.status, "retry");
  assert.ok(queries.some(({ sql }) => sql.includes("SET status = 'approved'")));
});

test("inventory issue verifies live stock and posts a negative Zoho adjustment", async () => {
  const calls = [];
  const request = async (_session, path, options = {}) => {
    calls.push({ path, options });
    if (path.startsWith("/items/item-1?")) {
      return {
        item: {
          item_id: "item-1",
          name: "Prototype part",
          sku: "PART-1",
          unit: "ea",
          item_type: "inventory",
          track_inventory: true,
          purchase_account_id: "default-expense",
          locations: [{ location_id: "warehouse-1", location_stock_on_hand: "8" }],
        },
      };
    }
    if (path.startsWith("/items/batches?")) {
      return { batches: [{ batch_id: "batch-1", balance_quantity: 4, status: "active" }] };
    }
    if (path.startsWith("/inventoryadjustments?")) {
      const adjustment = JSON.parse(options.body);
      assert.equal(adjustment.reason, "Internal Consumption");
      assert.match(adjustment.description, /Approved by \(recorded\): Supervisor/);
      assert.equal(adjustment.line_items[0].quantity_adjusted, -2);
      assert.equal(adjustment.line_items[0].unit, "ea");
      assert.equal(adjustment.line_items[0].adjustment_account_id, "expense-1");
      assert.deepEqual(adjustment.line_items[0].batches, [
        { batch_id: "batch-1", out_quantity: 2 },
      ]);
      assert.deepEqual(adjustment.line_items[0].storages, [
        { storage_id: "bin-1", out_quantity: 2 },
      ]);
      return {
        inventory_adjustment: { inventory_adjustment_id: "adjustment-1" },
        message: "Created",
      };
    }
    throw new Error(`Unexpected Zoho request: ${path}`);
  };

  const result = await handleIssueSubmission({}, issueRequest, request);
  assert.equal(result.adjustmentId, "adjustment-1");
  assert.equal(result.issuedItems, 1);
  assert.equal(calls.length, 3);
});

test("inventory issue falls back to the item's purchase account when no account override is selected", async () => {
  const request = async (_session, path, options = {}) => {
    if (path.startsWith("/items/item-1?")) {
      return {
        item: {
          item_id: "item-1",
          name: "Prototype part",
          item_type: "inventory",
          track_inventory: true,
          purchase_account_id: "default-cogs",
          purchase_account_name: "Default COGS",
          locations: [{ location_id: "warehouse-1", location_stock_on_hand: "8" }],
        },
      };
    }
    if (path.startsWith("/inventoryadjustments?")) {
      const adjustment = JSON.parse(options.body);
      assert.equal(adjustment.line_items[0].adjustment_account_id, "default-cogs");
      assert.equal(adjustment.line_items[0].adjustment_account_name, "Default COGS");
      return { inventory_adjustment: { inventory_adjustment_id: "adjustment-default" } };
    }
    throw new Error(`Unexpected Zoho request: ${path}`);
  };
  const result = await handleIssueSubmission({}, {
    ...issueRequest,
    lines: [{
      ...issueRequest.lines[0],
      adjustmentAccountId: "",
      adjustmentAccountName: "",
      batches: [],
      storageId: "",
    }],
  }, request);
  assert.equal(result.adjustmentId, "adjustment-default");
});

test("inventory issue stops before posting when live stock is insufficient", async () => {
  const request = async (_session, path) => {
    if (path.startsWith("/items/item-1?")) {
      return {
        item: {
          item_type: "inventory",
          track_inventory: true,
          locations: [{ location_id: "warehouse-1", location_stock_on_hand: "1" }],
        },
      };
    }
    throw new Error(`Unexpected Zoho request: ${path}`);
  };

  await assert.rejects(
    handleIssueSubmission({}, issueRequest, request),
    /exceeds the 1 units currently available/,
  );
});

test("inventory issue validates aggregate batch availability before posting", async () => {
  const body = {
    ...issueRequest,
    lines: [
      { ...issueRequest.lines[0], quantity: 2 },
      { ...issueRequest.lines[0], quantity: 2 },
    ],
  };
  const request = async (_session, path) => {
    if (path.startsWith("/items/item-1?")) {
      return {
        item: {
          item_type: "inventory",
          track_inventory: true,
          locations: [{ location_id: "warehouse-1", location_stock_on_hand: "8" }],
        },
      };
    }
    if (path.startsWith("/items/batches?")) {
      return { batches: [{ batch_id: "batch-1", balance_quantity: 3, status: "active" }] };
    }
    throw new Error("The adjustment must not be posted with insufficient batch stock.");
  };

  await assert.rejects(
    handleIssueSubmission({}, body, request),
    /Selected batch batch-1 is unavailable or has insufficient stock/,
  );
});

test("inventory issue validates serial availability against the selected warehouse", async () => {
  const body = {
    ...issueRequest,
    lines: [{
      ...issueRequest.lines[0],
      quantity: 2,
      batches: [],
      serialNumbers: ["SER-1", "SER-2"],
    }],
  };
  const request = async (_session, path, options = {}) => {
    if (path.startsWith("/items/item-1?")) {
      return {
        item: {
          item_type: "inventory",
          track_inventory: true,
          locations: [{ location_id: "warehouse-1", location_stock_on_hand: "8" }],
        },
      };
    }
    if (path.startsWith("/items/serialnumbers?")) {
      return {
        serial_numbers: [
          { serialnumber: "SER-1", status: "active", is_transacted_out: false },
          { serialnumber: "SER-2", status: "active", is_transacted_out: false },
        ],
      };
    }
    if (path.startsWith("/inventoryadjustments?")) {
      assert.deepEqual(JSON.parse(options.body).line_items[0].serial_numbers, ["SER-1", "SER-2"]);
      return { inventory_adjustment: { inventory_adjustment_id: "adjustment-serial" } };
    }
    throw new Error(`Unexpected Zoho request: ${path}`);
  };

  const result = await handleIssueSubmission({}, body, request);
  assert.equal(result.adjustmentId, "adjustment-serial");
});

test("inventory issue requires one unique serial number per whole unit", () => {
  assert.throws(
    () => normalizeIssueSubmission({
      ...issueRequest,
      lines: [{
        ...issueRequest.lines[0],
        quantity: 2,
        batches: [],
        serialNumbers: ["SERIAL-1"],
      }],
    }),
    /exactly one serial number for each whole unit/,
  );
  assert.throws(
    () => normalizeIssueSubmission({
      ...issueRequest,
      lines: [
        { ...issueRequest.lines[0], quantity: 1, serialNumbers: ["SERIAL-1"], batches: [] },
        { ...issueRequest.lines[0], quantity: 1, serialNumbers: ["SERIAL-1"], batches: [] },
      ],
    }),
    /serial number can only be issued once/,
  );
});
