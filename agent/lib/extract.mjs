// Readers for the source workbooks the data agent understands.
// Each reader takes the rows of one worksheet and returns plain data plus the
// problems it met. Nothing here knows about real projects: names, paths and
// the mapping to PMIS project codes live in the private config file.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import ExcelJS from "exceljs";

/** Compare labels without caring about case, spaces or punctuation. */
export const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const pad = (n) => String(n).padStart(2, "0");

/** Flatten an Excel cell to a Date, number, string or null (formula results included). */
function plain(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === "object") {
    if ("result" in v) return plain(v.result);
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("").trim() || null;
    if ("text" in v) return plain(v.text);
    return null; // errors and formulas that were never calculated
  }
  if (typeof v === "string") return v.replace(/\s+/g, " ").trim() || null;
  return v;
}

/** Read one workbook: its bytes' hash, last-modified time and every sheet as rows of plain values. */
export async function readWorkbook(file) {
  const [bytes, info] = await Promise.all([readFile(file), stat(file)]);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes);
  const sheets = new Map();
  for (const ws of wb.worksheets) {
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (row, n) => {
      const cells = [];
      row.eachCell({ includeEmpty: false }, (cell, c) => { cells[c - 1] = plain(cell.value); });
      for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = null;
      if (cells.some((c) => c !== null)) rows.push({ n, cells });
    });
    sheets.set(ws.name, rows);
  }
  return { hash: createHash("sha256").update(bytes).digest("hex"), modified: info.mtime, sheets };
}

/** A sheet by name, forgiving about stray spaces and case. */
export function sheetOf(book, name) {
  for (const [k, rows] of book.sheets) if (norm(k) === norm(name)) return rows;
  return null;
}

/** 'YYYY-MM' from a date cell, 'YYYY-MM[-DD]' text, or text such as 'July 2026 (Half Month)'. */
export function monthKey(v) {
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}`;
  if (typeof v !== "string") return null;
  const iso = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/.exec(v.trim());
  if (iso) return `${iso[1]}-${pad(Number(iso[2]))}`;
  const named = /^([A-Za-z]{3,9})\.?\s+(\d{4})\b/.exec(v.trim());
  if (!named) return null;
  const m = MONTHS.indexOf(named[1].slice(0, 3).toLowerCase());
  return m === -1 ? null : `${named[2]}-${pad(m + 1)}`;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === "string" ? v : v === null || v === undefined || v instanceof Date ? null : String(v));
const colOf = (cells, re) => cells.findIndex((c) => typeof c === "string" && re.test(c));

/**
 * Lab "Project Fund Report" sheet:
 *   "1. Summary of Project Funds"  — donor, project, opening balance, received, expenses, closing balance
 *   "3. Expenses – Monthly"        — donor, project, one column per month
 * Returns one entry per project line with its monthly expenses.
 */
export function readFundReport(rows) {
  const problems = [];
  const at = (re) => rows.findIndex((r) => typeof r.cells[0] === "string" && re.test(r.cells[0]));
  const isEnd = (r, col) => /^total\b/i.test(str(r.cells[0]) ?? "") || /^total\b/i.test(str(r.cells[col]) ?? "");

  const lines = new Map(); // normalised label → line
  const line = (label, donor) => {
    const k = norm(label);
    if (!lines.has(k)) lines.set(k, { label, donor: donor ?? null, opening: null, received: null, expenses: null, closing: null, monthly: {}, row: null });
    return lines.get(k);
  };

  const s1 = at(/^1\.\s*summary of project funds/i);
  if (s1 === -1) problems.push("The section “1. Summary of Project Funds” was not found.");
  else {
    const head = rows[s1 + 1]?.cells ?? [];
    const cProject = colOf(head, /project name/i), cDonor = colOf(head, /donor/i);
    const cOpen = colOf(head, /opening balance/i), cRecv = colOf(head, /grants received/i), cExp = colOf(head, /^expenses/i), cClose = colOf(head, /closing balance/i);
    if (cProject === -1) problems.push("The summary section has no “Project Name / Description” column.");
    else for (const r of rows.slice(s1 + 2)) {
      if (isEnd(r, cProject)) break;
      const label = str(r.cells[cProject]);
      if (!label) continue;
      const l = line(label, str(r.cells[cDonor]));
      l.row = r.n;
      l.opening = num(r.cells[cOpen]); l.received = num(r.cells[cRecv]); l.expenses = num(r.cells[cExp]); l.closing = num(r.cells[cClose]);
    }
  }

  let months = [];
  const s3 = at(/^3\.\s*expenses/i);
  if (s3 === -1) problems.push("The section “3. Expenses – Monthly” was not found.");
  else {
    const head = rows[s3 + 1]?.cells ?? [];
    const cProject = colOf(head, /project name/i);
    const cols = head.map((c, i) => ({ i, month: c instanceof Date || typeof c === "string" ? monthKey(c) : null })).filter((c) => c.month);
    months = cols.map((c) => c.month);
    if (cProject === -1 || cols.length === 0) problems.push("The monthly expenses section has no project column or no month columns.");
    else for (const r of rows.slice(s3 + 2)) {
      if (isEnd(r, cProject)) break;
      const label = str(r.cells[cProject]);
      if (!label) continue;
      const l = line(label, str(r.cells[colOf(head, /donor/i)]));
      l.row ??= r.n;
      for (const c of cols) { const v = num(r.cells[c.i]); if (v !== null) l.monthly[c.month] = round2((l.monthly[c.month] ?? 0) + v); }
    }
  }

  const all = [...lines.values()];
  // The books are posted up to the last month in which any project shows an expense.
  const postedThrough = months.filter((m) => all.some((l) => (l.monthly[m] ?? 0) !== 0)).sort().pop() ?? null;
  return { lines: all, months, postedThrough, problems };
}

/** Contract register: a "Project Code" column and a "Contract Amount" column. */
export function readContractList(rows) {
  const h = rows.findIndex((r) => colOf(r.cells, /^project code$/i) !== -1 && colOf(r.cells, /contract amount/i) !== -1);
  if (h === -1) return { contracts: [], problems: ["No row with the headings “Project Code” and “Contract Amount” was found."] };
  const head = rows[h].cells;
  const cCode = colOf(head, /^project code$/i), cAmount = colOf(head, /contract amount/i), cType = colOf(head, /fund type/i);
  const contracts = [];
  for (const r of rows.slice(h + 1)) {
    const code = str(r.cells[cCode]), amount = num(r.cells[cAmount]);
    if (!code || amount === null) continue;
    contracts.push({ code, amount: round2(amount), fundType: str(r.cells[cType]), row: r.n });
  }
  return { contracts, problems: [] };
}

/**
 * Staff plan: one row per month per project, one column per person, the cell
 * holding that person's cost charged to that project in that month.
 * Optionally a second sheet lists each person's position (rolesRows).
 */
export function readStaffPlan(rows, rolesRows) {
  const h = rows.findIndex((r) => colOf(r.cells, /^project code$/i) !== -1 && colOf(r.cells, /month/i) !== -1);
  if (h === -1) return { cells: [], people: [], roles: {}, problems: ["No row with the headings “Month” and “Project Code” was found."] };
  const head = rows[h].cells;
  const cProject = colOf(head, /^project code$/i), cMonth = colOf(head, /month/i);
  const people = head.map((c, i) => ({ i, name: str(c) })).filter((p) => p.i > cProject && p.name && !/^total$/i.test(p.name));
  const cells = [];
  for (const r of rows.slice(h + 1)) {
    const project = str(r.cells[cProject]), month = monthKey(r.cells[cMonth]);
    if (!project || !month || /^total$/i.test(project)) continue;
    for (const p of people) {
      const v = num(r.cells[p.i]);
      if (v) cells.push({ project, month, person: p.name, amount: round2(v), row: r.n });
    }
  }
  const roles = {};
  if (rolesRows) {
    const rh = rolesRows.findIndex((r) => colOf(r.cells, /^name$/i) !== -1 && colOf(r.cells, /position/i) !== -1);
    if (rh !== -1) {
      const cName = colOf(rolesRows[rh].cells, /^name$/i), cPos = colOf(rolesRows[rh].cells, /position/i);
      for (const r of rolesRows.slice(rh + 1)) {
        const name = str(r.cells[cName]), pos = str(r.cells[cPos]);
        if (name && pos && !roles[norm(name)]) roles[norm(name)] = pos;
      }
    }
  }
  return { cells, people: people.map((p) => p.name), roles, problems: [] };
}

// ---------------------------------------------------------------------------
// Staff sources and the operations budget
// ---------------------------------------------------------------------------

/** A person's name reduced for matching: titles, case, punctuation and spaces ignored (same rule as app.name_key in the database). */
const TITLE = /^\s*((dr|mr|mrs|ms|miss|prof|er)(\.\s*|\s+))+/i;
const SUFFIX = /\s*,\s*(ph\.?\s*d\.?|md|mbbs)\s*$/i;
export const nameKey = (s) => String(s ?? "").replace(TITLE, "").replace(SUFFIX, "").toLowerCase().replace(/[^a-z0-9]+/g, "");

/** A name as it should be shown: no title, single spaces. */
export const cleanName = (s) => String(s ?? "").replace(TITLE, "").replace(SUFFIX, "").replace(/\s+/g, " ").trim();

/** 'YYYY-MM-DD' from a date cell or ISO text; null for anything else (text such as "upcoming", or an impossible date). */
export function isoDate(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCMonth() === +m[2] - 1 ? v.trim() : null;
}

const headerRow = (rows, ...res) => rows.findIndex((r) => res.every((re) => colOf(r.cells, re) !== -1));

/** Payroll roster: one row per person currently or recently paid. Only the columns named here are read. */
export function readStaffRoster(rows) {
  const h = headerRow(rows, /^employee name$/i, /^designation$/i);
  if (h === -1) return { people: [], problems: ["No row with the headings “Employee Name” and “Designation” was found."] };
  const head = rows[h].cells;
  const c = { id: colOf(head, /^employee id$/i), name: colOf(head, /^employee name$/i), position: colOf(head, /^designation$/i), dept: colOf(head, /^department/i),
    start: colOf(head, /^employment start/i), end: colOf(head, /^employment end/i), status: colOf(head, /^employment status/i), email: colOf(head, /^email/i) };
  const people = [];
  for (const r of rows.slice(h + 1)) {
    const name = str(r.cells[c.name]);
    if (!name || !str(r.cells[c.id])) continue;
    const email = str(r.cells[c.email]);
    people.push({ id: str(r.cells[c.id]), name: cleanName(name), position: str(r.cells[c.position]), dept: str(r.cells[c.dept]), start: isoDate(r.cells[c.start]), end: isoDate(r.cells[c.end]),
      status: str(r.cells[c.status]), email: email && email.includes("@") ? email.toLowerCase() : null, row: r.n });
  }
  return { people, problems: [] };
}

/** Contract register: employment, internship and consultancy agreements (purchase orders and service contracts are skipped). */
export function readContractRegister(rows) {
  const h = headerRow(rows, /^type code$/i, /^counterparty/i);
  if (h === -1) return { contracts: [], problems: ["No row with the headings “Type Code” and “Counterparty” was found."] };
  const head = rows[h].cells;
  const c = { type: colOf(head, /^type code$/i), name: colOf(head, /^counterparty/i), desc: colOf(head, /^contract description/i), start: colOf(head, /^start date/i), end: colOf(head, /^end date/i),
    status: colOf(head, /^status$/i), owner: colOf(head, /^contract owner/i), remarks: colOf(head, /^remarks/i) };
  const TYPES = { EMP: "employee", INT: "intern", CON: "consultant" };
  const contracts = [], problems = [];
  for (const r of rows.slice(h + 1)) {
    const type = TYPES[str(r.cells[c.type])?.toUpperCase()], name = str(r.cells[c.name]);
    if (!type || !name) continue;
    const start = isoDate(r.cells[c.start]), end = isoDate(r.cells[c.end]);
    if ((r.cells[c.start] !== null && !start) || (r.cells[c.end] !== null && !end)) problems.push(`Row ${r.n} (${cleanName(name)}): a contract date is not a date and was left out.`);
    const desc = str(r.cells[c.desc]) ?? "";
    const position = /agreement\s*[-–—:]\s*(.+)$/i.exec(desc)?.[1]?.trim() ?? null;
    const manager = /line manager\s*:\s*([^.;,\n]+)/i.exec(str(r.cells[c.remarks]) ?? "")?.[1]?.trim() ?? null;
    contracts.push({ name: cleanName(name), type, position, start, end, status: str(r.cells[c.status]), owner: str(r.cells[c.owner]), manager, row: r.n });
  }
  return { contracts, problems };
}

/** HR working sheet: one row per person, past and present. Only identity, department, manager and dates are read. */
export function readStaffDirectory(rows) {
  const h = headerRow(rows, /^name$/i, /^designation$/i, /line manager/i);
  if (h === -1) return { people: [], problems: ["No row with the headings “Name”, “Designation” and “Line Manager” was found."] };
  const head = rows[h].cells;
  const c = { email: colOf(head, /^email$/i), first: colOf(head, /^name$/i), middle: colOf(head, /^middle name$/i), last: colOf(head, /^last name$/i), status: colOf(head, /^contract status$/i),
    dept: colOf(head, /^department$/i), position: colOf(head, /^designation$/i), manager: colOf(head, /line manager/i), joined: colOf(head, /^date of joined/i), end: colOf(head, /^contract end/i) };
  const people = [];
  for (const r of rows.slice(h + 1)) {
    const name = [c.first, c.middle, c.last].map((i) => str(r.cells[i])).filter(Boolean).join(" ");
    if (!name) continue;
    const email = str(r.cells[c.email]);
    people.push({ name: cleanName(name), email: email && email.includes("@") ? email.toLowerCase() : null, status: str(r.cells[c.status]), dept: str(r.cells[c.dept]), position: str(r.cells[c.position]),
      manager: str(r.cells[c.manager]), joined: isoDate(r.cells[c.joined]), end: isoDate(r.cells[c.end]), row: r.n });
  }
  return { people, problems: [] };
}

/** Unit list: which unit or team each person sits in. */
export function readUnitList(rows) {
  const h = headerRow(rows, /^employee name$/i, /^unit\s*\/\s*team$/i);
  if (h === -1) return { people: [], problems: ["No row with the headings “Employee Name” and “Unit/Team” was found."] };
  const head = rows[h].cells;
  const cName = colOf(head, /^employee name$/i), cUnit = colOf(head, /^unit\s*\/\s*team$/i), cPos = colOf(head, /^position$/i);
  const people = [];
  for (const r of rows.slice(h + 1)) {
    const name = str(r.cells[cName]);
    if (name) people.push({ name: cleanName(name), unit: str(r.cells[cUnit]), position: str(r.cells[cPos]), row: r.n });
  }
  return { people, problems: [] };
}

/** Supervisor list: staff name and a supervisor (a name, or a short code explained in the config). */
export function readSupervisorList(rows) {
  const h = headerRow(rows, /^staff name$/i, /^supervisor$/i);
  if (h === -1) return { people: [], problems: ["No row with the headings “Staff Name” and “Supervisor” was found."] };
  const head = rows[h].cells;
  const cName = colOf(head, /^staff name$/i), cSup = colOf(head, /^supervisor$/i), cPos = colOf(head, /^designation$/i);
  const people = [];
  for (const r of rows.slice(h + 1)) {
    const name = str(r.cells[cName]);
    if (name) people.push({ name: cleanName(name), supervisor: str(r.cells[cSup]), position: str(r.cells[cPos]), row: r.n });
  }
  return { people, problems: [] };
}

/** Allocation report: one row per person per project per month with the share of the person's time (0–1 or 0–100). */
export function readAllocationReport(rows) {
  const h = headerRow(rows, /^month$/i, /^employee name$/i, /^project code$/i, /^allocation/i);
  if (h === -1) return { rows: [], problems: ["No row with the headings “Month”, “Employee Name”, “Project Code” and “Allocation %” was found."] };
  const head = rows[h].cells;
  const cMonth = colOf(head, /^month$/i), cName = colOf(head, /^employee name$/i), cProject = colOf(head, /^project code$/i), cShare = colOf(head, /^allocation/i);
  const out = [];
  for (const r of rows.slice(h + 1)) {
    const month = r.cells[cMonth] instanceof Date ? monthKey(r.cells[cMonth]) : null, name = str(r.cells[cName]), project = str(r.cells[cProject]), share = num(r.cells[cShare]);
    if (!month || !name || !project || share === null || share <= 0) continue;
    out.push({ month, person: cleanName(name), project, pct: Math.round((share <= 1 ? share * 100 : share) * 10) / 10, row: r.n });
  }
  return { rows: out, problems: [] };
}

/**
 * Operations budget laid out as one row per budget line and one column per
 * calendar month (headed Jan … Dec). `sections` (from the config) names the
 * headings whose lines are wanted:
 *   { heading, category, kind?, collapseTo?, skip? }
 * collapseTo adds the lines of a section into one line; skip names a heading
 * whose lines are not wanted. A section runs until the next heading named in
 * the config. Rows whose label looks like a subtotal are skipped; reading
 * stops at `until`. `rename` gives a line another name; `categories` puts a
 * named line in another category than its section.
 */
export function readOpsBudget(rows, { year, sections = [], until = null, rename = {}, categories = {} }) {
  const monthCols = (cells) => cells.map((c, i) => ({ i, m: typeof c === "string" ? MONTHS.indexOf(c.trim().slice(0, 3).toLowerCase()) : -1 })).filter((c) => c.m !== -1 && /^[a-z]{3,9}$/i.test(String(cells[c.i]).trim()));
  const h = rows.findIndex((r) => new Set(monthCols(r.cells).map((c) => c.m)).size === 12);
  if (h === -1) return { lines: [], problems: ["No heading row with the twelve months Jan … Dec was found."] };
  const cols = [];
  for (const c of monthCols(rows[h].cells)) if (!cols.some((x) => x.m === c.m)) cols.push(c); // the first Jan … Dec block only
  const wanted = new Map(sections.map((s) => [norm(s.heading), s]));
  const renamed = new Map(Object.entries(rename).map(([k, v]) => [norm(k), v]));
  const categoryOf = new Map(Object.entries(categories).map(([k, v]) => [norm(k), v])); // a line that belongs to another category than its section
  const lines = new Map(); // line → { line, category, kind, monthly }
  const seen = new Set();
  let section = null;
  for (const r of rows.slice(h + 1)) {
    const label = str(r.cells[0]);
    if (!label) continue;
    if (until && norm(label).startsWith(norm(until))) break;
    const values = cols.map((c) => num(r.cells[c.i]));
    if (values.every((v) => v === null)) { // a heading, or a line with nothing budgeted
      const s = wanted.get(norm(label));
      if (s) { section = s.skip ? null : s; seen.add(norm(label)); }
      continue;
    }
    if (!section || /subtotal|^total\b|^net\b|margin/i.test(label)) continue;
    const name = section.collapseTo ?? renamed.get(norm(label)) ?? label;
    const l = lines.get(norm(name)) ?? { line: name, category: categoryOf.get(norm(name)) ?? section.category ?? null, kind: section.kind ?? "expense", monthly: {} };
    cols.forEach((c, i) => { if (values[i]) l.monthly[`${year}-${pad(c.m + 1)}`] = round2((l.monthly[`${year}-${pad(c.m + 1)}`] ?? 0) + values[i]); });
    lines.set(norm(name), l);
  }
  const problems = sections.filter((s) => !seen.has(norm(s.heading))).map((s) => `The heading “${s.heading}” was not found, so its lines were not read.`);
  return { lines: [...lines.values()].filter((l) => Object.keys(l.monthly).length > 0), problems };
}
