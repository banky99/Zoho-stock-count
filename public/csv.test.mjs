import test from "node:test";
import assert from "node:assert/strict";
import {
  indexItemsByName,
  matchUniqueItemName,
  parseCsv,
  stringifyCsv,
} from "./csv.js";

test("parseCsv reads BOM, CRLF, escaped quotes, and commas", () => {
  const parsed = parseCsv('\uFEFFSKU,Name,Description\r\nA-1,"Widget, small","said ""hello"""\r\n');

  assert.deepEqual(parsed.headers, ["sku", "name", "description"]);
  assert.deepEqual(parsed.rows, [
    { sku: "A-1", name: "Widget, small", description: 'said "hello"' },
  ]);
});

test("parseCsv rejects duplicate headers and unclosed quoted fields", () => {
  assert.throws(() => parseCsv("sku,SKU\nA-1,A-1"), /duplicate column headers/);
  assert.throws(() => parseCsv('sku,name\nA-1,"Widget'), /unclosed quoted field/);
});

test("parseCsv rejects malformed rows and excessive row counts", () => {
  assert.throws(() => parseCsv("sku,name\nA-1"), /different number of columns/);
  assert.throws(() => parseCsv("sku\nA\nB", 1), /no more than 1 data rows/);
});

test("stringifyCsv round-trips values and protects spreadsheet formulas", () => {
  const csv = stringifyCsv(
    ["sku", "name", "quantity"],
    [["A-1", '=HYPERLINK("https://example.com")', 2]],
  );
  const parsed = parseCsv(csv);

  assert.equal(parsed.rows[0].sku, "A-1");
  assert.equal(parsed.rows[0].name, `'=HYPERLINK("https://example.com")`);
  assert.equal(parsed.rows[0].quantity, "2");
});

test("item names match case-insensitively only when unique", () => {
  const uniqueItem = { item_id: "1", name: "Blue Widget" };
  const index = indexItemsByName([
    uniqueItem,
    { item_id: "2", name: "Box" },
    { item_id: "3", name: "box " },
  ]);

  assert.deepEqual(matchUniqueItemName(index, " blue widget "), {
    status: "matched",
    item: uniqueItem,
  });
  assert.deepEqual(matchUniqueItemName(index, "box"), { status: "ambiguous" });
  assert.deepEqual(matchUniqueItemName(index, "not in catalog"), { status: "not_found" });
});
