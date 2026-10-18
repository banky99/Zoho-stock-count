import test from "node:test";
import assert from "node:assert/strict";
import {
  getItemStock,
  getItemAdjustmentAccount,
  handleCountSubmission,
  numeric,
  requiredString,
  withConcurrency,
} from "./server.mjs";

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

test("requiredString trims valid values and rejects invalid input", () => {
  assert.equal(requiredString("  org-1 ", "Organization"), "org-1");
  assert.throws(() => requiredString("", "Organization"), /Organization is required/);
  assert.throws(() => requiredString("long", "Name", 3), /3 characters or fewer/);
});

test("numeric accepts non-negative quantities and rejects invalid amounts", () => {
  assert.equal(numeric("2.5", "Counted quantity"), 2.5);
  assert.throws(() => numeric(-1, "Counted quantity"), /non-negative number/);
  assert.throws(() => numeric("not a number", "Counted quantity"), /non-negative number/);
});

test("count submission requires one explicit warehouse", async () => {
  await assert.rejects(
    handleCountSubmission({}, { organizationId: "org-1", locationId: "", date: "2026-10-18" }),
    /Select a warehouse/,
  );
});

test("adjustment account uses the item's configured purchase/COGS account", () => {
  assert.deepEqual(
    getItemAdjustmentAccount({
      purchase_account_id: "account-1",
      purchase_account_name: "Cost of Goods Sold",
    }),
    {
      adjustment_account_id: "account-1",
      adjustment_account_name: "Cost of Goods Sold",
    },
  );
  assert.throws(
    () => getItemAdjustmentAccount({ name: "Unmapped item" }),
    /no purchase\/COGS account configured.*No adjustment was made/,
  );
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
