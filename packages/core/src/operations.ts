/**
 * Operations rules (business rule, not UI): how the institutional budget is
 * grouped and totalled. Budget and Actual stay separate facts, as on projects.
 *
 * The fiscal year runs from mid-July to mid-July. Figures are kept by calendar
 * month, so a fiscal year is shown as the twelve whole months August to July,
 * in four quarters.
 */

export type OperationsKind = "expense" | "income";

export interface OperationsRow {
  line: string;
  period: string;        // ISO date, first day of month
  category: string | null;
  kind: OperationsKind;
  budget: number;
  actual: number;
}

export type FiscalQuarter = 1 | 2 | 3 | 4;

/** Quarter of the fiscal year a month falls in: Aug–Oct, Nov–Jan, Feb–Apr, May–Jul. */
export function fiscalQuarter(period: string): FiscalQuarter {
  const m = Number(period.slice(5, 7));
  if (m >= 8 && m <= 10) return 1;
  if (m >= 11 || m === 1) return 2;
  if (m >= 2 && m <= 4) return 3;
  return 4;
}

export const FISCAL_QUARTER_LABEL: Record<FiscalQuarter, string> = { 1: "Q1 · Aug–Oct", 2: "Q2 · Nov–Jan", 3: "Q3 · Feb–Apr", 4: "Q4 · May–Jul" };

export interface OperationsAmounts {
  /** Budget for the whole year. */
  budget: number;
  /** Budget for the months closed so far (up to and including `closedPeriod`). */
  budgetToDate: number;
  /** Actual booked in the months closed so far. */
  actual: number;
  /** Budget and actual per fiscal quarter, Q1 first. */
  quarters: { budget: number; actual: number }[];
}

export interface OperationsLine extends OperationsAmounts { line: string; category: string; kind: OperationsKind }
export interface OperationsCategory extends OperationsAmounts { category: string; kind: OperationsKind; lines: OperationsLine[] }

export interface OperationsSummary {
  categories: OperationsCategory[];
  expense: OperationsAmounts;
  income: OperationsAmounts;
  /** Income less expense: positive means operations are funded. */
  netBudget: number;
  netActual: number;
  /** False when no actual has been entered at all (the ledger is not loaded yet). */
  hasActuals: boolean;
}

const empty = (): OperationsAmounts => ({ budget: 0, budgetToDate: 0, actual: 0, quarters: [1, 2, 3, 4].map(() => ({ budget: 0, actual: 0 })) });

function add(into: OperationsAmounts, r: OperationsRow, closedPeriod: string) {
  const q = into.quarters[fiscalQuarter(r.period) - 1];
  into.budget += r.budget; q.budget += r.budget;
  if (r.period <= closedPeriod) { into.budgetToDate += r.budget; into.actual += r.actual; q.actual += r.actual; }
}

/**
 * Total one fiscal year of operations rows by category and line.
 * `closedPeriod` is the last closed month (first day, ISO): actuals after it are not counted.
 */
export function summariseOperations(rows: OperationsRow[], closedPeriod: string): OperationsSummary {
  const cats = new Map<string, OperationsCategory>();
  const totals = { expense: empty(), income: empty() };
  for (const r of rows) {
    const category = r.category?.trim() || "Other";
    const ck = `${r.kind}|${category.toLowerCase()}`;
    let c = cats.get(ck);
    if (!c) { c = { ...empty(), category, kind: r.kind, lines: [] }; cats.set(ck, c); }
    let l = c.lines.find((x) => x.line === r.line);
    if (!l) { l = { ...empty(), line: r.line, category, kind: r.kind }; c.lines.push(l); }
    add(l, r, closedPeriod); add(c, r, closedPeriod); add(totals[r.kind], r, closedPeriod);
  }
  const categories = [...cats.values()].sort((a, b) => (a.kind === b.kind ? b.budget - a.budget : a.kind === "expense" ? -1 : 1));
  for (const c of categories) c.lines.sort((a, b) => b.budget - a.budget);
  return {
    categories, expense: totals.expense, income: totals.income,
    netBudget: totals.income.budget - totals.expense.budget,
    netActual: totals.income.actual - totals.expense.actual,
    hasActuals: rows.some((r) => r.actual !== 0),
  };
}
