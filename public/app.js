const state = {
  configured: false,
  authenticated: false,
  connected: false,
  user: null,
  sections: {},
  adminUsers: [],
  organizations: [],
  locations: [],
  issueItems: [],
  issueAccounts: [],
  issueAccountsOrganizationId: "",
  pendingIssue: null,
  issues: [],
};

const $ = (selector) => document.querySelector(selector);
let issueItemListId = 0;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

async function loadIssueItemStock(row, itemId, locationId) {
  const display = row.querySelector("[data-item-stock]");
  if (!itemId || !locationId) {
    display.textContent = itemId ? "Select a warehouse to check stock." : "Choose an item and warehouse.";
    return;
  }
  display.textContent = "Checking warehouse stock…";
  const query = new URLSearchParams({
    organization_id: $("#issue-organization-select").value,
    item_id: itemId,
    location_id: locationId,
  });
  try {
    const data = await api(`/api/item-stock?${query}`);
    if (
      row.querySelector("[data-issue-item]").value !== itemId ||
      $("#issue-location-select").value !== locationId
    ) return;
    display.textContent = data.quantity === null
      ? "Zoho did not provide stock for this warehouse."
      : `${formatNumber(data.quantity)} ${data.unit || "units"} available`;
  } catch (error) {
    if (
      row.querySelector("[data-issue-item]").value === itemId &&
      $("#issue-location-select").value === locationId
    ) {
      display.textContent = "Could not load warehouse stock.";
      showNotice(`Could not load warehouse stock: ${error.message}`, "error");
    }
  }
}

function today() {
  const now = new Date();
  const localDate = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return localDate.toISOString().slice(0, 10);
}

function formatNumber(value) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 }).format(value);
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
      "X-Inventory-Issue-Request": "same-origin",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const responseText = await response.text();
  let data;
  if (!responseText) {
    if (!response.ok) throw new Error(`Request failed (${response.status}).`);
    throw new Error("The server returned an empty response.");
  }
  try {
    data = JSON.parse(responseText);
  } catch {
    const snippet = responseText.replace(/\s+/g, " ").trim();
    const message = snippet.length > 300 ? `${snippet.slice(0, 300)}…` : snippet;
    throw new Error(`The server returned an unreadable response (${response.status}): ${message}`);
  }
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function setConnection(connected) {
  state.connected = connected;
  state.authenticated = Boolean(state.user);
  $("#connection-pill").classList.toggle("connected", connected);
  $("#connection-label").textContent = connected ? "Zoho connected" : "Not connected";
  $("#connect-button").classList.toggle("hidden", connected);
  $("#disconnect-button").classList.toggle("hidden", !connected);
  $("#setup-panel").classList.toggle("hidden", connected || !state.authenticated);
  $("#inventory-workspace").classList.toggle("hidden", !state.authenticated);
  if (state.user) {
    $("#account-name").textContent = state.user.displayName;
    $("#account-role").textContent = state.user.role;
    $("#account-avatar").textContent = state.user.displayName.slice(0, 2).toUpperCase();
    $("#admin-link").classList.toggle("hidden", state.user.role !== "admin");
    $("#issue-link").classList.toggle("hidden", !state.sections.inventoryIssue);
    $("#issue-history-link").classList.toggle("hidden", !state.sections.issueHistory);
    $("#approvals-link").classList.toggle("hidden", !state.sections.approvals);
    $("#reports-link").classList.toggle("hidden", !state.sections.reports);
  } else {
    $("#approvals-link").classList.add("hidden");
    $("#reports-link").classList.add("hidden");
    $("#admin-link").classList.add("hidden");
  }
}

function showWorkspace(workspace) {
  const views = {
    issue: ["issue-view", "issue-link", "Inventory issue"],
    history: ["issue-history-view", "issue-history-link", "Issue history"],
    approvals: ["approvals-view", "approvals-link", "Approvals"],
    reports: ["reports-view", "reports-link", "Issue reports"],
    admin: ["admin-view", "admin-link", "User access"],
  };
  const sectionForWorkspace = {
    issue: "inventoryIssue",
    history: "issueHistory",
    approvals: "approvals",
    reports: "reports",
  };
  const section = sectionForWorkspace[workspace];
  if (
    workspace !== "admin" &&
    state.user?.role !== "admin" &&
    !state.sections[section]
  ) {
    showNotice("This section is disabled for your role. Contact an administrator.", "warning");
    return false;
  }
  const [activeView, activeLink, title] = views[workspace] || views.issue;
  for (const [viewId] of Object.values(views)) {
    $(`#${viewId}`).classList.toggle("hidden", viewId !== activeView);
  }
  for (const [, linkId] of Object.values(views)) {
    const link = $(`#${linkId}`);
    link.classList.toggle("active", linkId === activeLink);
    link.toggleAttribute("aria-current", linkId === activeLink);
  }
  $(".breadcrumbs strong").textContent = title;
  $(".page-heading h1").innerHTML = `${escapeHtml(title)}<span class="heading-period">.</span>`;
  $(".heading-description").textContent = workspace === "issue"
    ? "Request inventory with independent approval and a traceable Zoho transaction."
    : "Review inventory issue requests, approvals, audit events, and consumption.";
  return true;
}

function defaultWorkspace() {
  if (state.user?.role === "admin" || state.sections.inventoryIssue) return "issue";
  if (state.sections.approvals) return "approvals";
  if (state.sections.issueHistory) return "history";
  if (state.sections.reports) return "reports";
  return "";
}

function issueItemLabel(item) {
  return `${item.name || "Untitled item"}${item.sku ? ` · ${item.sku}` : ""}`;
}

function renderIssueItemOptions(input) {
  const options = input.closest(".issue-item-picker").querySelector("[data-issue-item-options]");
  const term = input.value.trim().toLocaleLowerCase();
  const matches = state.issueItems
    .filter((item) =>
      `${item.name || ""} ${item.sku || ""} ${item.description || ""}`
        .toLocaleLowerCase()
        .includes(term),
    )
    .slice(0, 20);
  options.innerHTML = matches.length
    ? matches.map((item, index) => `<button class="issue-item-option" id="${options.id}-option-${index}" type="button" role="option" aria-selected="false" data-select-issue-item="${escapeHtml(item.item_id)}" data-option-index="${index}"><span>${escapeHtml(item.name || "Untitled item")}</span><small>${escapeHtml(item.sku || item.description || "")}</small></button>`).join("")
    : '<span class="issue-item-no-options">No matching items</span>';
  options.classList.remove("hidden");
  input.setAttribute("aria-expanded", "true");
  input.removeAttribute("aria-activedescendant");
  delete input.dataset.activeIndex;
}

function closeIssueItemOptions(input) {
  const options = input.closest(".issue-item-picker").querySelector("[data-issue-item-options]");
  options.classList.add("hidden");
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
  delete input.dataset.activeIndex;
}

function updateIssueAccount(row, itemId, selectedAccountId = "") {
  const item = state.issueItems.find(
    (candidate) => String(candidate.item_id) === itemId,
  );
  const select = row.querySelector("[data-expense-account]");
  select.innerHTML = `<option value="">Use item's default${item?.purchase_account_name ? ` · ${escapeHtml(item.purchase_account_name)}` : ""}</option>` +
    state.issueAccounts.map((account) => `<option value="${escapeHtml(account.account_id)}" data-account-name="${escapeHtml(account.account_name)}">${escapeHtml(account.account_name)} · ${escapeHtml(account.account_type === "cost_of_goods_sold" ? "COGS" : "Expense")}</option>`).join("");
  select.value = selectedAccountId;
  const defaultAccount = row.querySelector("[data-expense-account-default]");
  defaultAccount.textContent = item?.purchase_account_name
    ? `Item default: ${item.purchase_account_name}${item.purchase_account_id ? ` (${item.purchase_account_id})` : ""}`
    : "This item has no default COGS account.";
}

function addIssueLine() {
  const listId = `issue-item-options-${++issueItemListId}`;
  const row = document.createElement("div");
  row.className = "issue-line";
  row.innerHTML = `<div class="issue-line-header">
    <label class="issue-item-picker">Item
      <input data-issue-item-search type="search" required autocomplete="off" placeholder="Search item name or SKU" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${listId}">
      <input data-issue-item type="hidden">
      <div class="issue-item-options hidden" id="${listId}" data-issue-item-options role="listbox"></div>
    </label>
    <label>Quantity<input data-issue-quantity type="number" min="0.001" max="1000000000" step="any" inputmode="decimal" required></label>
    <button class="secondary-button remove-issue-line" type="button" data-remove-issue-line aria-label="Remove item line">×</button>
  </div>
  <div class="issue-line-details">
    <label>Warehouse on hand<small data-item-stock>Choose an item and warehouse.</small></label>
    <label>Expense account<select data-expense-account></select><small data-expense-account-default></small></label>
    <label>Lot / batch<select class="tracking-select" data-batch-select><option value="">Not batch allocated</option></select><span class="tracking-actions"><button class="secondary-button" type="button" data-load-tracking="batches">Load lots</button></span></label>
    <label>Serial numbers<select class="tracking-select" data-serial-select multiple aria-label="Select issued serial numbers"><option disabled>Load serial numbers first</option></select><span class="tracking-actions"><button class="secondary-button" type="button" data-load-tracking="serial-numbers">Load serials</button></span></label>
    <label>Bin / storage ID<input data-storage-id maxlength="100" placeholder="Optional Zoho bin ID"></label>
  </div>
  <p class="issue-line-hint">Each line can use one batch; add another line to split an issue across lots. Select one serial per whole unit. Bin IDs are optional unless your Zoho item requires bin tracking.</p>`;
  $("#issue-lines").append(row);
}

function selectedIssueLines() {
  return [...$("#issue-lines").querySelectorAll(".issue-line")].map((row) => {
    const quantity = Number(row.querySelector("[data-issue-quantity]").value);
    const batchId = row.querySelector("[data-batch-select]").value;
    return {
      itemId: row.querySelector("[data-issue-item]").value,
      quantity,
      adjustmentAccountId: row.querySelector("[data-expense-account]").value,
      adjustmentAccountName: row.querySelector("[data-expense-account]").selectedOptions[0]?.dataset.accountName || "",
      batches: batchId ? [{ batchId, quantity }] : [],
      serialNumbers: [...row.querySelector("[data-serial-select]").selectedOptions]
        .map((option) => option.value),
      storageId: row.querySelector("[data-storage-id]").value.trim(),
    };
  });
}

async function loadIssueAccounts(organizationId) {
  const data = await api(`/api/accounts?organization_id=${encodeURIComponent(organizationId)}`);
  state.issueAccounts = data.accounts || [];
  state.issueAccountsOrganizationId = organizationId;
  $("#issue-lines").querySelectorAll(".issue-line").forEach((row) => {
    const selectedAccountId = row.querySelector("[data-expense-account]").value;
    updateIssueAccount(row, row.querySelector("[data-issue-item]").value, selectedAccountId);
  });
}

async function prepareIssueForm() {
  const organizationId = $("#issue-organization-select").value;
  if (!organizationId) return;
  if (!state.issueItems.length) {
    state.issueItems = await fetchAllZohoItems();
  }
  if (state.issueAccountsOrganizationId !== organizationId) {
    try {
      await loadIssueAccounts(organizationId);
    } catch (error) {
      showNotice(`Could not load Zoho expense accounts: ${error.message}`, "error");
    }
  }
  if (!$("#issue-lines").children.length) addIssueLine();
}

async function encodeFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return {
    name: file.name,
    contentType: file.type || ({
      pdf: "application/pdf",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      txt: "text/plain",
      csv: "text/csv",
    }[file.name.split(".").pop().toLowerCase()] || ""),
    data: btoa(binary),
  };
}

async function issuePayload() {
  const files = [...$("#issue-attachments").files];
  if (files.length > 5 || files.some((file) => file.size > 4_000_000) ||
      files.reduce((total, file) => total + file.size, 0) > 7_000_000) {
    throw new Error("Attach up to five files, no larger than 4 MB each and 7 MB total.");
  }
  return {
    organizationId: $("#issue-organization-select").value,
    locationId: $("#issue-location-select").value,
    date: $("#issue-date").value,
    reason: $("#issue-reason").value.trim(),
    department: $("#issue-department").value.trim(),
    costCenter: $("#issue-cost-center").value.trim(),
    project: $("#issue-project").value.trim(),
    workOrder: $("#issue-work-order").value.trim(),
    referenceNumber: $("#issue-reference").value.trim(),
    documentReference: $("#issue-document").value.trim(),
    requestedFor: $("#issue-requested-for").value.trim(),
    notes: $("#issue-notes").value.trim(),
    lines: selectedIssueLines(),
    attachments: await Promise.all(files.map(encodeFile)),
  };
}

async function loadIssueTrackingOptions(button) {
  const row = button.closest(".issue-line");
  const itemId = row.querySelector("[data-issue-item]").value;
  const locationId = $("#issue-location-select").value;
  if (!itemId || !locationId) {
    showNotice("Select an item and warehouse before loading its tracking details.", "warning");
    return;
  }
  const kind = button.dataset.loadTracking;
  const query = new URLSearchParams({
    organization_id: $("#issue-organization-select").value,
    item_id: itemId,
    location_id: locationId,
    type: kind,
  });
  if (kind === "serial-numbers") {
    const batchId = row.querySelector("[data-batch-select]").value;
    if (batchId) query.set("batch_id", batchId);
  }
  button.disabled = true;
  button.textContent = "Loading…";
  try {
    const data = await api(`/api/item-tracking?${query}`);
    if (kind === "batches") {
      const select = row.querySelector("[data-batch-select]");
      select.innerHTML = '<option value="">Not batch allocated</option>' + (data.batches || [])
        .map((batch) => `<option value="${escapeHtml(batch.batch_id)}">${escapeHtml(batch.batch_number || batch.batch_id)} · ${formatNumber(Number(batch.balance_quantity) || 0)} available</option>`)
        .join("");
      if (!data.batches?.length) showNotice("Zoho returned no available lots for this item at the selected warehouse.", "warning");
    } else {
      const select = row.querySelector("[data-serial-select]");
      select.innerHTML = (data.serialNumbers || [])
        .map((serial) => `<option value="${escapeHtml(serial.serialnumber)}">${escapeHtml(serial.serialnumber)}</option>`)
        .join("");
      if (!data.serialNumbers?.length) showNotice("Zoho returned no available serial numbers for this item at the selected warehouse.", "warning");
      else showNotice("Select one serial number for each whole unit on this line.");
    }
  } catch (error) {
    showNotice(error.message, "error");
  } finally {
    button.disabled = false;
    button.textContent = kind === "batches" ? "Load lots" : "Load serials";
  }
}

async function loadLocations() {
  const organizationId = $("#issue-organization-select").value;
  const issueSelect = $("#issue-location-select");
  state.locations = [];
  issueSelect.innerHTML = '<option value="">Loading warehouses…</option>';
  if (!organizationId) {
    issueSelect.innerHTML = '<option value="">Select an organization first.</option>';
    return;
  }
  const data = await api(`/api/locations?organization_id=${encodeURIComponent(organizationId)}`);
  state.locations = data.locations.filter((location) => location.status !== "inactive");
  const placeholder = state.locations.length
    ? "Select a warehouse…"
    : "No active warehouses found.";
  const options = `<option value="">${placeholder}</option>` + state.locations
    .map((location) => `<option value="${escapeHtml(location.location_id)}">${escapeHtml(location.location_name || "Unnamed location")}</option>`)
    .join("");
  issueSelect.innerHTML = options;
  if (state.locations.length === 1) {
    issueSelect.value = String(state.locations[0].location_id);
  }
}

async function loadOrganizations() {
  const data = await api("/api/organizations");
  state.organizations = data.organizations || [];
  const options = state.organizations
    .map((organization) => `<option value="${escapeHtml(organization.organization_id)}">${escapeHtml(organization.name || "Organization")}</option>`)
    .join("");
  $("#issue-organization-select").innerHTML = options;
  if (!state.organizations.length) {
    throw new Error("No Zoho Inventory organizations were found for this account.");
  }
  await loadLocations();
}

async function fetchAllZohoItems() {
  const organizationId = $("#issue-organization-select").value;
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

async function initialize() {
  $("#today-label").textContent = new Intl.DateTimeFormat(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(new Date()).toUpperCase();
  $("#issue-date").value = today();
  const query = new URLSearchParams(location.search);
  if (query.has("connection")) {
    const result = query.get("connection");
    if (result === "success") showNotice("Your Zoho Inventory account is connected.");
    else if (result === "denied") showNotice("Zoho authorization was cancelled. Connect again whenever you're ready.", "warning");
    else showNotice("Zoho couldn't complete the connection. Check the server logs, OAuth redirect URI, and TOKEN_ENCRYPTION_KEY.", "error");
    history.replaceState({}, "", "/");
  }
  try {
    const status = await api("/api/status");
    if (!status.authenticated) {
      state.user = null;
      state.authenticated = false;
      $("#access-title").innerHTML = "Welcome back<span class=\"heading-period\">.</span>";
      $("#access-gate").classList.remove("hidden");
      $("#app-shell").classList.add("hidden");
      $("#access-email").focus();
      return;
    }
    $("#access-gate").classList.add("hidden");
    $("#app-shell").classList.remove("hidden");
    state.user = status.user;
    state.sections = status.sections || {};
    state.configured = status.configured;
    $("#connect-button").disabled = !status.configured;
    $("#setup-connect-button").disabled = !status.configured;
    $("#setup-hint").textContent = status.configured
      ? "You'll be redirected to Zoho to approve access."
      : "Add your OAuth credentials to .env, then restart the app.";
    if (status.connected) {
      setConnection(true);
      if (state.sections.inventoryIssue || state.user.role === "admin") {
        await loadOrganizations();
      }
    } else {
      setConnection(false);
    }
    const hashWorkspaces = {
      "#issue-view": "issue",
      "#issue-history-view": "history",
      "#approvals-view": "approvals",
      "#reports-view": "reports",
      "#admin-view": "admin",
    };
    const requestedWorkspace = hashWorkspaces[location.hash];
    const workspace = requestedWorkspace &&
      (requestedWorkspace === "admin"
        ? state.user.role === "admin"
        : state.user.role === "admin" || state.sections[({
          issue: "inventoryIssue",
          history: "issueHistory",
          approvals: "approvals",
          reports: "reports",
        })[requestedWorkspace]])
      ? requestedWorkspace
      : defaultWorkspace();
    if (!workspace) {
      showNotice("No app sections are enabled for your role. Contact an administrator.", "warning");
    } else if (showWorkspace(workspace)) {
      if (workspace === "history") await loadIssues();
      else if (workspace === "approvals") await loadApprovals();
      else if (workspace === "reports") {
        setReportDates();
        await loadReport();
      } else if (workspace === "admin") {
        await Promise.all([loadUsers(), loadAdminControls()]);
      } else if (workspace === "issue" && status.connected) {
        await prepareIssueForm();
      }
    }
  } catch (error) {
    setConnection(false);
    showNotice(error.message, "error");
  }
}

$("#access-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#access-password");
  const email = $("#access-email");
  const submit = $("#access-submit");
  const error = $("#access-error");
  error.classList.add("hidden");
  submit.disabled = true;
  try {
    await api("/api/login", {
      method: "POST",
      body: JSON.stringify({ email: email.value, password: input.value }),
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

async function openIssueReview(event) {
  event.preventDefault();
  const form = $("#issue-form");
  if (!form.reportValidity()) return;
  const lines = selectedIssueLines();
  if (!lines.length || lines.some((line) => !line.itemId || !Number.isFinite(line.quantity) || line.quantity <= 0)) {
    showNotice("Select an item and a positive quantity for every issue line.", "warning");
    return;
  }
  const missingAccount = lines.find((line) => {
    const item = state.issueItems.find(
      (candidate) => String(candidate.item_id) === line.itemId,
    );
    return !line.adjustmentAccountId && !item?.purchase_account_id;
  });
  if (missingAccount) {
    showNotice("Enter an expense account ID for every item without a configured purchase account.", "warning");
    return;
  }
  try {
    state.pendingIssue = await issuePayload();
  } catch (error) {
    showNotice(error.message, "warning");
    return;
  }
  const unitCount = lines.reduce((sum, line) => sum + line.quantity, 0);
  $("#issue-review-summary").textContent =
    `${lines.length} line${lines.length === 1 ? "" : "s"} · ${formatNumber(unitCount)} unit${unitCount === 1 ? "" : "s"} · ${state.pendingIssue.reason}. Requested by ${state.user.displayName}; it will be reviewed by a separate approver.`;
  $("#issue-review-warehouse").textContent =
    $("#issue-location-select").selectedOptions[0]?.textContent || "Selected warehouse";
  $("#issue-review-lines").innerHTML = lines.map((line) => {
    const item = state.issueItems.find(
      (candidate) => String(candidate.item_id) === line.itemId,
    );
    const accountName = line.adjustmentAccountName || item?.purchase_account_name || "Zoho account";
    const accountId = line.adjustmentAccountId || item?.purchase_account_id || "missing";
    const allocations = [
      line.batches.length ? `Batch: ${line.batches[0].batchId}` : "",
      line.serialNumbers.length ? `Serials: ${line.serialNumbers.join(", ")}` : "",
      line.storageId ? `Bin ID: ${line.storageId}` : "",
    ].filter(Boolean);
    const itemLabel = `${item?.name || line.itemId}${item?.sku ? ` · ${item.sku}` : ""}`;
    const quantity = `${formatNumber(line.quantity)}${item?.unit ? ` ${item.unit}` : ""}`;
    return `<div class="issue-review-line"><strong>${escapeHtml(itemLabel)} · ${escapeHtml(quantity)}</strong><span>${escapeHtml(accountName)} (${escapeHtml(accountId)})</span>${allocations.length ? `<small>${escapeHtml(allocations.join(" · "))}</small>` : ""}</div>`;
  }).join("");
  $("#issue-review-dialog").showModal();
}

async function submitIssue() {
  if (!state.pendingIssue) return;
  const button = $("#submit-issue-button");
  button.disabled = true;
  button.textContent = "Verifying live stock…";
  try {
    const result = await api("/api/issues", {
      method: "POST",
      body: JSON.stringify(state.pendingIssue),
    });
    $("#issue-review-dialog").close();
    showNotice(`${result.message} Request ${result.issueId}.`);
    state.pendingIssue = null;
    const organizationId = $("#issue-organization-select").value;
    const locationId = $("#issue-location-select").value;
    $("#issue-form").reset();
    $("#issue-organization-select").value = organizationId;
    $("#issue-location-select").value = locationId;
    $("#issue-date").value = today();
    $("#issue-lines").innerHTML = "";
    addIssueLine();
    $("#issue-attachments").value = "";
    try {
      await loadIssues();
    } catch (error) {
      showNotice(`Request ${result.issueId} was created, but the history refresh failed: ${error.message}`, "warning");
    }
  } catch (error) {
    $("#issue-review-dialog").close();
    showNotice(error.message, "error");
  } finally {
    button.disabled = false;
    button.innerHTML = 'Submit for approval <span aria-hidden="true">→</span>';
  }
}

function formatIssueDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? "—"
    : new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" }).format(date);
}

function renderIssueRows(bodyId, emptyId, issues) {
  const body = $(`#${bodyId}`);
  const canApprove = state.user.role === "admin" ||
    (state.user.role === "approver" && state.sections.approvals);
  const canIssue = state.user.role === "admin" ||
    (state.user.role === "storekeeper" && state.sections.inventoryIssue);
  body.innerHTML = issues.map((issue) => {
    const allocation = [
      issue.metadata?.department,
      issue.metadata?.project,
      issue.metadata?.workOrder,
    ].filter(Boolean).join(" · ") || "—";
    const actions = [`<button class="table-action" type="button" data-issue-action="view" data-issue-id="${escapeHtml(issue.id)}">View</button>`];
    if (issue.status === "pending_approval" && canApprove &&
        issue.created_by !== state.user.id &&
        (!issue.assigned_approver_id || issue.assigned_approver_id === state.user.id)) {
      actions.push(`<button class="table-action" type="button" data-issue-action="approve" data-issue-id="${escapeHtml(issue.id)}">Approve</button>`);
      actions.push(`<button class="table-action table-action-danger" type="button" data-issue-action="reject" data-issue-id="${escapeHtml(issue.id)}">Reject</button>`);
    }
    if (issue.status === "approved" && canIssue) {
      actions.push(`<button class="table-action" type="button" data-issue-action="issue" data-issue-id="${escapeHtml(issue.id)}">Issue stock</button>`);
    }
    if (["posting", "posting_failed"].includes(issue.status) && state.user.role === "admin") {
      actions.push(`<button class="table-action table-action-danger" type="button" data-issue-action="retry" data-issue-id="${escapeHtml(issue.id)}">Confirm no Zoho post & unlock</button>`);
    }
    return `<tr>
      <td>${escapeHtml(formatIssueDate(issue.created_at))}</td>
      <td>${escapeHtml(issue.reference_number || issue.id.slice(0, 8))}</td>
      <td>${escapeHtml(issue.requested_by || "—")}</td>
      <td>${escapeHtml(allocation)}</td>
      <td>${escapeHtml(issue.current_owner || "—")}</td>
      <td>${formatNumber(Number(issue.line_count) || 0)} lines · ${formatNumber(Number(issue.total_quantity) || 0)} units</td>
      <td><span class="issue-status status-${escapeHtml(issue.status)}">${escapeHtml(issue.status.replaceAll("_", " "))}</span></td>
      <td><div class="issue-row-actions">${actions.join("")}</div></td>
    </tr>`;
  }).join("");
  $(`#${emptyId}`).classList.toggle("hidden", issues.length > 0);
}

async function loadIssueHistory() {
  if (!state.sections.issueHistory && state.user.role !== "admin") return;
  const data = await api("/api/issues?limit=100");
  state.issues = data.issues;
  renderIssueRows("issue-history-body", "issue-history-empty", state.issues);
  $("#issue-history-caption").textContent =
    `${state.issues.length} most recent issue${state.issues.length === 1 ? "" : "s"}`;
}

async function loadApprovals() {
  if (!state.sections.approvals && state.user.role !== "admin") return;
  const [pending, approved] = await Promise.all([
    api("/api/issues?status=pending_approval&limit=100"),
    api("/api/issues?status=approved&limit=100"),
  ]);
  renderIssueRows("approvals-body", "approvals-empty", pending.issues);
  renderIssueRows("approved-body", "approved-empty", approved.issues);
  $("#approvals-caption").textContent =
    `${pending.issues.length} request${pending.issues.length === 1 ? "" : "s"} awaiting an independent decision.`;
  $("#approved-caption").textContent =
    `${approved.issues.length} approved issue${approved.issues.length === 1 ? "" : "s"} ready for storekeeper posting.`;
}

async function loadIssues() {
  await Promise.all([
    loadIssueHistory(),
    loadApprovals(),
  ]);
}

function renderReportTable(containerId, rows, nameKey, quantityLabel = "Quantity") {
  const container = $(`#${containerId}`);
  if (!rows.length) {
    container.innerHTML = '<p class="report-empty">No issued transactions in this period.</p>';
    return;
  }
  container.innerHTML = `<table><thead><tr><th>${escapeHtml(nameKey)}</th><th>${escapeHtml(quantityLabel)}</th><th>ISSUES</th></tr></thead><tbody>${rows.map((row) =>
    `<tr><td>${escapeHtml(row[nameKey === "Item" ? "item_name" : nameKey === "Requester" ? "requester" : nameKey.toLowerCase()])}</td><td>${formatNumber(Number(row.quantity) || 0)}</td><td>${formatNumber(Number(row.issue_count) || 0)}</td></tr>`,
  ).join("")}</tbody></table>`;
}

function setReportDates() {
  if (!$("#report-from").value) {
    $("#report-from").value = `${today().slice(0, 7)}-01`;
  }
  if (!$("#report-to").value) $("#report-to").value = today();
}

async function loadReport() {
  setReportDates();
  const from = $("#report-from").value;
  const to = $("#report-to").value;
  const query = new URLSearchParams({ from, to });
  const data = await api(`/api/reports/consumption?${query}`);
  $("#report-summary").innerHTML = `
    <article class="stat-card"><span class="stat-label">ISSUES POSTED</span><strong class="stat-value">${formatNumber(data.summary.issue_count)}</strong></article>
    <article class="stat-card"><span class="stat-label">ITEM LINES</span><strong class="stat-value">${formatNumber(data.summary.line_count)}</strong></article>
    <article class="stat-card"><span class="stat-label">UNITS ISSUED</span><strong class="stat-value">${formatNumber(data.summary.quantity_issued)}</strong></article>`;
  renderReportTable("report-departments", data.byDepartment, "department");
  renderReportTable("report-projects", data.byProject, "project");
  renderReportTable("report-items", data.byItem, "Item");
  renderReportTable("report-requesters", data.byRequester, "Requester");
  renderReportTable("report-monthly", data.byMonth.map((row) => ({
    ...row,
    month: row.month,
  })), "month");
}

async function loadUsers() {
  const { users } = await api("/api/admin/users");
  state.adminUsers = users;
  $("#users-caption").textContent = `${users.length} account${users.length === 1 ? "" : "s"}`;
  $("#users-body").innerHTML = users.map((user) => {
    const isSelf = user.id === state.user.id;
    return `<tr data-user-id="${escapeHtml(user.id)}">
      <td>${escapeHtml(user.display_name)}</td><td>${escapeHtml(user.email)}</td>
      <td><select data-user-role aria-label="Role for ${escapeHtml(user.email)}" ${isSelf ? "disabled" : ""}>
        ${["requester", "approver", "storekeeper", "admin"].map((role) =>
    `<option value="${role}" ${role === user.role ? "selected" : ""}>${role}</option>`,
  ).join("")}</select></td>
      <td><label class="user-active-toggle"><input data-user-active type="checkbox" ${user.active ? "checked" : ""} ${isSelf ? "disabled" : ""}> ${user.active ? "Active" : "Disabled"}</label></td>
      <td>${isSelf ? "Current account" : `<input data-user-password type="password" minlength="14" maxlength="128" placeholder="Optional reset" aria-label="New password for ${escapeHtml(user.email)}"><button class="table-action" type="button" data-save-user>Save</button>`}</td>
    </tr>`;
  }).join("");
  renderRoutingApproverOptions();
}

function renderRoutingApproverOptions() {
  const select = $("#routing-approver");
  const currentValue = select.value;
  const approvers = state.adminUsers.filter(
    (user) => user.role === "approver" && user.active,
  );
  select.innerHTML = '<option value="">Choose approver</option>' + approvers
    .map((user) => `<option value="${escapeHtml(user.id)}">${escapeHtml(user.display_name)} · ${escapeHtml(user.email)}</option>`)
    .join("");
  if (approvers.some((user) => user.id === currentValue)) select.value = currentValue;
}

async function loadAdminControls() {
  const [access, routing] = await Promise.all([
    api("/api/admin/section-access"),
    api("/api/admin/approval-routing"),
  ]);
  const roles = ["requester", "approver", "storekeeper"];
  const sections = Object.entries(access.sections);
  $("#section-access-head").innerHTML =
    `<tr><th>ROLE</th>${sections.map(([, label]) => `<th>${escapeHtml(label)}</th>`).join("")}</tr>`;
  $("#section-access-body").innerHTML = roles.map((role) =>
    `<tr><th>${escapeHtml(role)}</th>${sections.map(([key]) =>
      `<td><input type="checkbox" data-section-role="${role}" data-section-key="${key}" aria-label="${escapeHtml(role)}: ${escapeHtml(access.sections[key])}" ${access.settings[role][key] ? "checked" : ""}></td>`,
    ).join("")}</tr>`,
  ).join("");
  renderRoutingApproverOptions();
  $("#routing-rules-body").innerHTML = routing.rules.map((rule) =>
    `<tr><td>${escapeHtml(rule.match_type === "cost_center" ? "Cost center" : "Department")}</td><td>${escapeHtml(rule.match_value)}</td><td>${escapeHtml(rule.approver_name)}${rule.approver_active ? "" : " (inactive)"}</td><td><button class="table-action table-action-danger" type="button" data-delete-routing="${escapeHtml(rule.id)}">Remove</button></td></tr>`,
  ).join("");
  $("#routing-rules-empty").classList.toggle("hidden", routing.rules.length > 0);
}

async function showIssueDetails(issueId) {
  const { issue } = await api(`/api/issues/${encodeURIComponent(issueId)}`);
  const metadata = issue.metadata || {};
  const details = [
    ["Status", issue.status.replaceAll("_", " ")],
    ["Requested by", issue.requested_by],
    ["Current owner", issue.current_owner],
    ["Assigned approver", issue.assigned_approver],
    ["Approved by", issue.approved_by],
    ["Issued by", issue.issued_by],
    ["Requested for", metadata.requestedFor],
    ["Received by", metadata.receivedBy],
    ["Department / cost center", [metadata.department, metadata.costCenter].filter(Boolean).join(" / ")],
    ["Project / work order", [metadata.project, metadata.workOrder].filter(Boolean).join(" / ")],
    ["Reason", issue.reason],
    ["Reference / document", [issue.reference_number, metadata.documentReference].filter(Boolean).join(" · ")],
    ["Zoho adjustment", issue.external_adjustment_id],
    ["Notes", metadata.notes],
    ["Rejection reason", issue.rejection_reason],
    ["Posting error", issue.posting_error],
  ].filter(([, value]) => value);
  const attachments = issue.attachments.length
    ? `<h3>Documents</h3><ul>${issue.attachments.map((file) =>
    `<li><a href="/api/issues/${encodeURIComponent(issue.id)}/attachments/${encodeURIComponent(file.id)}" data-attachment-link="${escapeHtml(issue.id)}" data-attachment-id="${escapeHtml(file.id)}">${escapeHtml(file.original_name)}</a> (${Math.ceil(file.size_bytes / 1024)} KB)</li>`,
  ).join("")}</ul>`
    : "";
  const lines = `<h3>Items</h3><ul>${issue.lines.map((line) =>
    `<li>${escapeHtml(line.item_name)}${line.item_sku ? ` · ${escapeHtml(line.item_sku)}` : ""} · ${formatNumber(Number(line.quantity))}${line.unit ? ` ${escapeHtml(line.unit)}` : ""} · ${escapeHtml(line.adjustment_account_name || line.adjustment_account_id)}</li>`,
  ).join("")}</ul>`;
  const audit = `<h3>Audit trail</h3><ol class="audit-events">${issue.events.map((event) =>
    `<li><strong>${escapeHtml(event.action.replaceAll("_", " "))}</strong> · ${escapeHtml(event.actor)} · ${escapeHtml(formatIssueDate(event.created_at))}${event.details?.reason ? ` — ${escapeHtml(event.details.reason)}` : ""}</li>`,
  ).join("")}</ol>`;
  $("#issue-detail-content").innerHTML = `<dl class="issue-detail-list">${details.map(([label, value]) =>
    `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`,
  ).join("")}</dl>${lines}${attachments}${audit}`;
  $("#issue-detail-dialog").showModal();
}

async function performIssueAction(button) {
  const { issueAction: action, issueId } = button.dataset;
  if (action === "view") {
    await showIssueDetails(issueId);
    return;
  }
  let suffix = action;
  let body;
  if (action === "approve" && !confirm("Approve this inventory issue request?")) return;
  if (action === "reject") {
    const reason = prompt("Reason for rejecting this request:");
    if (!reason?.trim()) return;
    body = { reason: reason.trim() };
  }
  if (action === "issue") {
    const receivedBy = prompt("Who is receiving the stock?");
    if (!receivedBy?.trim()) return;
    body = { receivedBy: receivedBy.trim() };
    if (!confirm("Post this approved issue to Zoho and deduct stock now?")) return;
  }
  if (action === "retry" && !confirm("First confirm in Zoho that no adjustment exists for this issue. Unlock it for another posting attempt?")) return;
  button.disabled = true;
  try {
    const result = await api(`/api/issues/${encodeURIComponent(issueId)}/${suffix}`, {
      method: "POST",
      ...(["approve", "reject", "issue"].includes(action) ? { body: JSON.stringify(body || {}) } : {}),
    });
    showNotice(result.message || `Issue ${result.status.replaceAll("_", " ")}.`);
    try {
      await loadIssues();
    } catch (error) {
      showNotice(`The issue action completed, but the history refresh failed: ${error.message}`, "warning");
    }
  } catch (error) {
    showNotice(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

$("#connect-button").addEventListener("click", beginOAuth);
$("#setup-connect-button").addEventListener("click", beginOAuth);
$("#refresh-button").addEventListener("click", () => {
  if (state.connected) {
    state.issueItems = [];
    void prepareIssueForm();
  }
  else void initialize();
});
$("#disconnect-button").addEventListener("click", async () => {
  try {
    await api("/api/auth/disconnect", { method: "POST" });
    state.issueItems = [];
    setConnection(false);
    showNotice("Your Zoho Inventory account has been disconnected.");
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#issue-organization-select").addEventListener("change", async () => {
  state.issueItems = [];
  state.issueAccounts = [];
  state.issueAccountsOrganizationId = "";
  $("#issue-lines").innerHTML = "";
  try {
    await loadLocations();
    if (!$("#issue-view").classList.contains("hidden")) {
      await prepareIssueForm();
    }
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#issue-location-select").addEventListener("change", () => {
  $("#issue-lines").querySelectorAll(".issue-line").forEach((row) => {
    row.querySelector("[data-batch-select]").innerHTML = '<option value="">Not batch allocated</option>';
    row.querySelector("[data-serial-select]").innerHTML = '<option disabled>Load serial numbers first</option>';
    void loadIssueItemStock(
      row,
      row.querySelector("[data-issue-item]").value,
      $("#issue-location-select").value,
    );
  });
});
$("#issue-link").addEventListener("click", async (event) => {
  event.preventDefault();
  showWorkspace("issue");
  try {
    await prepareIssueForm();
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#add-issue-line").addEventListener("click", addIssueLine);
$("#issue-lines").addEventListener("click", (event) => {
  const itemOption = event.target.closest("[data-select-issue-item]");
  if (itemOption) {
    const row = itemOption.closest(".issue-line");
    const item = state.issueItems.find(
      (candidate) => String(candidate.item_id) === itemOption.dataset.selectIssueItem,
    );
    if (!item) return;
    const input = row.querySelector("[data-issue-item-search]");
    input.value = issueItemLabel(item);
    input.dataset.selectedLabel = input.value;
    input.setCustomValidity("");
    row.querySelector("[data-issue-item]").value = String(item.item_id);
    closeIssueItemOptions(input);
    updateIssueAccount(row, String(item.item_id));
    void loadIssueItemStock(row, String(item.item_id), $("#issue-location-select").value);
    row.querySelector("[data-batch-select]").innerHTML = '<option value="">Not batch allocated</option>';
    row.querySelector("[data-serial-select]").innerHTML = '<option disabled>Load serial numbers first</option>';
    return;
  }
  const removeButton = event.target.closest("[data-remove-issue-line]");
  if (removeButton) {
    removeButton.closest(".issue-line").remove();
    return;
  }
  const trackingButton = event.target.closest("[data-load-tracking]");
  if (trackingButton) void loadIssueTrackingOptions(trackingButton);
});
$("#issue-lines").addEventListener("focusin", (event) => {
  const input = event.target.closest("[data-issue-item-search]");
  if (input) renderIssueItemOptions(input);
});
$("#issue-lines").addEventListener("focusout", (event) => {
  const input = event.target.closest("[data-issue-item-search]");
  if (!input) return;
  setTimeout(() => {
    if (!input.closest(".issue-line").contains(document.activeElement)) {
      closeIssueItemOptions(input);
    }
  }, 0);
});
$("#issue-lines").addEventListener("input", (event) => {
  const input = event.target.closest("[data-issue-item-search]");
  if (!input) return;
  const row = input.closest(".issue-line");
  if (input.value !== input.dataset.selectedLabel) {
    row.querySelector("[data-issue-item]").value = "";
    delete input.dataset.selectedLabel;
    input.setCustomValidity("Choose an item from the matching suggestions.");
    updateIssueAccount(row, "");
    row.querySelector("[data-item-stock]").textContent = "Choose an item and warehouse.";
    row.querySelector("[data-batch-select]").innerHTML = '<option value="">Not batch allocated</option>';
    row.querySelector("[data-serial-select]").innerHTML = '<option disabled>Load serial numbers first</option>';
  }
  renderIssueItemOptions(input);
});
$("#issue-lines").addEventListener("keydown", (event) => {
  const input = event.target.closest("[data-issue-item-search]");
  if (!input) return;
  const options = input.closest(".issue-item-picker").querySelectorAll("[data-select-issue-item]");
  if (event.key === "Escape") {
    closeIssueItemOptions(input);
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const current = Number(input.dataset.activeIndex ?? (event.key === "ArrowDown" ? -1 : options.length));
    const next = Math.max(0, Math.min(options.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
    if (options.length) {
      input.dataset.activeIndex = String(next);
      input.setAttribute("aria-activedescendant", options[next].id);
      options.forEach((option, index) => option.setAttribute("aria-selected", String(index === next)));
    }
    return;
  }
  if (event.key === "Enter" && input.dataset.activeIndex != null) {
    event.preventDefault();
    options[Number(input.dataset.activeIndex)]?.click();
  }
});
$("#issue-lines").addEventListener("change", (event) => {
  const batchSelect = event.target.closest("[data-batch-select]");
  if (batchSelect) {
    batchSelect.closest(".issue-line").querySelector("[data-serial-select]").innerHTML =
      '<option disabled>Load serial numbers first</option>';
    return;
  }
});
$("#issue-form").addEventListener("submit", (event) => void openIssueReview(event));
$("#cancel-issue-review").addEventListener("click", () => $("#issue-review-dialog").close());
$("#submit-issue-button").addEventListener("click", () => void submitIssue());
$("#issue-history-link").addEventListener("click", (event) => {
  event.preventDefault();
  showWorkspace("history");
  void loadIssues().catch((error) => showNotice(error.message, "error"));
});
$("#approvals-link").addEventListener("click", (event) => {
  event.preventDefault();
  showWorkspace("approvals");
  void loadApprovals().catch((error) => showNotice(error.message, "error"));
});
$("#reports-link").addEventListener("click", (event) => {
  event.preventDefault();
  showWorkspace("reports");
  setReportDates();
  void loadReport().catch((error) => showNotice(error.message, "error"));
});
$("#admin-link").addEventListener("click", (event) => {
  event.preventDefault();
  showWorkspace("admin");
  void Promise.all([loadUsers(), loadAdminControls()]).catch((error) => showNotice(error.message, "error"));
});
$("#section-access-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const settings = {};
  for (const role of ["requester", "approver", "storekeeper"]) {
    settings[role] = {};
    for (const input of $("#section-access-body").querySelectorAll(`[data-section-role="${role}"]`)) {
      settings[role][input.dataset.sectionKey] = input.checked;
    }
  }
  try {
    await api("/api/admin/section-access", {
      method: "PUT",
      body: JSON.stringify({ settings }),
    });
    showNotice("Role section access saved. Changes apply to the next page or API request.");
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#routing-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await api("/api/admin/approval-routing", {
      method: "POST",
      body: JSON.stringify({
        matchType: $("#routing-type").value,
        matchValue: $("#routing-value").value.trim(),
        approverId: $("#routing-approver").value,
      }),
    });
    $("#routing-value").value = "";
    $("#routing-approver").value = "";
    await loadAdminControls();
    showNotice("Approval routing saved.");
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#routing-rules-body").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-delete-routing]");
  if (!button) return;
  button.disabled = true;
  try {
    await api(`/api/admin/approval-routing/${encodeURIComponent(button.dataset.deleteRouting)}`, {
      method: "DELETE",
    });
    await loadAdminControls();
    showNotice("Approval routing removed.");
  } catch (error) {
    showNotice(error.message, "error");
    button.disabled = false;
  }
});
for (const bodyId of ["issue-history-body", "approvals-body", "approved-body"]) {
  $(`#${bodyId}`).addEventListener("click", (event) => {
    const button = event.target.closest("[data-issue-action]");
    if (button) void performIssueAction(button);
  });
}
$("#refresh-issues-button").addEventListener("click", () => void loadIssues().catch((error) => showNotice(error.message, "error")));
$("#refresh-approvals-button").addEventListener("click", () => void loadApprovals().catch((error) => showNotice(error.message, "error")));
$("#load-report-button").addEventListener("click", () => void loadReport().catch((error) => showNotice(error.message, "error")));
$("#refresh-users-button").addEventListener("click", () =>
  void Promise.all([loadUsers(), loadAdminControls()]).catch((error) => showNotice(error.message, "error")),
);
$("#create-user-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api("/api/admin/users", {
      method: "POST",
      body: JSON.stringify({
        displayName: $("#new-user-name").value.trim(),
        email: $("#new-user-email").value.trim(),
        role: $("#new-user-role").value,
        password: $("#new-user-password").value,
      }),
    });
    form.reset();
    showNotice("User account created. Share the temporary password securely.");
    try {
      await Promise.all([loadUsers(), loadAdminControls()]);
    } catch (error) {
      showNotice(`The account was created, but the account list refresh failed: ${error.message}`, "warning");
    }
  } catch (error) {
    showNotice(error.message, "error");
  } finally {
    button.disabled = false;
  }
});
$("#users-body").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-save-user]");
  if (!button) return;
  const row = button.closest("[data-user-id]");
  const password = row.querySelector("[data-user-password]").value;
  button.disabled = true;
  try {
    await api(`/api/admin/users/${encodeURIComponent(row.dataset.userId)}`, {
      method: "PATCH",
      body: JSON.stringify({
        role: row.querySelector("[data-user-role]").value,
        active: row.querySelector("[data-user-active]").checked,
        ...(password ? { password } : {}),
      }),
    });
    showNotice("User access updated.");
    try {
      await Promise.all([loadUsers(), loadAdminControls()]);
    } catch (error) {
      showNotice(`Access was updated, but the account list refresh failed: ${error.message}`, "warning");
    }
  } catch (error) {
    showNotice(error.message, "error");
  } finally {
    button.disabled = false;
  }
});
$("#password-change-button").addEventListener("click", () => $("#password-dialog").showModal());
$("#cancel-password-button").addEventListener("click", () => $("#password-dialog").close());
$("#password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api("/api/account/password", {
      method: "POST",
      body: JSON.stringify({
        currentPassword: $("#current-password").value,
        newPassword: $("#new-password").value,
      }),
    });
    $("#password-dialog").close();
    form.reset();
    state.user = null;
    state.authenticated = false;
    $("#app-shell").classList.add("hidden");
    $("#access-gate").classList.remove("hidden");
    $("#access-password").value = "";
    $("#access-email").focus();
    showNotice("Password updated. Sign in with your new password.");
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#logout-button").addEventListener("click", async () => {
  try {
    await api("/api/logout", { method: "POST" });
    state.user = null;
    state.authenticated = false;
    state.connected = false;
    state.issueItems = [];
    setConnection(false);
    $("#app-shell").classList.add("hidden");
    $("#access-gate").classList.remove("hidden");
    $("#access-password").value = "";
    $("#access-email").focus();
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#close-issue-detail").addEventListener("click", () => $("#issue-detail-dialog").close());
$("#issue-detail-content").addEventListener("click", async (event) => {
  const link = event.target.closest("[data-attachment-link]");
  if (!link) return;
  event.preventDefault();
  try {
    const response = await fetch(link.href, {
      headers: { "X-Inventory-Issue-Request": "same-origin" },
    });
    if (!response.ok) {
      let data = {};
      try { data = await response.json(); } catch {}
      throw new Error(data.error || "Could not download the attachment.");
    }
    const objectUrl = URL.createObjectURL(await response.blob());
    const download = document.createElement("a");
    download.href = objectUrl;
    download.download = link.textContent;
    download.click();
    URL.revokeObjectURL(objectUrl);
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("#notice-close").addEventListener("click", hideNotice);
void initialize();
