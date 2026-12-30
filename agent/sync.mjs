// PMIS data agent — reads the source workbooks named in the private config,
// builds one workbook in the PMIS template layout and posts it to PMIS, where
// it goes through the same importer as an upload under Data Entry.
//
//   node agent/sync.mjs                 read, and import where something changed
//   node agent/sync.mjs --check         read and validate only; nothing is saved
//   node agent/sync.mjs --dry           read and report only; nothing is sent to PMIS
//   node agent/sync.mjs --force         import even when no source changed
//   node agent/sync.mjs --target local  only the named target
//   node agent/sync.mjs --findings f.json   add findings from a JSON file ([{code,message,source}])
//   node agent/sync.mjs --trigger sync_now  record the run as started on request
//
// It never writes to the source files. See agent/README.md.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";
import { ENTRY_SHEETS } from "@naamii/core";
import {
  cleanName, nameKey, norm, readAllocationReport, readContractList, readContractRegister, readFundReport, readOpsBudget, readStaffDirectory,
  readStaffPlan, readStaffRoster, readSupervisorList, readUnitList, readWorkbook, round2, sheetOf,
} from "./lib/extract.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name) => { const i = args.indexOf(`--${name}`); return i === -1 ? null : args[i + 1] ?? null; };

const configPath = resolve(option("config") ?? join(here, "config.local.json"));
if (!existsSync(configPath)) {
  console.error(`No agent config at ${configPath}. Copy agent/config.example.json to agent/config.local.json and fill it in.`);
  process.exit(2);
}
const configText = readFileSync(configPath, "utf8");
const config = JSON.parse(configText);
const stateDir = resolve(here, "state");
mkdirSync(stateDir, { recursive: true });
const statePath = join(stateDir, "last-run.json");
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { targets: {} };

const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
const findings = [];
const finding = (code, message, source = null, sheet = null, field = null) => findings.push({ code, message, source, sheet, field });
const sources = [];

// ---- Project lookup -------------------------------------------------------
const projects = config.projects ?? [];
const byAlias = new Map();
for (const p of projects) for (const a of [p.code, p.budget_code, ...(p.aliases ?? [])]) if (a) byAlias.set(norm(a), p);
const ignored = new Set((config.ignore ?? []).map(norm));

/** A source label → project. Labels such as "BPEye(IG-BK-BPEye-01)" are tried whole, then by each part. */
function resolveProject(label) {
  const parts = [label, ...(/^(.*?)\((.+)\)\s*$/.exec(label)?.slice(1) ?? [])];
  for (const part of parts) { const p = byAlias.get(norm(part)); if (p) return p; }
  return null;
}
const isIgnored = (label) => ignored.has(norm(label)) || [...(/^(.*?)\((.+)\)\s*$/.exec(label)?.slice(1) ?? [])].some((x) => ignored.has(norm(x)));

// ---- Read the sources ------------------------------------------------------
const actuals = new Map();   // code → Map(month → { actual, source })
const contracts = new Map(); // normalised contract code → amount
const team = [];             // { code, person, role, allocation, monthly_cost, start, end, source }

// Staff facts, one list per kind of source; they are merged per person further down.
const staffCfg = config.staff ?? {};
const nameAlias = new Map(Object.entries(staffCfg.nameAliases ?? {}).map(([variant, name]) => [nameKey(variant), name]));
/** The one spelling of a person's name used everywhere (the config lists known variants). */
const canon = (name) => { const c = cleanName(name); return nameAlias.get(nameKey(c)) ?? c; };
const roster = [], registerRows = [], directory = [], unitList = [], supervisorList = [], allocation = [];
const opsLines = [];         // { line, category, kind, month, budget, source }
const staffSources = new Set();

for (const src of config.sources ?? []) {
  const file = resolve(config.onedriveRoot ?? ".", src.path);
  const entry = { name: basename(file), path: dirname(src.path).replace(/\\/g, "/"), hash: null, status: "success", rows: 0, message: null };
  sources.push(entry);
  let book;
  try {
    book = await readWorkbook(file);
  } catch (err) {
    entry.status = "failed";
    entry.message = `Could not be read: ${err.code === "ENOENT" ? "file not found" : err.message}`;
    finding("SOURCE_UNREADABLE", `${src.path} could not be read (${entry.message}). Data from this file was not refreshed.`, entry.name);
    continue;
  }
  entry.hash = book.hash;
  entry.message = `Last changed ${book.modified.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const rows = sheetOf(book, src.sheet);
  if (!rows) {
    entry.status = "failed";
    entry.message = `Sheet “${src.sheet}” is missing`;
    finding("SOURCE_CHANGED", `The sheet “${src.sheet}” is no longer in ${entry.name}. Sheets found: ${[...book.sheets.keys()].join(", ")}.`, entry.name, src.sheet);
    continue;
  }

  if (src.kind === "fund-report") {
    const rep = readFundReport(rows);
    for (const p of rep.problems) finding("SOURCE_CHANGED", p, entry.name, src.sheet);
    for (const line of rep.lines) {
      const spent = Object.values(line.monthly).some((v) => v !== 0) || (line.expenses ?? 0) !== 0;
      const project = resolveProject(line.label);
      if (!project) {
        if (!isIgnored(line.label) && (spent || (line.opening ?? 0) !== 0 || (line.received ?? 0) !== 0)) {
          finding("UNMATCHED_PROJECT", `“${line.label}”${line.donor ? ` (${line.donor})` : ""} has money against it but is not linked to a PMIS project. Its figures were not imported.`, entry.name, src.sheet);
        }
        continue;
      }
      const months = rep.months.filter((m) => rep.postedThrough && m <= rep.postedThrough);
      const total = round2(months.reduce((s, m) => s + (line.monthly[m] ?? 0), 0));
      if (line.expenses !== null && Math.abs(total - line.expenses) > 1) {
        finding("TOTAL_MISMATCH", `${project.code}: the monthly expenses add up to ${total.toLocaleString("en-IN")} but the summary shows ${round2(line.expenses).toLocaleString("en-IN")}. The monthly figures were imported.`, entry.name, src.sheet, line.label);
      }
      const m = actuals.get(project.code) ?? new Map();
      for (const month of months) {
        const prev = m.get(month);
        m.set(month, { actual: round2((prev?.actual ?? 0) + (line.monthly[month] ?? 0)), source: entry.name });
        entry.rows++;
      }
      actuals.set(project.code, m);
    }
  } else if (src.kind === "contract-list") {
    const list = readContractList(rows);
    for (const p of list.problems) finding("SOURCE_CHANGED", p, entry.name, src.sheet);
    for (const c of list.contracts) contracts.set(norm(c.code), c.amount);
    entry.rows = list.contracts.length;
  } else if (src.kind === "staff-plan") {
    const plan = readStaffPlan(rows, src.rolesSheet ? sheetOf(book, src.rolesSheet) : null);
    for (const p of plan.problems) finding("SOURCE_CHANGED", p, entry.name, src.sheet);
    const personMonthTotal = new Map();
    for (const c of plan.cells) personMonthTotal.set(`${norm(c.person)}|${c.month}`, (personMonthTotal.get(`${norm(c.person)}|${c.month}`) ?? 0) + c.amount);
    const unmatched = new Set();
    const groups = new Map(); // code|person → cells
    for (const c of plan.cells) {
      const project = resolveProject(c.project);
      if (!project) { if (!isIgnored(c.project)) unmatched.add(c.project); continue; }
      const k = `${project.code}|${norm(c.person)}`;
      groups.set(k, [...(groups.get(k) ?? []), { ...c, code: project.code }]);
    }
    for (const label of unmatched) finding("UNMATCHED_PROJECT", `Staff costs are planned against “${label}”, which is not linked to a PMIS project. Those team members were not imported.`, entry.name, src.sheet);
    for (const cells of groups.values()) {
      const current = cells.find((c) => c.month === thisMonth);
      if (!current) continue; // not charged to this project this month
      const monthsWorked = cells.map((c) => c.month).sort();
      const [y, mo] = monthsWorked.at(-1).split("-").map(Number);
      const total = personMonthTotal.get(`${norm(current.person)}|${thisMonth}`) ?? current.amount;
      team.push({
        code: current.code, person: current.person, role: plan.roles[norm(current.person)] ?? null,
        allocation: total > 0 ? Math.min(100, Math.round((current.amount / total) * 1000) / 10) : null,
        monthly_cost: current.amount, start: `${monthsWorked[0]}-01`, end: `${monthsWorked.at(-1)}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, "0")}`,
        source: entry.name,
      });
      entry.rows++;
    }
  } else if (src.kind === "staff-roster") {
    const r = readStaffRoster(rows);
    for (const p of r.problems) finding("SOURCE_CHANGED", p, entry.name, src.sheet);
    roster.push(...r.people); entry.rows = r.people.length; staffSources.add(entry.name);
  } else if (src.kind === "contract-register") {
    const r = readContractRegister(rows);
    for (const p of r.problems) finding(r.contracts.length ? "INVALID_DATE" : "SOURCE_CHANGED", p, entry.name, src.sheet);
    registerRows.push(...r.contracts); entry.rows = r.contracts.length; staffSources.add(entry.name);
  } else if (src.kind === "staff-directory") {
    const r = readStaffDirectory(rows);
    for (const p of r.problems) finding("SOURCE_CHANGED", p, entry.name, src.sheet);
    directory.push(...r.people); entry.rows = r.people.length;
    if (src.unitsSheet) {
      const unitRows = sheetOf(book, src.unitsSheet);
      if (!unitRows) finding("SOURCE_CHANGED", `The sheet “${src.unitsSheet}” is no longer in ${entry.name}.`, entry.name, src.unitsSheet);
      else { const u = readUnitList(unitRows); for (const p of u.problems) finding("SOURCE_CHANGED", p, entry.name, src.unitsSheet); unitList.push(...u.people); }
    }
  } else if (src.kind === "supervisor-list") {
    const r = readSupervisorList(rows);
    for (const p of r.problems) finding("SOURCE_CHANGED", p, entry.name, src.sheet);
    supervisorList.push(...r.people); entry.rows = r.people.length;
  } else if (src.kind === "allocation-report") {
    const r = readAllocationReport(rows);
    for (const p of r.problems) finding("SOURCE_CHANGED", p, entry.name, src.sheet);
    allocation.push(...r.rows.map((a) => ({ ...a, source: entry.name }))); entry.rows = r.rows.length;
  } else if (src.kind === "ops-budget") {
    const r = readOpsBudget(rows, src);
    for (const p of r.problems) finding("SOURCE_CHANGED", p, entry.name, src.sheet);
    for (const l of r.lines) for (const [month, budget] of Object.entries(l.monthly)) {
      if ((src.from && month < src.from) || (src.to && month > src.to)) continue;
      opsLines.push({ line: l.line, category: l.category, kind: l.kind, month, budget, note: src.note ?? null, source: entry.name });
      entry.rows++;
    }
  } else {
    entry.status = "failed";
    entry.message = `Unknown kind “${src.kind}”`;
    finding("SOURCE_CHANGED", `${entry.name}: the config names an unknown kind of source (“${src.kind}”).`, entry.name);
  }
}

// ---- Folders the agent watches for projects it has not been told about -----
for (const watch of config.watchFolders ?? []) {
  const dir = resolve(config.onedriveRoot ?? ".", watch.path);
  const known = new Set([...(watch.ignore ?? []), ...projects.flatMap((p) => p.folders ?? [])].map(norm));
  let names = [];
  try { names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); }
  catch { finding("SOURCE_UNREADABLE", `The folder ${watch.path} could not be opened.`, watch.path); }
  const fresh = names.filter((name) => !known.has(norm(name)));
  if (fresh.length) finding("NEW_FOLDER", `${fresh.length} folder${fresh.length === 1 ? "" : "s"} in ${watch.path} ${fresh.length === 1 ? "is" : "are"} not linked to a PMIS project yet: ${fresh.join(", ")}. Say which project each belongs to, or that it can be ignored.`, watch.path);
}

// ---- Compose the PMIS rows --------------------------------------------------
const projectRows = [], financialRows = [], teamRows = [];
const noBudget = [], noDates = [];
for (const p of projects) {
  let budget = typeof p.total_budget === "number" ? p.total_budget : null;
  if (budget === null) {
    for (const a of [p.budget_code, p.code, ...(p.aliases ?? [])]) { if (a && contracts.has(norm(a))) { budget = contracts.get(norm(a)); break; } }
  }
  if (budget === null) { budget = 0; noBudget.push(p.code); }
  if (!p.start_date || !p.end_date) noDates.push(p.code);
  projectRows.push({
    code: p.code, name: p.name, lab_code: p.lab, pi_email: p.pi_email || null, lead_email: p.lead_email || null, funder: p.funder || null,
    project_type: p.project_type || null, status: p.status || "active", currency: p.currency || "NPR", total_budget: round2(budget),
    start_date: p.start_date || null, end_date: p.end_date || null, description: p.description || null,
  });

  const months = new Map([...(actuals.get(p.code) ?? new Map())].map(([m, v]) => [m, { actual: v.actual }]));
  for (const f of p.financials ?? []) {
    const row = months.get(f.month) ?? {};
    if (f.actual !== undefined && row.actual !== undefined && row.actual !== 0 && Math.abs(row.actual - f.actual) > 1) {
      finding("CONFLICT", `${p.code} ${f.month}: the fund report shows actual ${row.actual.toLocaleString("en-IN")} and the agent config gives ${f.actual.toLocaleString("en-IN")}. The fund report figure was kept.`, "Agent config");
    } else if (f.actual !== undefined) row.actual = f.actual;
    for (const k of ["budget", "committed", "forecast"]) if (f[k] !== undefined) row[k] = f[k];
    months.set(f.month, row);
  }
  for (const [month, row] of [...months].sort(([a], [b]) => a.localeCompare(b))) {
    financialRows.push({ project_code: p.code, month, budget: row.budget ?? null, actual: row.actual ?? null, committed: row.committed ?? null, forecast: row.forecast ?? null });
  }
}
if (noBudget.length) finding("MISSING_BUDGET", `No contract amount was found for ${noBudget.length} project${noBudget.length === 1 ? "" : "s"}, so the budget shows as 0 and utilisation cannot be worked out: ${noBudget.join(", ")}.`, "Agent setup", null, "Total budget");
if (noDates.length) finding("MISSING_DATES", `The start date, the end date or both are not known for ${noDates.length} project${noDates.length === 1 ? "" : "s"}, so time elapsed and time remaining cannot be shown: ${noDates.join(", ")}.`, "Agent setup", null, "Dates");

// ---- Staff: one record per person, merged from the staff sources -----------------
// Who is listed: everyone on the payroll roster, plus anyone with a current
// agreement in the contract register. Each fact comes from the source that
// records it best; where two sources disagree the agent says so and never picks silently.
const staffRows = [];
const list = (names) => names.slice(0, 25).join(", ") + (names.length > 25 ? ` and ${names.length - 25} more` : "");
const byPerson = (rows, get = (r) => r.name) => { const m = new Map(); for (const r of rows) { const k = nameKey(canon(get(r))); m.set(k, [...(m.get(k) ?? []), r]); } return m; };
const positionOf = new Map(); // name key → position, for the team rows
if (roster.length || registerRows.length) {
  const rosterBy = byPerson(roster), registerBy = byPerson(registerRows), directoryBy = byPerson(directory), unitBy = byPerson(unitList), supBy = byPerson(supervisorList);
  const overrides = byPerson(staffCfg.overrides ?? []);
  const excluded = new Set((staffCfg.exclude ?? []).map((n) => nameKey(canon(n))));
  const units = new Map(Object.entries(staffCfg.units ?? {}).map(([label, to]) => [norm(label), to]));
  const codes = new Map(Object.entries(staffCfg.supervisorCodes ?? {}).map(([code, name]) => [code.toLowerCase(), name]));
  const labCodes = new Set((config.labs ?? []).map((l) => l.code));
  const current = (c) => /^active$/i.test(c.status ?? "") && (!c.end || c.end >= today);
  const keys = new Set([...rosterBy.keys(), ...[...registerBy].filter(([, cs]) => cs.some(current)).map(([k]) => k)]);

  const endConflicts = [], endedButActive = [], noUnit = new Map(), noEnd = [], badJoin = [];
  for (const k of keys) {
    if (excluded.has(k)) continue;
    const pay = rosterBy.get(k)?.[0], contracts = (registerBy.get(k) ?? []).slice().sort((a, b) => (b.start ?? "").localeCompare(a.start ?? ""));
    const latest = contracts.find(current) ?? contracts[0], hr = directoryBy.get(k)?.at(-1), unitRow = unitBy.get(k)?.[0], sup = supBy.get(k)?.[0], fix = overrides.get(k)?.[0] ?? {};
    const name = canon(pay?.name ?? latest?.name);

    // Lab or unit: the first label the config knows; a project code stands for that project's lab.
    let lab = fix.lab ?? null, unit = fix.unit ?? null;
    if (!lab && !unit) {
      const labels = [unitRow?.unit, pay?.dept, hr?.dept].filter(Boolean);
      for (const label of labels) {
        const to = units.get(norm(label)) ?? (resolveProject(label) ? { lab: resolveProject(label).lab } : labCodes.has(label) ? { lab: label } : null);
        if (to && (to.lab || to.unit)) { lab = to.lab ?? null; unit = to.unit ?? null; break; }
      }
      if (!lab && !unit) { const label = labels.find((l) => !units.has(norm(l))) ?? ""; noUnit.set(label, [...(noUnit.get(label) ?? []), name]); }
    }

    // Contract end: a note in the config (a signed amendment) wins, then payroll (the date pay is run on), then the contract register.
    const fromRegister = latest?.end ?? null, fromPayroll = pay?.end ?? null;
    const contractEnd = fix.contract_end ?? fromPayroll ?? fromRegister;
    if (!fix.contract_end && fromRegister && fromPayroll && fromRegister !== fromPayroll) endConflicts.push(`${name} (register ${fromRegister}, payroll ${fromPayroll})`);
    if (!contractEnd) noEnd.push(name);

    // Joining date: the HR sheet records the first day; otherwise the earliest agreement; payroll only when it is not just the start of the fiscal year.
    let joined = fix.joined_on ?? hr?.joined ?? contracts.map((c) => c.start).filter(Boolean).sort()[0] ?? (pay?.start && pay.start !== staffCfg.fiscalYearStart ? pay.start : null);
    if (joined && (joined > today || joined < "2010-01-01" || (contractEnd && joined > contractEnd))) { badJoin.push(name); joined = null; }

    const code = sup?.supervisor ? codes.get(sup.supervisor.toLowerCase()) ?? (sup.supervisor.length > 4 ? sup.supervisor : null) : null;
    const supervisor = [fix.supervisor, code, hr?.manager, latest?.manager, latest?.owner].find((n) => n && cleanName(n).length > 2) ?? null;
    const left = /^(left|resigned|end|terminated)$/i.test(pay?.status ?? "");
    const active = fix.active ?? (pay ? !left : true);
    if (active && contractEnd && contractEnd < today) endedButActive.push(`${name} (${contractEnd})`);
    const position = fix.position ?? pay?.position ?? unitRow?.position ?? latest?.position ?? hr?.position ?? null;
    positionOf.set(k, position);
    staffRows.push({
      name, position, employment_type: fix.employment_type ?? latest?.type ?? (/^i-/i.test(pay?.id ?? "") ? "intern" : "employee"),
      lab_code: lab, unit, joined_on: joined, contract_end: contractEnd, supervisor: supervisor && nameKey(canon(supervisor)) !== k ? canon(supervisor) : null,
      email: fix.email ?? pay?.email ?? hr?.email ?? null, active, notes: fix.notes ?? null,
    });
  }
  staffRows.sort((a, b) => a.name.localeCompare(b.name));
  const src = [...staffSources].join(" + ") || "Staff sources";
  if (endConflicts.length) finding("CONFLICT", `The contract end date differs between the contract register and payroll for ${endConflicts.length} ${endConflicts.length === 1 ? "person" : "people"}; the payroll date is shown: ${list(endConflicts)}.`, src, null, "Contract until");
  if (endedButActive.length) finding("NEEDS_REVIEW", `${endedButActive.length} ${endedButActive.length === 1 ? "person is" : "people are"} still listed as active although the contract end date has passed — renew the contract in the register, or mark the person as having left: ${list(endedButActive)}.`, src, null, "Contract until");
  if (noEnd.length) finding("MISSING_DATES", `No contract end date is recorded for: ${list(noEnd)}.`, src, null, "Contract until");
  if (badJoin.length) finding("INVALID_DATE", `The joining date on file is not usable (in the future, or after the contract end) and was left blank for: ${list(badJoin)}.`, src, null, "Joined on");
  for (const [label, names] of noUnit) finding("UNMATCHED_UNIT", label
    ? `“${label}” is not linked to a lab or unit in the agent setup, so ${names.length === 1 ? "this person has" : "these people have"} no lab or unit: ${list(names)}.`
    : `No lab or unit is recorded in the staff sources for: ${list(names)}.`, src, null, "Unit");
}

// ---- Project teams: who is charged to which project this month --------------------
// The allocation report covers every lab; a staff plan (above) adds the monthly cost where there is one.
if (allocation.length) {
  const months = [...new Set(allocation.map((a) => a.month))].filter((m) => m <= thisMonth).sort();
  const latest = months.at(-1);
  const unmatched = new Map();
  const planned = new Map(team.map((t) => [`${t.code}|${nameKey(canon(t.person))}`, t]));
  for (const a of allocation.filter((x) => x.month === latest)) {
    const project = resolveProject(a.project);
    if (!project) { if (!isIgnored(a.project)) unmatched.set(a.project, (unmatched.get(a.project) ?? 0) + 1); continue; }
    const k = `${project.code}|${nameKey(canon(a.person))}`;
    const first = allocation.filter((x) => nameKey(canon(x.person)) === nameKey(canon(a.person)) && resolveProject(x.project)?.code === project.code).map((x) => x.month).sort()[0];
    const have = planned.get(k);
    if (have) have.allocation = a.pct;
    else { const t = { code: project.code, person: a.person, role: null, allocation: a.pct, monthly_cost: null, start: `${first}-01`, end: null, source: a.source }; team.push(t); planned.set(k, t); }
  }
  if (unmatched.size) finding("UNMATCHED_PROJECT", `Staff time in ${latest} is charged to ${unmatched.size} code${unmatched.size === 1 ? "" : "s"} not linked to a PMIS project, so those people are not shown on a project team: ${[...unmatched].map(([code, n]) => `${code} (${n})`).join(", ")}.`, allocation[0].source);
  if (latest && latest < thisMonth) finding("NEEDS_REVIEW", `The staff allocation report is posted up to ${latest}; project teams show that month.`, allocation[0].source);
}
for (const t of team) {
  const k = nameKey(canon(t.person));
  teamRows.push({ project_code: t.code, person_name: canon(t.person), role_title: positionOf.get(k) ?? t.role, allocation_pct: t.allocation, start_date: t.start, end_date: t.end, monthly_cost: config.includeStaffCost === false ? null : t.monthly_cost });
}

// ---- Operations budget and the annual accounts -------------------------------------
const operationRows = [];
{
  const seen = new Map();
  for (const l of opsLines) {
    const k = `${norm(l.line)}|${l.month}`;
    if (seen.has(k)) { finding("CONFLICT", `Operations budget: “${l.line}” for ${l.month} appears in two files (${seen.get(k)} and ${l.source}). The first was kept.`, l.source); continue; }
    seen.set(k, l.source);
    operationRows.push({ line: l.line, month: l.month, category: l.category, kind: l.kind, budget: l.budget, actual: null, notes: l.note });
  }
  for (const a of config.operationsActuals ?? []) {
    const row = operationRows.find((r) => norm(r.line) === norm(a.line) && r.month === a.month);
    if (row) row.actual = a.actual;
    else operationRows.push({ line: a.line, month: a.month, category: a.category ?? null, kind: a.kind ?? "expense", budget: null, actual: a.actual, notes: a.notes ?? null });
  }
  operationRows.sort((a, b) => a.month.localeCompare(b.month) || a.line.localeCompare(b.line));
}
const accountRows = (config.annualAccounts ?? []).map((a) => ({ fiscal_year: a.fiscal_year, line: a.line, section: a.section ?? "other", amount: a.amount, audited: a.audited ?? true, notes: a.notes ?? null }));

// ---- Build the workbook (headings come from the same definition the importer uses) ----
const data = { projects: projectRows, financials: financialRows, team: teamRows, staff: staffRows, operations: operationRows, accounts: accountRows };
const wb = new ExcelJS.Workbook();
wb.creator = "PMIS data agent";
for (const spec of ENTRY_SHEETS) {
  const rows = data[spec.entity];
  if (!rows?.length) continue;
  const ws = wb.addWorksheet(spec.sheet);
  ws.addRow(spec.fields.map((f) => f.header));
  for (const r of rows) ws.addRow(spec.fields.map((f) => r[f.key] ?? null));
}
const workbook = Buffer.from(await wb.xlsx.writeBuffer());
writeFileSync(join(stateDir, "pmis-agent-import.xlsx"), workbook);

// Standing notes kept in the config, and notes handed in for this run only.
for (const extra of [...(config.findings ?? []), ...(option("findings") ? JSON.parse(readFileSync(resolve(option("findings")), "utf8")) : [])]) {
  finding(extra.code ?? "NEEDS_REVIEW", extra.message, extra.source ?? "Data agent", extra.sheet ?? null, extra.field ?? null);
}

// One fingerprint for everything that decides the output: the sources, the mapping, the month and the open findings.
const fingerprint = createHash("sha256")
  .update(JSON.stringify([sources.map((s) => [s.name, s.path, s.hash, s.status]), createHash("sha256").update(configText).digest("hex"), thisMonth, findings]))
  .digest("hex");
const extra = [[staffRows.length, "staff"], [operationRows.length, "operations budget rows"], [accountRows.length, "annual accounts lines"]].filter(([n]) => n).map(([n, what]) => `${n} ${what}`);
const summary = `${[`${projectRows.length} projects`, `${financialRows.length} monthly records`, `${teamRows.length} team members`, ...extra].join(", ")} read from ${sources.filter((s) => s.status !== "failed").length} of ${sources.length} files`;

// ---- Send it -----------------------------------------------------------------
const only = option("target");
const results = [];
for (const target of flag("dry") ? [] : (config.targets ?? []).filter((t) => t.enabled !== false && (!only || t.name === only))) {
  const token = target.token ?? (target.tokenEnv ? process.env[target.tokenEnv] : null);
  const last = state.targets?.[target.name];
  const unchanged = !flag("force") && !flag("check") && last?.ok && last.fingerprint === fingerprint;
  const mode = flag("check") ? "check" : unchanged ? "heartbeat" : "import";
  const result = { target: target.name, url: target.url, mode, ok: false };
  results.push(result);
  if (!token) { result.error = "No token configured for this target."; continue; }
  const form = new FormData();
  form.set("mode", mode);
  form.set("trigger", option("trigger") === "sync_now" ? "sync_now" : "schedule");
  form.set("report", JSON.stringify({ summary, findings, sources: sources.map((s) => ({ ...s, status: unchanged && s.status === "success" ? "unchanged" : s.status })) }));
  if (mode !== "heartbeat") form.set("file", new Blob([workbook], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "pmis-data-agent.xlsx");
  try {
    const res = await fetch(new URL("/api/agent/sync", target.url), { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(120_000) });
    const body = await res.json().catch(() => ({}));
    result.status = res.status;
    result.ok = res.ok && body.ok !== false;
    if (body.sheets) result.sheets = body.sheets;
    if (body.issues?.length) result.issues = body.issues;
    if (body.issuesTotal) result.issuesTotal = body.issuesTotal;
    if (body.warnings?.length) result.warnings = body.warnings;
    if (body.error) result.error = body.error;
  } catch (err) {
    result.error = `Could not reach ${target.url}: ${err.cause?.code ?? err.message}`;
  }
  if (mode !== "check") {
    state.targets ??= {};
    state.targets[target.name] = { ok: result.ok, fingerprint: result.ok ? fingerprint : last?.fingerprint ?? null, at: now.toISOString(), mode };
  }
}

state.lastRun = { at: now.toISOString(), summary, findings: findings.length };
writeFileSync(statePath, JSON.stringify(state, null, 2));
const report = { at: now.toISOString(), summary, sources, findings, results };
writeFileSync(join(stateDir, "last-report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(flag("dry") || (results.length > 0 && results.every((r) => r.ok)) ? 0 : 1);
