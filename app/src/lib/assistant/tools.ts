import "server-only";
import { ENTRY_SHEETS, FISCAL_QUARTER_LABEL, PROJECT_STATUSES, canEnterData, groupBy, isOrgWide, summariseOperations, sumBy, toISODate, utilizationPct, type CurrentUser, type FieldSpec, type OperationsAmounts } from "@naamii/core";
import { withUser } from "../db";
import { aggregateByLab, loadLabs, loadProjectDetail, loadProjects, type ProjectRow } from "../data/portfolio";
import { loadAnnualAccounts, loadOperations, loadOperationsYears, loadStaff } from "../data/staff";
import { trendWindow } from "../data/window";
import type { ClaudeTool } from "./claude";
import { MAX_PROPOSAL_ROWS, cleanSummary, normalizeRows, proposeChanges, type ProposalView } from "./proposals";

/**
 * The assistant's tools. Every read runs inside withUser(), i.e. as the
 * signed-in person under Row Level Security, through the same data-access
 * functions the pages use — the assistant can see exactly what the person can
 * see on screen, and nothing else. The one tool that touches data,
 * propose_changes, only validates and prepares a proposal (see proposals.ts).
 *
 * To add a tool, append it to ASSISTANT_TOOLS.
 */

export interface ToolContext {
  user: CurrentUser;
  today: Date;
  /** Proposals prepared while answering this message; returned to the browser with the reply. */
  proposals: ProposalView[];
}

export interface ToolOutput { data: unknown; isError?: boolean }

export interface AssistantTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  /** Leave out to offer the tool to every signed-in person. */
  availableTo?: (user: CurrentUser) => boolean;
  run: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutput>;
}

const MAX_PROJECTS_LISTED = 60;
const MAX_MONTHS = 60;
const MAX_MILESTONES = 50;
const MAX_RISKS = 50;
const MAX_TEAM = 80;
const MAX_ISSUES_REPORTED = 30;
const MAX_PROPOSALS_PER_MESSAGE = 3;
const MAX_TOOL_RESULT_CHARS = 30_000;

const money = (n: number) => Math.round(n * 100) / 100;
const pct = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
/** Text from the database, cut to a bounded length. */
const clip = (s: string | null | undefined, max: number): string | null => {
  if (s === null || s === undefined) return null;
  return s.length > max ? `${s.slice(0, max)}…` : s;
};
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function projectLine(p: ProjectRow) {
  const s = p.summary;
  return {
    code: s.code, name: clip(s.name, 200), lab: s.labName, labCode: s.labCode, funder: clip(s.funder, 120), status: s.status, currency: s.currency,
    totalBudget: money(p.totals.budget), actualToDate: money(p.totals.actual), utilisationPct: pct(p.utilization),
    startDate: s.startDate, endDate: s.endDate, health: p.health.overall,
  };
}

// ---- Read tools -------------------------------------------------------------

const portfolioSummary: AssistantTool = {
  name: "portfolio_summary",
  description: "Counts and totals across every project the person can see: number of projects and how many are active, approved budget, actual expenditure to date, commitments and utilisation, in total and by lab, plus the projects flagged at risk. Call this for questions about the portfolio, a lab or the organisation as a whole.",
  input_schema: { type: "object", properties: {}, additionalProperties: false },
  async run(_input, { user, today }) {
    const { projects, labs } = await withUser(user.id, async (q) => ({ projects: await loadProjects(q, today), labs: await loadLabs(q) }));
    const totals = [...groupBy(projects, (p) => p.summary.currency).entries()].map(([currency, ps]) => {
      const budget = sumBy(ps, (p) => p.totals.budget), actual = sumBy(ps, (p) => p.totals.actual);
      return { currency, projects: ps.length, totalBudget: money(budget), actualToDate: money(actual), committed: money(sumBy(ps, (p) => p.totals.committed)), utilisationPct: pct(utilizationPct(actual, budget)) };
    });
    const atRisk = projects.filter((p) => p.atRisk);
    return {
      data: {
        asOf: toISODate(today),
        projects: projects.length,
        activeProjects: projects.filter((p) => p.summary.status === "active").length,
        byStatus: Object.fromEntries([...groupBy(projects, (p) => p.summary.status).entries()].map(([s, ps]) => [s, ps.length])),
        totalsByCurrency: totals,
        ...(totals.length > 1 ? { note: "Projects are in different currencies. Lab figures below add them as they stand, so quote totals per currency." } : {}),
        byLab: aggregateByLab(labs, projects).filter((l) => l.projects > 0).map((l) => ({
          labCode: l.code, lab: l.name, pi: l.piName, projects: l.projects, activeProjects: l.activeProjects,
          totalBudget: money(l.budget), actualToDate: money(l.actual), committed: money(l.committed), utilisationPct: pct(l.utilization), projectsAtRisk: l.atRisk,
        })),
        projectsAtRisk: atRisk.slice(0, MAX_PROJECTS_LISTED).map((p) => ({ code: p.summary.code, name: clip(p.summary.name, 200), alerts: p.alerts.slice(0, 5).map((a) => a.message) })),
      },
    };
  },
};

const listProjects: AssistantTool = {
  name: "list_projects",
  description: `The projects the person can see, one line each: code, name, lab, funder, status, total budget, actual expenditure to date, utilisation %, start and end date. Optional filters narrow the list. Call this to find a project's code before get_project, or to compare projects. At most ${MAX_PROJECTS_LISTED} projects are returned.`,
  input_schema: {
    type: "object",
    properties: {
      lab_code: { type: "string", description: "Only projects of the lab with this code, e.g. as returned by portfolio_summary." },
      status: { type: "string", enum: [...PROJECT_STATUSES], description: "Only projects with this status." },
      search: { type: "string", description: "Only projects whose code, name, funder, lab, PI or project lead contains this text (case is ignored)." },
    },
    additionalProperties: false,
  },
  async run(input, { user, today }) {
    const lab = text(input.lab_code).toLowerCase(), status = text(input.status).toLowerCase(), search = text(input.search).toLowerCase();
    const all = await withUser(user.id, (q) => loadProjects(q, today));
    const hits = all.filter((p) => {
      const s = p.summary;
      if (lab && s.labCode.toLowerCase() !== lab) return false;
      if (status && s.status !== status) return false;
      if (search && ![s.code, s.name, s.funder, s.labName, s.labCode, s.piName, s.projectLeadName].some((v) => v?.toLowerCase().includes(search))) return false;
      return true;
    });
    return {
      data: {
        matching: hits.length, shown: Math.min(hits.length, MAX_PROJECTS_LISTED),
        ...(hits.length > MAX_PROJECTS_LISTED ? { note: `Only the first ${MAX_PROJECTS_LISTED} are shown. Narrow the filters to see the rest.` } : {}),
        projects: hits.slice(0, MAX_PROJECTS_LISTED).map(projectLine),
      },
    };
  },
};

const getProject: AssistantTool = {
  name: "get_project",
  description: "Everything about one project, by its project code: details (lab, PI, project lead, funder, dates, health and alerts), totals, the monthly financials (budget, actual, committed, forecast), milestones, risks and team members. Call this before answering a question about a specific project, and before proposing a change to it, so that names and months match what is stored. If you only know the project's name, find its code with list_projects first.",
  input_schema: {
    type: "object",
    properties: { project_code: { type: "string", description: "The project code, e.g. AIM-2026-01." } },
    required: ["project_code"],
    additionalProperties: false,
  },
  async run(input, { user, today }) {
    const code = text(input.project_code);
    if (!code) return { data: { error: "project_code is required." }, isError: true };
    const found = await withUser(user.id, async (q) => {
      // Row Level Security decides: a project the person may not see is simply not there.
      const hit = await q.query<{ id: string; description: string | null }>("SELECT id, description FROM projects_v WHERE lower(code) = lower($1)", [code]);
      if (!hit.rows[0]) return null;
      const detail = await loadProjectDetail(q, hit.rows[0].id, today);
      if (!detail) return null;
      const dates = await q.query<{ id: string; start_date: string | null; end_date: string | null }>("SELECT id, start_date, end_date FROM project_team_members_v WHERE project_id = $1", [detail.summary.id]);
      return { detail, description: hit.rows[0].description, dates: new Map(dates.rows.map((d) => [d.id, d])) };
    });
    if (!found) return { data: { found: false, message: `No project with the code "${clip(code, 60)}" among the projects this person can see.` } };

    const { detail: d, description, dates } = found;
    const s = d.summary;
    const months = d.monthly.slice(-MAX_MONTHS);
    return {
      data: {
        found: true,
        project: {
          code: s.code, name: clip(s.name, 200), status: s.status, type: clip(s.projectType, 80), funder: clip(s.funder, 120),
          lab: s.labName, labCode: s.labCode, pi: s.piName, projectLead: s.projectLeadName, currency: s.currency,
          startDate: s.startDate, endDate: s.endDate, daysRemaining: d.daysRemaining, description: clip(description, 800),
          health: d.health, alerts: d.alerts.slice(0, 10).map((a) => ({ severity: a.severity, message: a.message })),
        },
        totals: {
          totalBudget: money(d.totals.budget), actualToDate: money(d.totals.actual), committed: money(d.totals.committed),
          forecastAtCompletion: money(d.totals.forecast), forecastToDate: money(d.totals.forecastToDate), utilisationPct: pct(utilizationPct(d.totals.actual, d.totals.budget)),
          remainingBudget: money(d.totals.budget - d.totals.actual),
        },
        monthly: months.map((m) => ({ month: m.period.slice(0, 7), budget: money(m.budget), actual: money(m.actual), committed: money(m.committed), forecast: money(m.forecast) })),
        ...(d.monthly.length > MAX_MONTHS ? { monthlyNote: `Only the latest ${MAX_MONTHS} of ${d.monthly.length} months are listed; the totals cover all of them.` } : {}),
        milestones: d.milestones.slice(0, MAX_MILESTONES).map((m) => ({ name: clip(m.name, 200), dueDate: m.dueDate, completionDate: m.completionDate, status: m.status, deliverable: m.isDeliverable })),
        ...(d.milestones.length > MAX_MILESTONES ? { milestonesNote: `Only ${MAX_MILESTONES} of ${d.milestones.length} milestones are listed.` } : {}),
        risks: d.risks.slice(0, MAX_RISKS).map((r) => ({ issue: clip(r.issue, 300), riskLevel: r.riskLevel, owner: clip(r.owner, 120), dueDate: r.dueDate, status: r.status })),
        ...(d.risks.length > MAX_RISKS ? { risksNote: `Only ${MAX_RISKS} of ${d.risks.length} risks are listed.` } : {}),
        team: d.team.slice(0, MAX_TEAM).map((t) => ({
          name: clip(t.personName, 200), role: clip(t.roleTitle, 120), allocationPct: t.allocationPct,
          startDate: dates.get(t.id)?.start_date ?? null, endDate: dates.get(t.id)?.end_date ?? null,
          // From the person's staff record, when there is one.
          supervisor: clip(t.supervisor, 200), joinedOn: t.joinedOn, contractUntil: t.contractEnd, contractStatus: t.contract.status,
          // Staff cost is present only when the database returned it to this person.
          ...(t.compensationVisible && t.monthlyCost !== null ? { monthlyCost: money(t.monthlyCost), costCurrency: t.currency } : {}),
        })),
        ...(d.team.length > MAX_TEAM ? { teamNote: `Only ${MAX_TEAM} of ${d.team.length} team members are listed.` } : {}),
      },
    };
  },
};

const MAX_STAFF_LISTED = 150;

const listStaff: AssistantTool = {
  name: "list_staff",
  description: `The staff the person can see (everyone for Finance & Operations and the Executive Director, the lab for a PI, the project teams for a Project Lead): name, position, employment type, lab or unit, supervisor, date joined, contract end date with its status (active, ending_soon, ended, open_ended) and days left, and the projects each works on with allocation %. Pay is never included. Call this for questions about who is on a team, someone's position, supervisor or contract, how many people a lab or unit has, or whose contract ends soon. At most ${MAX_STAFF_LISTED} people are returned.`,
  input_schema: {
    type: "object",
    properties: {
      lab_code: { type: "string", description: "Only people of the lab with this code." },
      unit: { type: "string", description: "Only people of this unit, e.g. Operations." },
      project_code: { type: "string", description: "Only people on the team of the project with this code." },
      search: { type: "string", description: "Only people whose name, position or supervisor contains this text (case is ignored)." },
      contract: { type: "string", enum: ["ending_soon", "ended", "needs_attention"], description: "Only people whose contract is ending within 60 days, has ended, or either (needs_attention)." },
      include_former: { type: "boolean", description: "Also list people who have left. Default false." },
    },
    additionalProperties: false,
  },
  async run(input, { user, today }) {
    const lab = text(input.lab_code).toLowerCase(), unit = text(input.unit).toLowerCase(), project = text(input.project_code).toLowerCase(), search = text(input.search).toLowerCase(), contract = text(input.contract);
    const { staff, labs } = await withUser(user.id, async (q) => ({ staff: await loadStaff(q, today), labs: await loadLabs(q) }));
    const labCode = new Map(labs.map((l) => [l.id, l.code]));
    const hits = staff.filter((p) => {
      if (!p.active && input.include_former !== true) return false;
      if (lab && (p.labId ? labCode.get(p.labId)?.toLowerCase() : "") !== lab) return false;
      if (unit && p.unit?.toLowerCase() !== unit) return false;
      if (project && !p.projects.some((pr) => pr.code.toLowerCase() === project)) return false;
      if (search && ![p.name, p.position, p.supervisor].some((v) => v?.toLowerCase().includes(search))) return false;
      if (contract === "needs_attention" ? !["ending_soon", "ended"].includes(p.contract.status) : contract && p.contract.status !== contract) return false;
      return true;
    });
    return {
      data: {
        asOf: toISODate(today), matching: hits.length, shown: Math.min(hits.length, MAX_STAFF_LISTED),
        ...(hits.length > MAX_STAFF_LISTED ? { note: `Only the first ${MAX_STAFF_LISTED} are shown. Narrow the filters to see the rest.` } : {}),
        byGroup: Object.fromEntries([...groupBy(hits, (p) => p.group).entries()].map(([g, ps]) => [g, ps.length])),
        staff: hits.slice(0, MAX_STAFF_LISTED).map((p) => ({
          name: clip(p.name, 200), position: clip(p.position, 120), employmentType: p.employmentType, lab: p.labName, labCode: p.labId ? labCode.get(p.labId) ?? null : null, unit: clip(p.unit, 80),
          supervisor: clip(p.supervisor, 200), joinedOn: p.joinedOn, contractUntil: p.contractEnd, contractStatus: p.contract.status, daysLeft: p.contract.daysLeft,
          ...(p.active ? {} : { active: false }), ...(p.notes ? { notes: clip(p.notes, 200) } : {}),
          projects: p.projects.map((pr) => ({ code: pr.code, role: clip(pr.roleTitle, 120), allocationPct: pr.allocationPct })),
        })),
      },
    };
  },
};

const amounts = (a: OperationsAmounts) => ({
  budgetForYear: money(a.budget), budgetToDate: money(a.budgetToDate), actualToDate: money(a.actual),
  byQuarter: a.quarters.map((q, i) => ({ quarter: FISCAL_QUARTER_LABEL[(i + 1) as 1 | 2 | 3 | 4], budget: money(q.budget), actual: money(q.actual) })),
});

const operationsOverview: AssistantTool = {
  name: "operations_overview",
  description: "The institutional (non-project) budget of the Operations unit for one fiscal year, in NPR: budget per category and budget line for the year and per fiscal quarter (Aug–Oct, Nov–Jan, Feb–Apr, May–Jul), budget and actual for the months closed so far, the income that funds operations, and the headline figures of the annual audited accounts. Call this for questions about operations costs, overhead, the budget plan for the year or a quarter, or the audited accounts. Operations staff are listed by list_staff with unit Operations.",
  input_schema: {
    type: "object",
    properties: { fiscal_year: { type: "string", description: "Fiscal year as stored, e.g. 2083/84. Leave out for the current fiscal year." } },
    additionalProperties: false,
  },
  availableTo: (user) => isOrgWide(user.role),
  async run(input, { user, today }) {
    const closed = trendWindow(today).currentPeriod;
    const data = await withUser(user.id, async (q) => {
      const { years, current } = await loadOperationsYears(q);
      const asked = text(input.fiscal_year);
      const year = asked && years.includes(asked) ? asked : years.includes(current) ? current : years[0] ?? current;
      return { years, year, asked, ops: await loadOperations(q, year), accounts: await loadAnnualAccounts(q) };
    });
    const s = summariseOperations(data.ops.rows, closed);
    return {
      data: {
        fiscalYear: data.year, fiscalYearsAvailable: data.years, currency: "NPR", actualsCountedThrough: closed.slice(0, 7),
        ...(data.asked && data.asked !== data.year ? { note: `There are no operations figures for ${clip(data.asked, 20)}; showing ${data.year}.` } : {}),
        ...(data.ops.rows.length === 0 ? { empty: "No operations budget has been entered." } : {}),
        ...(s.hasActuals ? {} : { actualsNote: "No actual spending has been entered for this year: only the budget plan is known. Do not present zero as money spent." }),
        costs: amounts(s.expense), income: amounts(s.income), netBudgetForYear: money(s.netBudget),
        categories: s.categories.map((c) => ({ category: c.category, kind: c.kind, ...amounts(c), lines: c.lines.map((l) => ({ line: clip(l.line, 120), budgetForYear: money(l.budget), budgetToDate: money(l.budgetToDate), actualToDate: money(l.actual) })) })),
        sources: data.ops.notes.map((n) => clip(n.note, 200)),
        annualAccounts: { fiscalYears: data.accounts.years, lines: data.accounts.lines.map((l) => ({ line: clip(l.line, 120), section: l.section, audited: l.audited, amounts: l.amounts })) },
      },
    };
  },
};

// ---- The one write tool: propose, never save --------------------------------

/** JSON Schema for one template field, generated from its definition so the two cannot drift. */
function fieldSchema(f: FieldSpec): Record<string, unknown> {
  const description = `${f.header}${f.required ? " (required)" : ""}. ${f.help}`;
  switch (f.type) {
    case "number":
      return { type: "number", description, ...(f.min !== undefined ? { minimum: f.min } : {}), ...(f.max !== undefined ? { maximum: f.max } : {}) };
    case "boolean":
      return { type: "boolean", description };
    case "enum":
      return { type: "string", enum: [...(f.options ?? [])], description };
    default: // text, date (YYYY-MM-DD) and month (YYYY-MM) travel as text
      return { type: "string", description };
  }
}

function proposeSchema(): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    summary: { type: "string", description: "One or two plain sentences saying what would change, for the person to read on the proposal card (e.g. “Set the December 2026 forecast of AIM-2026-01 to 250,000”)." },
  };
  for (const spec of ENTRY_SHEETS) {
    properties[spec.entity] = {
      type: "array",
      description: `Rows for the ${spec.sheet} sheet. ${spec.description} An existing ${spec.noun} is recognised by ${spec.matchedBy} and updated; otherwise a new one is added.${spec.financeOnly ? " Only Finance & Operations may enter this sheet." : ""}`,
      items: {
        type: "object",
        properties: Object.fromEntries(spec.fields.map((f) => [f.key, fieldSchema(f)])),
        required: spec.fields.filter((f) => f.required).map((f) => f.key),
        additionalProperties: false,
      },
    };
  }
  return { type: "object", properties, required: ["summary"], additionalProperties: false };
}

const SHEET_KEYS: ReadonlySet<string> = new Set(ENTRY_SHEETS.map((s) => s.entity));

const proposeChangesTool: AssistantTool = {
  name: "propose_changes",
  description: `Prepare a change to PMIS data for the person to approve. This is the only way to change anything, and it does not save: the rows are validated exactly as an Excel upload on the Data Entry page would be, and when they pass, the person is shown a card listing them with Apply and Discard buttons. Nothing is saved unless the person presses Apply. Give the rows per sheet, each row keyed by the field names below; leave out every field that should stay as it is (a field left out is never changed or cleared). Records cannot be deleted this way. At most ${MAX_PROPOSAL_ROWS} rows per call. If validation fails you get the problems back and no card is shown.`,
  input_schema: proposeSchema(),
  availableTo: (user) => canEnterData(user.role),
  async run(input, ctx) {
    const rejected = (problems: unknown[], total = problems.length): ToolOutput => ({
      data: { status: "rejected", saved: false, problems: problems.slice(0, MAX_ISSUES_REPORTED), problemsTotal: total, note: "Nothing was saved and no proposal card was shown." },
      isError: true,
    });
    if (ctx.proposals.length >= MAX_PROPOSALS_PER_MESSAGE) return rejected([`At most ${MAX_PROPOSALS_PER_MESSAGE} proposals can be prepared per message. Ask the person to review the ones already shown.`]);

    const summary = cleanSummary(input.summary);
    const { rows, problems } = normalizeRows(input);
    if (!summary) problems.unshift("summary is required: say in a sentence what would change.");
    for (const key of Object.keys(input)) {
      if (key !== "summary" && !SHEET_KEYS.has(key)) problems.push(`Unknown sheet "${key}". Sheets: ${[...SHEET_KEYS].join(", ")}.`);
    }
    if (problems.length) return rejected(problems);

    const { outcome, view } = await proposeChanges(ctx.user, summary, rows);
    if (!view) {
      // Row numbers count the heading row; report the position in the list the model sent.
      return rejected(outcome.issues.map((i) => ({ sheet: i.sheet, item: i.row && i.row > 1 ? i.row - 1 : null, field: i.field, problem: i.message })), outcome.issuesTotal);
    }
    ctx.proposals.push(view);
    return {
      data: {
        status: "ready_for_review", saved: false, proposal_id: view.id,
        sheets: view.sheets.map((s) => ({ sheet: s.sheet, rows: s.rows, to_add: s.toAdd, to_update: s.toUpdate })),
        note: "Nothing has been saved. The person now sees a card with these rows and Apply / Discard buttons; the change is saved only if they press Apply within 15 minutes.",
      },
    };
  },
};

// ---- Registry ---------------------------------------------------------------

export const ASSISTANT_TOOLS: AssistantTool[] = [portfolioSummary, listProjects, getProject, listStaff, operationsOverview, proposeChangesTool];

/** The tools offered to this person, in the form the Claude API expects. */
export function toolDefinitions(user: CurrentUser): ClaudeTool[] {
  return ASSISTANT_TOOLS.filter((t) => !t.availableTo || t.availableTo(user)).map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
}

/** Run one tool call. Never throws: a failure is reported back to the model as an error result. */
export async function runTool(name: string, input: unknown, ctx: ToolContext): Promise<{ content: string; isError: boolean }> {
  const fail = (message: string) => ({ content: JSON.stringify({ error: message }), isError: true });
  const tool = ASSISTANT_TOOLS.find((t) => t.name === name && (!t.availableTo || t.availableTo(ctx.user)));
  if (!tool) return fail(`There is no tool named "${clip(name, 60)}".`);
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("The tool input must be an object.");
  try {
    const out = await tool.run(input as Record<string, unknown>, ctx);
    const content = JSON.stringify(out.data);
    if (content.length > MAX_TOOL_RESULT_CHARS) return fail("The result is too large to return. Narrow the request (for example with a filter) and try again.");
    return { content, isError: out.isError === true };
  } catch (err) {
    console.error(`[assistant] tool ${tool.name} failed:`, err);
    return fail("The tool could not be run because of an internal error. Tell the person the information could not be retrieved just now.");
  }
}
