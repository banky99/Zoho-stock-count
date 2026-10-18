export function parseCsv(source, maxRows = 5000) {
  if (typeof source !== "string") {
    throw new Error("CSV content must be text.");
  }

  const text = source.replace(/^\uFEFF/, "");
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index++;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }

    if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ",") {
      record.push(field.trim());
      field = "";
    } else if (character === "\n" || character === "\r") {
      record.push(field.trim());
      field = "";
      if (record.some((value) => value !== "")) {
        records.push(record);
        if (records.length > maxRows + 1) {
          throw new Error(`CSV may contain no more than ${maxRows} data rows.`);
        }
      }
      record = [];
      if (character === "\r" && text[index + 1] === "\n") index++;
    } else {
      field += character;
    }
  }

  if (quoted) {
    throw new Error("CSV contains an unclosed quoted field.");
  }
  record.push(field.trim());
  if (record.some((value) => value !== "")) {
    records.push(record);
  }
  if (records.length > maxRows + 1) {
    throw new Error(`CSV may contain no more than ${maxRows} data rows.`);
  }
  if (!records.length) {
    throw new Error("CSV has no header row.");
  }

  const headers = records[0].map((header) => header.trim().toLowerCase());
  if (headers.some((header) => !header)) {
    throw new Error("CSV headers must not be empty.");
  }
  if (new Set(headers).size !== headers.length) {
    throw new Error("CSV contains duplicate column headers.");
  }

  const rows = records.slice(1).map((values, rowIndex) => {
    if (values.length !== headers.length) {
      throw new Error(`CSV row ${rowIndex + 2} has a different number of columns than the header.`);
    }
    return Object.fromEntries(headers.map((header, index) => [header, values[index]]));
  });

  return { headers, rows };
}

export function stringifyCsv(headers, rows) {
  const escape = (value) => {
    const valueText = value == null ? "" : String(value);
    const safeText = /^[\t\r ]*[=+\-@]/.test(valueText) ? `'${valueText}` : valueText;
    return /[",\r\n]/.test(safeText) ? `"${safeText.replace(/"/g, '""')}"` : safeText;
  };
  const lines = [headers, ...rows].map((row) => row.map(escape).join(","));
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export function indexItemsByName(items) {
  const index = new Map();
  for (const item of items) {
    const name = String(item.name || "").trim().toLocaleLowerCase();
    if (!name) continue;
    const matches = index.get(name) || [];
    matches.push(item);
    index.set(name, matches);
  }
  return index;
}

export function matchUniqueItemName(index, name) {
  const matches = index.get(String(name || "").trim().toLocaleLowerCase()) || [];
  if (matches.length === 1) return { status: "matched", item: matches[0] };
  return { status: matches.length ? "ambiguous" : "not_found" };
}
