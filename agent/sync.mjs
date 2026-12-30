// PMIS data agent — reads the source workbooks named in the private config,
// builds one workbook in the PMIS template layout and posts it to PMIS, where
// it goes through the same importer as an upload under Data Entry.
//
//   node agent/sync.mjs                 read, and import where something changed
//   node agent/sync.mjs --check         read and validate only; nothing is saved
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
import { norm, readContractList, readFundReport, readStaffPlan, readWorkbook, round2, sheetOf } from "./lib/extract.mjs";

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
for (const t of team) {
  teamRows.push({ project_code: t.code, person_name: t.person, role_title: t.role, allocation_pct: t.allocation, start_date: t.start, end_date: t.end, monthly_cost: config.includeStaffCost === false ? null : t.monthly_cost });
}

// ---- Build the workbook (headings come from the same definition the importer uses) ----
const data = { projects: projectRows, financials: financialRows, team: teamRows };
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
const summary = `${projectRows.length} projects, ${financialRows.length} monthly records, ${teamRows.length} team members read from ${sources.filter((s) => s.status !== "failed").length} of ${sources.length} files`;

// ---- Send it -----------------------------------------------------------------
const only = option("target");
const results = [];
for (const target of (config.targets ?? []).filter((t) => t.enabled !== false && (!only || t.name === only))) {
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
process.exit(results.length > 0 && results.every((r) => r.ok) ? 0 : 1);
