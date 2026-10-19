import {
  indexItemsByName,
  matchUniqueItemName,
  parseCsv,
  stringifyCsv,
} from "/csv.js";

const state = {
  configured: false,
  connected: false,
  organizations: [],
  locations: [],
  items: [],
  counted: new Map(),
  page: 1,
  hasMore: false,
  loading: false,
  search: "",
};

const $ = (selector) => document.querySelector(selector);
const itemsBody = $("#items-body");

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function today() {
  const now = new Date();
  const localDate = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return localDate.toISOString().slice(0, 10);
}

function formatNumber(value) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 }).format(value);
}

function getLocationStock(item) {
  const locationId = $("#location-select").value;
  if (!locationId) return null;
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
  const stock = Number(location.location_stock_on_hand);
  return Number.isFinite(stock) ? stock : null;
}

function varianceFor(item) {
  if (!state.counted.has(String(item.item_id))) return null;
  const counted = Number(state.counted.get(String(item.item_id)));
  const stock = getLocationStock(item);
  return stock === null ? null : counted - stock;
}

function showNotice(message, type = "success") {
  const notice = $("#notice");
  notice.className = `notice${type === "success" ? "" : ` ${type}`}`;
  $("#notice-icon").textContent = type === "error" ? "!" : type === "warning" ? "i" : "✓";
  $("#notice-text").textContent = message;
  notice.classList.remove("hidden");
}

function hideNotice() {
  $("#notice").classList.add("hidden");
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "X-Stockcount-Request": "same-origin",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("The server returned an unreadable response.");
  }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

function setConnection(connected) {
  state.connected = connected;
  $("#connection-pill").classList.toggle("connected", connected);
  $("#connection-label").textContent = connected ? "Zoho connected" : "Not connected";
  $("#connect-button").classList.toggle("hidden", connected);
  $("#disconnect-button").classList.toggle("hidden", !connected);
  $("#setup-panel").classList.toggle("hidden", connected);
  $("#inventory-workspace").classList.toggle("hidden", !connected);
}

function updateStats() {
  const countedItems = state.items.filter((item) => state.counted.has(String(item.item_id)));
  const varianceCount = countedItems.filter((item) => {
    const variance = varianceFor(item);
    return variance !== null && variance !== 0;
  }).length;
  const countableItems = state.items.length;
  const progress = countableItems ? Math.round((countedItems.length / countableItems) * 100) : 0;
  $("#items-stat").textContent = formatNumber(countableItems);
  $("#counted-stat").textContent = formatNumber(countedItems.length);
  $("#total-stat").textContent = formatNumber(countableItems);
  $("#variance-stat").textContent = formatNumber(varianceCount);
  $("#progress-percent").textContent = `${progress}%`;
  $("#progress-bar").style.width = `${progress}%`;
  $("#progress-caption").textContent = progress === 0 ? "Ready when you are" : progress === 100 ? "Count complete" : "Nice progress";
  $("#progress-total").textContent = `${countableItems} item${countableItems === 1 ? "" : "s"}`;
  $("#review-button").disabled = countedItems.length === 0 || !$("#location-select").value;
  $("#review-button").innerHTML = `Review ${countedItems.length ? `count (${countedItems.length})` : "count"} <span aria-hidden="true">→</span>`;
  $("#action-summary-title").textContent = countedItems.length
    ? `${countedItems.length} item${countedItems.length === 1 ? "" : "s"} counted${varianceCount ? ` · ${varianceCount} ${varianceCount === 1 ? "difference" : "differences"}` : " · no known differences"}`
    : "You're all set.";
  $("#action-summary-caption").textContent = countedItems.length
    ? "Review the count before creating your Zoho adjustment."
    : "Count any items you’ve physically checked.";
  $("#review-counted").textContent = String(countedItems.length);
  $("#review-variance").textContent = String(varianceCount);
  $("#clear-counts-button").disabled = countedItems.length === 0;
  $("#import-counts-button").disabled = !$("#location-select").value;
  $("#export-counts-button").disabled = !$("#location-select").value;
}

function filteredItems() {
  const term = state.search.trim().toLocaleLowerCase();
  if (!term) return state.items;
  return state.items.filter((item) =>
    `${item.name || ""} ${item.sku || ""} ${item.description || ""}`
      .toLocaleLowerCase()
      .includes(term),
  );
}

function varianceMarkup(item) {
  const counted = state.counted.get(String(item.item_id)) ?? "";
  if (counted === "") return '<span class="variance-value variance-neutral">—</span>';
  const variance = varianceFor(item);
  if (variance === null) {
    return '<span class="variance-value variance-neutral" title="Zoho did not provide stock for this location">Review</span>';
  }
  const tone = variance > 0 ? "variance-positive" : variance < 0 ? "variance-negative" : "variance-neutral";
  return `<span class="variance-value ${tone}">${variance > 0 ? "+" : ""}${formatNumber(variance)}</span>`;
}

function statusMarkup(item) {
  if (!state.counted.has(String(item.item_id))) {
    return '<span class="status-badge">Not counted</span>';
  }
  const variance = varianceFor(item);
  return variance !== null && variance !== 0
    ? '<span class="status-badge variance">Difference</span>'
    : '<span class="status-badge counted">Counted</span>';
}

function renderItems() {
  const filtered = filteredItems();
  itemsBody.innerHTML = "";

  if (!filtered.length) {
    $("#table-empty").classList.remove("hidden");
    $("#empty-title").textContent = state.items.length ? "No matching items" : "No inventory items";
    $("#empty-description").textContent = state.items.length
      ? "Try a different name or SKU."
      : "This organization doesn't have any active inventory items yet.";
  } else {
    $("#table-empty").classList.add("hidden");
    const rows = filtered.map((item) => {
      const itemId = String(item.item_id);
      const inZoho = getLocationStock(item);
      const counted = state.counted.get(itemId) ?? "";
      const accountLabel = item.purchase_account_name
        ? `COGS · ${item.purchase_account_name}`
        : "COGS account will be checked before posting";
      return `<tr data-item-id="${escapeHtml(itemId)}">
        <td><div class="item-cell"><span class="item-thumb" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm-8 4.5 8 4.6 8-4.6M12 12v9"/></svg></span><span><span class="item-name">${escapeHtml(item.name || "Untitled item")}</span><span class="item-description">${escapeHtml(item.description || item.item_type || "Inventory item")}</span><span class="item-account">${escapeHtml(accountLabel)}</span></span></div></td>
        <td class="sku-cell">${escapeHtml(item.sku || "—")}</td>
        <td><span class="stock-quantity${inZoho === null ? " unavailable" : ""}">${inZoho === null ? ($("#location-select").value ? "Not provided" : "Choose warehouse") : formatNumber(inZoho)}</span><span class="stock-unit">${escapeHtml(item.unit || "")}</span></td>
        <td><label class="sr-only" for="count-${escapeHtml(itemId)}">Physical count for ${escapeHtml(item.name || itemId)}</label><input class="count-input" id="count-${escapeHtml(itemId)}" type="number" min="0" step="any" inputmode="decimal" placeholder="${$("#location-select").value ? "Enter qty" : "Choose warehouse"}" value="${escapeHtml(counted)}" data-count-input="${escapeHtml(itemId)}" ${$("#location-select").value ? "" : "disabled"}></td>
        <td>${varianceMarkup(item)}</td><td>${statusMarkup(item)}</td>
      </tr>`;
    });
    itemsBody.innerHTML = rows.join("");
  }

  const shown = filtered.length;
  $("#table-summary").textContent = state.search
    ? `Showing ${shown} matching item${shown === 1 ? "" : "s"} · ${state.items.length} loaded`
    : `${shown} item${shown === 1 ? "" : "s"} loaded${state.hasMore ? " · more available" : ""}`;
  $("#load-more-button").classList.toggle("hidden", !state.hasMore);
  $("#load-more-button").disabled = state.loading;
  $("#load-more-button").textContent = state.loading ? "Loading…" : "Load more items ↓";
  updateStats();
}

async function loadItems({ append = false, preserveCounts = false } = {}) {
  const organizationId = $("#organization-select").value;
  if (!organizationId) return;
  state.loading = true;
  if (!append) {
    state.page = 1;
    state.items = [];
    if (!preserveCounts) state.counted.clear();
  }
  renderItems();
  try {
    const data = await api(`/api/items?organization_id=${encodeURIComponent(organizationId)}&page=${state.page}`);
    state.items = append ? [...state.items, ...data.items] : data.items;
    const pageContext = data.pageContext || {};
    state.hasMore = Boolean(pageContext.has_more_page);
    if (state.hasMore) state.page += 1;
  } catch (error) {
    showNotice(error.message, "error");
    state.hasMore = false;
  } finally {
    state.loading = false;
    renderItems();
  }
}

async function loadLocations() {
  const organizationId = $("#organization-select").value;
  const select = $("#location-select");
  state.locations = [];
  select.innerHTML = '<option value="">Select a warehouse…</option>';
  if (!organizationId) return;
  const data = await api(`/api/locations?organization_id=${encodeURIComponent(organizationId)}`);
  state.locations = (data.locations || []).filter((location) => location.status !== "inactive");
  select.innerHTML = '<option value="">Select a warehouse…</option>' + state.locations
    .map((location) => `<option value="${escapeHtml(location.location_id)}">${escapeHtml(location.location_name || "Unnamed location")}</option>`)
    .join("");
  if (state.locations.length === 1) {
    select.value = String(state.locations[0].location_id);
  }
}

async function loadOrganizations() {
  const data = await api("/api/organizations");
  state.organizations = data.organizations || [];
  const select = $("#organization-select");
  select.innerHTML = state.organizations
    .map((organization) => `<option value="${escapeHtml(organization.organization_id)}">${escapeHtml(organization.name || "Organization")}</option>`)
    .join("");
  if (!state.organizations.length) {
    throw new Error("No Zoho Inventory organizations were found for this account.");
  }
  await loadLocations();
  await loadItems();
}

async function fetchAllZohoItems() {
  const organizationId = $("#organization-select").value;
  if (!organizationId) throw new Error("Select a Zoho organization first.");
  const items = [];
  for (let page = 1; page <= 1000; page++) {
    const data = await api(
      `/api/items?organization_id=${encodeURIComponent(organizationId)}&page=${page}`,
    );
    items.push(...data.items);
    if (!data.pageContext?.has_more_page) return items;
  }
  throw new Error("Zoho returned more inventory pages than the app can load safely.");
}

function downloadCsv(filename, contents) {
  const url = URL.createObjectURL(new Blob([contents], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function exportItems() {
  const organizationId = $("#organization-select").value;
  const response = await fetch(
    `/api/items/export?organization_id=${encodeURIComponent(organizationId)}`,
    { headers: { "X-Stockcount-Request": "same-origin" } },
  );
  if (!response.ok) {
    let data = {};
    try {
      data = await response.json();
    } catch {
      throw new Error("Could not export the item catalog.");
    }
    throw new Error(data.error || "Could not export the item catalog.");
  }
  downloadCsv(`zoho-items-${today()}.csv`, await response.blob());
}

async function exportCountSheet() {
  const locationId = $("#location-select").value;
  if (!locationId) throw new Error("Select a warehouse before exporting a count sheet.");
  showNotice("Loading all Zoho inventory for the count sheet…", "warning");
  const items = await fetchAllZohoItems();
  const locationName = $("#location-select").selectedOptions[0]?.textContent || "";
  const headers = [
    "item_name",
    "location_id",
    "location_name",
    "system_quantity",
    "counted_qty",
  ];
  const rows = items.map((item) => {
    const stock = getLocationStock(item);
    return [
      item.name,
      locationId,
      locationName,
      stock ?? "",
      state.counted.get(String(item.item_id)) ?? "",
    ];
  });
  downloadCsv(`zoho-count-${today()}.csv`, stringifyCsv(headers, rows));
  showNotice(`Exported a count sheet for ${items.length} items at ${locationName}.`);
}

function showImportResults(title, summary, results) {
  $("#results-title").textContent = title;
  $("#results-summary").textContent = summary;
  $("#results-list").innerHTML = results.length
    ? results.map((result) => {
      const status = result.status === "updated" || result.status === "counted"
        ? "result-updated"
        : result.status === "error"
          ? "result-error"
          : "result-skipped";
      return `<div class="result-row"><strong>${escapeHtml(result.itemName || result.sku || result.itemId || `Row ${result.row}`)}</strong><span class="${status}">${escapeHtml(result.status)}</span><span class="${status}">${escapeHtml(result.message)}</span></div>`;
    }).join("")
    : '<div class="result-row"><strong>Complete</strong><span class="result-updated">done</span><span class="result-updated">No row-level issues.</span></div>';
  $("#results-dialog").showModal();
}

async function importCountFile(file) {
  if (file.size > 1_000_000) throw new Error("Count CSV must be no larger than 1 MB.");
  const { headers, rows } = parseCsv(await file.text(), 20_000);
  const nameColumn = headers.includes("item_name")
    ? "item_name"
    : headers.includes("name")
      ? "name"
      : null;
  if (!nameColumn) {
    throw new Error("Count CSV must include an item_name column (or a name column).");
  }
  const quantityColumns = ["counted_qty", "counted_quantity", "quantity", "qty"]
    .filter((header) => headers.includes(header));
  if (!quantityColumns.length) {
    throw new Error("Count CSV must include a counted_qty, counted_quantity, quantity, or qty column.");
  }
  if (quantityColumns.length > 1) {
    throw new Error("Use only one quantity column: counted_qty, counted_quantity, quantity, or qty.");
  }
  const quantityColumn = quantityColumns[0];
  const countRows = rows.filter((row) => row[quantityColumn] !== "");
  if (!countRows.length) throw new Error(`No values were found in the ${quantityColumn} column.`);
  if (countRows.length > 500) {
    throw new Error("Import up to 500 counted items at a time to keep one adjustment safe to post.");
  }

  const locationIds = [...new Set(
    countRows.map((row) => row.location_id).filter((value) => value),
  )];
  if (locationIds.length > 1) {
    throw new Error("Import one warehouse per count file.");
  }
  const selectedLocationId = $("#location-select").value;
  if (locationIds.length === 1 && selectedLocationId && locationIds[0] !== selectedLocationId) {
    throw new Error("The CSV warehouse does not match the selected warehouse. Select the matching warehouse and retry.");
  }

  const items = await fetchAllZohoItems();
  const itemsByName = indexItemsByName(items);

  const errors = [];
  const staged = new Map();
  for (const [index, row] of countRows.entries()) {
    const name = String(row[nameColumn] || "").trim();
    if (!name) {
      errors.push({ row: index + 2, itemName: "", status: "error", message: "Item name is required." });
      continue;
    }
    const match = matchUniqueItemName(itemsByName, name);
    if (match.status !== "matched") {
      errors.push({
        row: index + 2,
        itemName: name,
        status: "error",
        message: match.status === "ambiguous"
          ? "This item name is not unique in Zoho. No counts were imported."
          : "Item name was not found in the selected Zoho organization.",
      });
      continue;
    }
    const item = match.item;
    const quantity = Number(row[quantityColumn]);
    if (!Number.isFinite(quantity) || quantity < 0 || quantity > 1_000_000_000) {
      errors.push({ row: index + 2, itemName: item.name, status: "error", message: "Counted quantity must be a non-negative number." });
      continue;
    }
    const key = String(item.item_id);
    if (staged.has(key)) {
      errors.push({ row: index + 2, itemName: item.name, status: "error", message: "Item appears more than once in this count file." });
      continue;
    }
    staged.set(key, { item, quantity });
  }

  if (errors.length) {
    showImportResults(
      "Count import needs attention",
      `${errors.length} row issue${errors.length === 1 ? "" : "s"} found. No counts were imported.`,
      errors,
    );
    return;
  }

  const importedLocationId = locationIds[0];
  if (!selectedLocationId && importedLocationId) {
    const matchingLocation = state.locations.find(
      (location) => String(location.location_id) === importedLocationId,
    );
    if (!matchingLocation) throw new Error("The CSV warehouse is not available in the selected organization.");
    $("#location-select").value = importedLocationId;
  }
  if (!$("#location-select").value) {
    throw new Error("Select a warehouse or import a count sheet containing its location_id.");
  }
  if (selectedLocationId !== $("#location-select").value) state.counted.clear();

  state.items = items;
  state.hasMore = false;
  state.page = 1;
  for (const [itemId, entry] of staged) {
    state.counted.set(itemId, String(entry.quantity));
  }
  renderItems();
  showImportResults(
    "Counts imported",
    `${staged.size} item${staged.size === 1 ? "" : "s"} added to the count sheet. Review them before posting.`,
    [...staged.values()].map(({ item }) => ({
      itemName: item.name,
      status: "counted",
      message: "Counted quantity imported; not posted to Zoho yet.",
    })),
  );
}

async function initialize() {
  $("#today-label").textContent = new Intl.DateTimeFormat(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(new Date()).toUpperCase();
  $("#adjustment-date").value = today();
  const query = new URLSearchParams(location.search);
  if (query.has("connection")) {
    const result = query.get("connection");
    if (result === "success") showNotice("Your Zoho Inventory account is connected.");
    else if (result === "denied") showNotice("Zoho authorization was cancelled. Connect again whenever you're ready.", "warning");
    else showNotice("Zoho couldn't complete the connection. Check your OAuth settings and try again.", "error");
    history.replaceState({}, "", "/");
  }
  try {
    const status = await api("/api/status");
    if (status.accessRequired && !status.accessGranted) {
      $("#access-gate").classList.remove("hidden");
      $("#app-shell").classList.add("hidden");
      $("#access-password").focus();
      return;
    }
    $("#access-gate").classList.add("hidden");
    $("#app-shell").classList.remove("hidden");
    state.configured = status.configured;
    $("#connect-button").disabled = !status.configured;
    $("#setup-connect-button").disabled = !status.configured;
    $("#setup-hint").textContent = status.configured
      ? "You'll be redirected to Zoho to approve access."
      : "Add your OAuth credentials to .env, then restart the app.";
    if (status.connected) {
      setConnection(true);
      await loadOrganizations();
    } else {
      setConnection(false);
    }
  } catch (error) {
    setConnection(false);
    showNotice(error.message, "error");
  }
}

$("#access-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#access-password");
  const submit = $("#access-submit");
  const error = $("#access-error");
  error.classList.add("hidden");
  submit.disabled = true;
  try {
    await api("/api/access/login", {
      method: "POST",
      body: JSON.stringify({ password: input.value }),
    });
    input.value = "";
    await initialize();
  } catch (loginError) {
    error.textContent = loginError.message;
    error.classList.remove("hidden");
    input.select();
  } finally {
    submit.disabled = false;
  }
});

function beginOAuth() {
  if (state.configured) location.assign("/api/auth/start");
  else showNotice("Add ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET to .env, then restart the server.", "warning");
}

function openReview() {
  if (!$("#location-select").value) {
    showNotice("Select a warehouse before reviewing this count.", "warning");
    return;
  }
  const counted = state.items.filter((item) => state.counted.has(String(item.item_id)));
  $("#review-counted").textContent = String(counted.length);
  $("#review-variance").textContent = String(
    counted.filter((item) => {
      const variance = varianceFor(item);
      return variance !== null && variance !== 0;
    }).length,
  );
  $("#review-warehouse").textContent =
    $("#location-select").selectedOptions[0]?.textContent || "Selected warehouse";
  $("#adjustment-date").value = today();
  $("#review-dialog").showModal();
}

async function submitCount() {
  const organizationId = $("#organization-select").value;
  const counted = state.items
    .filter((item) => state.counted.has(String(item.item_id)))
    .map((item) => ({
      itemId: String(item.item_id),
      counted: Number(state.counted.get(String(item.item_id))),
    }));
  if (!counted.length) return;

  const button = $("#submit-count-button");
  button.disabled = true;
  button.textContent = "Verifying live stock…";
  try {
    const result = await api("/api/counts", {
      method: "POST",
      body: JSON.stringify({
        organizationId,
        locationId: $("#location-select").value,
        date: $("#adjustment-date").value,
        referenceNumber: $("#reference-number").value.trim(),
        counted,
      }),
    });
    $("#review-dialog").close();
    $("#success-message").textContent = result.unchanged
      ? result.message
      : `${result.message}${result.changedItems ? ` ${result.changedItems} item${result.changedItems === 1 ? "" : "s"} adjusted.` : ""}${result.adjustmentId ? ` Reference: ${result.adjustmentId}.` : ""}`;
    $("#success-dialog").showModal();
    state.counted.clear();
  } catch (error) {
    $("#review-dialog").close();
    showNotice(error.message, "error");
  } finally {
    button.disabled = false;
    button.innerHTML = 'Create adjustment <span aria-hidden="true">→</span>';
  }
}

itemsBody.addEventListener("input", (event) => {
  const input = event.target.closest("[data-count-input]");
  if (!input) return;
  const itemId = input.dataset.countInput;
  if (input.value === "") state.counted.delete(itemId);
  else if (Number.isFinite(Number(input.value)) && Number(input.value) >= 0) {
    state.counted.set(itemId, input.value);
  }
  const item = state.items.find((candidate) => String(candidate.item_id) === itemId);
  const row = input.closest("tr");
  if (item && row) {
    row.children[4].innerHTML = varianceMarkup(item);
    row.children[5].innerHTML = statusMarkup(item);
  }
  updateStats();
});

$("#connect-button").addEventListener("click", beginOAuth);
$("#setup-connect-button").addEventListener("click", beginOAuth);
$("#refresh-button").addEventListener("click", () => {
  if (state.connected) void loadItems();
  else void initialize();
});
$("#disconnect-button").addEventListener("click", async () => {
  try {
    await api("/api/auth/disconnect", { method: "POST" });
    state.items = [];
    state.counted.clear();
    setConnection(false);
    renderItems();
    showNotice("Your Zoho Inventory account has been disconnected.");
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#organization-select").addEventListener("change", async () => {
  try {
    await loadLocations();
    await loadItems();
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#location-select").addEventListener("change", () => {
  if (state.counted.size) {
    state.counted.clear();
    showNotice("Counts cleared because the warehouse changed. Enter the physical counts for the selected warehouse.", "warning");
  }
  renderItems();
});
$("#search-input").addEventListener("input", (event) => {
  state.search = event.target.value;
  renderItems();
});
$("#load-more-button").addEventListener("click", () => void loadItems({ append: true }));
$("#clear-counts-button").addEventListener("click", () => {
  state.counted.clear();
  renderItems();
});
$("#export-items-button").addEventListener("click", () => {
  void exportItems().catch((error) => showNotice(error.message, "error"));
});
$("#export-counts-button").addEventListener("click", () => {
  void exportCountSheet().catch((error) => showNotice(error.message, "error"));
});
$("#import-counts-button").addEventListener("click", () => $("#counts-file-input").click());
$("#counts-file-input").addEventListener("change", (event) => {
  const [file] = event.target.files || [];
  event.target.value = "";
  if (file) void importCountFile(file).catch((error) => showNotice(error.message, "error"));
});
$("#review-button").addEventListener("click", openReview);
$("#cancel-review-button").addEventListener("click", () => $("#review-dialog").close());
$("#submit-count-button").addEventListener("click", () => void submitCount());
$("#finish-button").addEventListener("click", () => {
  $("#success-dialog").close();
  $("#reference-number").value = "";
  void loadItems();
});
$("#close-results-button").addEventListener("click", () => $("#results-dialog").close());
$("#notice-close").addEventListener("click", hideNotice);
$("#history-link").addEventListener("click", (event) => {
  event.preventDefault();
  showNotice("Count history is coming soon. Completed adjustments are available in Zoho Inventory.", "warning");
});
document.addEventListener("keydown", (event) => {
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey &&
      !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) {
    event.preventDefault();
    $("#search-input").focus();
  }
});

void initialize();
