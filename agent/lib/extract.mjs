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
