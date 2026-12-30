import "server-only";
import { contractState, type ContractState, type OperationsRow } from "@naamii/core";
import type { Queryable } from "../db";

/**
 * DATA ACCESS LAYER — staff directory, operations budget and annual accounts.
 * Everything is read under the caller's Row Level Security: a PI gets the
 * people of their lab, a Project Lead the people on their project teams, and
 * only Finance & Operations and the Executive Director get the operations
 * budget. Derived figures (contract state, totals) come from @naamii/core.
 */

export interface StaffProject { id: string; code: string; name: string; roleTitle: string | null; allocationPct: number | null }

export interface StaffMember {
  id: string;
  name: string;
  position: string | null;
  employmentType: string | null;
  labId: string | null;
  labName: string | null;
  unit: string | null;
  /** Heading the person is listed under: the lab, else the unit. */
  group: string;
  joinedOn: string | null;
  contractEnd: string | null;
  contract: ContractState;
  supervisor: string | null;
  email: string | null;
  active: boolean;
  notes: string | null;
  projects: StaffProject[];
}

interface StaffQueryRow {
  id: string; name: string; position: string | null; employment_type: string | null; lab_id: string | null; lab_name: string | null; unit: string | null;
  joined_on: string | null; contract_end: string | null; supervisor: string | null; email: string | null; active: boolean; notes: string | null;
  projects: StaffProject[];
}

/** The people the caller may see, each with the visible projects they work on. */
export async function loadStaff(q: Queryable, today: Date, filter: { labId?: string; unit?: string; activeOnly?: boolean } = {}): Promise<StaffMember[]> {
  const where: string[] = [], params: unknown[] = [];
  if (filter.labId) { params.push(filter.labId); where.push(`s.lab_id = $${params.length}`); }
  if (filter.unit) { params.push(filter.unit); where.push(`lower(s.unit) = lower($${params.length})`); }
  if (filter.activeOnly) where.push("s.active");
  const { rows } = await q.query<StaffQueryRow>(
    `SELECT s.id, s.name, s.position, s.employment_type, s.lab_id, l.name AS lab_name, s.unit, s.joined_on, s.contract_end,
            COALESCE(sup.name, s.supervisor_name) AS supervisor, s.email, s.active, s.notes,
            COALESCE((SELECT json_agg(json_build_object('id', p.id, 'code', p.code, 'name', p.name, 'roleTitle', m.role_title, 'allocationPct', m.allocation_pct) ORDER BY p.code)
                      FROM project_team_members m JOIN projects p ON p.id = m.project_id WHERE m.staff_id = s.id), '[]'::json) AS projects
     FROM staff s
     LEFT JOIN labs l    ON l.id = s.lab_id
     LEFT JOIN staff sup ON sup.id = s.supervisor_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""}
     ORDER BY s.name`, params);
  return rows.map((r) => ({
    id: r.id, name: r.name, position: r.position, employmentType: r.employment_type, labId: r.lab_id, labName: r.lab_name, unit: r.unit,
    group: r.lab_name ?? r.unit ?? "No lab or unit recorded",
    joinedOn: r.joined_on, contractEnd: r.contract_end, contract: contractState(r.contract_end, today),
    supervisor: r.supervisor, email: r.email, active: r.active, notes: r.notes, projects: r.projects ?? [],
  }));
}

/** Fiscal years that have operations figures, latest first, and the one today falls in. */
export async function loadOperationsYears(q: Queryable): Promise<{ years: string[]; current: string }> {
  const years = await q.query<{ fiscal_year: string }>("SELECT DISTINCT fiscal_year FROM operations_financials WHERE fiscal_year IS NOT NULL ORDER BY fiscal_year DESC");
  const cur = await q.query<{ fy: string }>("SELECT app.fiscal_year_label((date_trunc('month', current_date))::date) AS fy");
  return { years: years.rows.map((r) => r.fiscal_year), current: cur.rows[0].fy };
}

export interface OperationsNote { note: string; lines: number }

/** One fiscal year of the operations budget (empty for roles that may not see it). */
export async function loadOperations(q: Queryable, fiscalYear: string): Promise<{ rows: OperationsRow[]; notes: OperationsNote[]; lastUpdated: string | null }> {
  const { rows } = await q.query<{ line: string; period: string; category: string | null; kind: "expense" | "income"; budget: number; actual: number; notes: string | null; updated_at: Date }>(
    `SELECT line, financial_period AS period, category, kind, budget, actual, notes, updated_at
     FROM operations_financials WHERE fiscal_year = $1 ORDER BY financial_period, line`, [fiscalYear]);
  const notes = new Map<string, number>();
  for (const r of rows) if (r.notes) notes.set(r.notes, (notes.get(r.notes) ?? 0) + 1);
  const last = rows.reduce<Date | null>((m, r) => (!m || r.updated_at > m ? r.updated_at : m), null);
  return {
    rows: rows.map((r) => ({ line: r.line, period: r.period, category: r.category, kind: r.kind, budget: r.budget, actual: r.actual })),
    notes: [...notes].map(([note, lines]) => ({ note, lines })),
    lastUpdated: last ? new Date(last).toISOString() : null,
  };
}

export interface AccountsLine { line: string; section: string; amounts: Record<string, number>; audited: boolean }

/** Headline figures of the annual accounts: one row per line, one amount per fiscal year (latest year first). */
export async function loadAnnualAccounts(q: Queryable): Promise<{ years: string[]; lines: AccountsLine[]; notes: string[] }> {
  const { rows } = await q.query<{ fiscal_year: string; line: string; section: string; amount: number; audited: boolean; notes: string | null }>(
    "SELECT fiscal_year, line, section, amount, audited, notes FROM annual_accounts ORDER BY source_row NULLS LAST, line");
  const years = [...new Set(rows.map((r) => r.fiscal_year))].sort().reverse();
  const lines = new Map<string, AccountsLine>();
  for (const r of rows) {
    const l = lines.get(r.line) ?? { line: r.line, section: r.section, amounts: {}, audited: true };
    l.amounts[r.fiscal_year] = r.amount;
    l.audited = l.audited && r.audited;
    lines.set(r.line, l);
  }
  return { years, lines: [...lines.values()], notes: [...new Set(rows.map((r) => r.notes).filter((n): n is string => !!n))] };
}
