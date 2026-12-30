import Link from "next/link";
import { FISCAL_QUARTER_LABEL, enumLabel, summariseOperations, type FiscalQuarter, type OperationsAmounts } from "@naamii/core";
import { requireRole } from "@/lib/auth/current-user";
import { withUser } from "@/lib/db";
import { loadAnnualAccounts, loadOperations, loadOperationsYears, loadStaff } from "@/lib/data/staff";
import { trendWindow } from "@/lib/data/window";
import { formatDateTime, formatMoney, formatMonth, formatPct } from "@/lib/format";
import { StaffTable } from "@/components/staff/staff-table";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { KpiCard } from "@/components/ui/kpi-card";
import { EmptyState, PageHeader } from "@/components/ui/page-header";

export const metadata = { title: "Operations" };

const QUARTERS: FiscalQuarter[] = [1, 2, 3, 4];
const money = (n: number) => formatMoney(n, "NPR", { withCode: false });
const TH = "px-3 py-2 text-right font-semibold";
const TD = "tnum whitespace-nowrap px-3 py-2 text-right";

function AmountCells({ a, showActual }: { a: OperationsAmounts; showActual: boolean }) {
  return (
    <>
      {a.quarters.map((q, i) => <td key={i} className={TD}>{q.budget ? money(q.budget) : <span className="text-cool">—</span>}</td>)}
      <td className={`${TD} font-medium text-ink`}>{money(a.budget)}</td>
      <td className={TD}>{money(a.budgetToDate)}</td>
      <td className={TD}>{showActual ? money(a.actual) : <span className="text-cool">—</span>}</td>
    </>
  );
}

export default async function OperationsPage({ searchParams }: { searchParams: Promise<{ fy?: string }> }) {
  // Institution-level money: Finance & Operations and the Executive Director. The database enforces the same rule.
  const user = await requireRole("admin", "ed");
  const { fy } = await searchParams;
  const today = new Date();
  const closed = trendWindow(today).currentPeriod;

  const data = await withUser(user.id, async (q) => {
    const { years, current } = await loadOperationsYears(q);
    const year = fy && years.includes(fy) ? fy : years.includes(current) ? current : years[0] ?? current;
    return { years, year, ops: await loadOperations(q, year), team: await loadStaff(q, today, { unit: "Operations", activeOnly: true }), accounts: await loadAnnualAccounts(q) };
  });
  const { years, year, ops, team, accounts } = data;
  const s = summariseOperations(ops.rows, closed);
  const used = s.expense.budgetToDate > 0 ? (s.expense.actual / s.expense.budgetToDate) * 100 : null;

  return (
    <>
      <PageHeader
        title="Operations"
        subtitle={`The institutional budget — staff and running costs that support every lab and project — for fiscal year ${year}, shown as August to July.`}
        crumbs={[{ label: "NAAMII", href: "/" }, { label: "Operations" }]}
        actions={years.length > 1 ? (
          <nav aria-label="Fiscal year" className="flex gap-1 text-[12.5px]">
            {years.map((y) => <Link key={y} href={`/operations?fy=${encodeURIComponent(y)}`} aria-current={y === year ? "page" : undefined} className={`rounded-full border px-3 py-1 font-medium ${y === year ? "border-ink bg-ink text-white" : "border-cool-300 bg-white text-ink hover:bg-cool-100"}`}>{y}</Link>)}
          </nav>
        ) : null}
      />

      {ops.rows.length === 0 ? <EmptyState title="No operations budget has been entered yet" body="It is loaded by the data agent, imported on the Operations sheet under Data Entry, or entered through the assistant." /> : (
        <>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
            <KpiCard label="Budget for the year" value={formatMoney(s.expense.budget, "NPR", { compact: true })} sub="Operating and capital costs" />
            <KpiCard label="Budget to date" value={formatMoney(s.expense.budgetToDate, "NPR", { compact: true })} sub={`Through ${formatMonth(closed)}`} />
            <KpiCard label="Actual to date" value={s.hasActuals ? formatMoney(s.expense.actual, "NPR", { compact: true }) : "—"} sub={s.hasActuals ? `${formatPct(used)} of budget to date` : "Not entered yet"} emphasis={used !== null && s.hasActuals && used > 100 ? "critical" : undefined} />
            <KpiCard label="Income budgeted" value={formatMoney(s.income.budget, "NPR", { compact: true })} sub="Mostly overhead from projects" />
            <KpiCard label="Net for the year" value={formatMoney(s.netBudget, "NPR", { compact: true })} sub="Budgeted income less costs" emphasis={s.netBudget < 0 ? "critical" : undefined} />
          </div>

          {s.hasActuals ? null : (
            <p role="status" className="mt-5 rounded-card border border-[#f3d9a4] bg-[#fff6e5] px-5 py-3 text-[13px] text-ink">
              Actual operations spending has not been entered for this year, so only the budget plan is shown. Enter the monthly actuals per budget line on the Operations sheet under Data Entry, or ask the assistant to record them.
            </p>
          )}

          <Card className="mt-5">
            <CardHeader title="Budget plan by quarter" subtitle="NPR · budget per fiscal quarter, the full year, and budget against actual for the months closed so far" />
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead className="bg-cool-100 text-[11.5px] uppercase tracking-wide text-grey">
                  <tr>
                    <th scope="col" className="px-5 py-2 text-left font-semibold">Budget line</th>
                    {QUARTERS.map((q) => <th key={q} scope="col" className={TH}>{FISCAL_QUARTER_LABEL[q]}</th>)}
                    <th scope="col" className={TH}>Year</th>
                    <th scope="col" className={TH}>Budget to date</th>
                    <th scope="col" className={TH}>Actual to date</th>
                  </tr>
                </thead>
                {(["expense", "income"] as const).map((kind) => {
                  const cats = s.categories.filter((c) => c.kind === kind);
                  if (cats.length === 0) return null;
                  return (
                    <tbody key={kind}>
                      <tr className="border-t-2 border-cool-300 bg-white"><th scope="colgroup" colSpan={8} className="px-5 pb-1 pt-3 text-left text-[11.5px] font-semibold uppercase tracking-wide text-grey">{kind === "expense" ? "Costs" : "Income that funds operations"}</th></tr>
                      {cats.map((c) => (
                        <FragmentRows key={c.category} category={c.category} a={c} showActual={s.hasActuals} lines={c.lines} />
                      ))}
                      <tr className="border-t border-cool-300 bg-cool-100 font-semibold text-ink">
                        <th scope="row" className="px-5 py-2 text-left">{kind === "expense" ? "Total costs" : "Total income"}</th>
                        <AmountCells a={kind === "expense" ? s.expense : s.income} showActual={s.hasActuals} />
                      </tr>
                    </tbody>
                  );
                })}
              </table>
            </div>
            {ops.notes.length ? <p className="border-t border-cool-200 px-5 py-3 text-[12px] text-grey">Sources: {ops.notes.map((n) => n.note).join(" · ")}. Last updated {formatDateTime(ops.lastUpdated)}.</p> : null}
          </Card>
        </>
      )}

      <div className="mt-5 grid gap-5 xl:grid-cols-2">
        <Card>
          <CardHeader title="Operations team" subtitle="Support staff for all labs and projects · pay is shown only as the budget line above" />
          {team.length === 0 ? <CardBody><p className="text-[13px] text-grey">No staff are recorded in the Operations unit yet.</p></CardBody> : <StaffTable people={team} showProjects={false} />}
        </Card>
        <Card>
          <CardHeader title="Annual accounts" subtitle="Headline figures from the audited financial statements · NPR" />
          {accounts.lines.length === 0 ? <CardBody><p className="text-[13px] text-grey">No annual accounts have been entered yet.</p></CardBody> : (
            <>
              <table className="w-full text-[13px]">
                <thead className="bg-cool-100 text-[11.5px] uppercase tracking-wide text-grey">
                  <tr><th scope="col" className="px-5 py-2 text-left font-semibold">Line</th>{accounts.years.map((y) => <th key={y} scope="col" className={TH}>FY {y}</th>)}</tr>
                </thead>
                <tbody>
                  {accounts.lines.map((l, i) => (
                    <tr key={l.line} className={`border-t ${i > 0 && accounts.lines[i - 1].section !== l.section ? "border-cool-300" : "border-cool-200"}`}>
                      <th scope="row" className={`px-5 py-2 text-left ${/^total|^surplus/i.test(l.line) ? "font-semibold text-ink" : "font-normal text-ink"}`}>{l.line}{l.audited ? null : <span className="ml-2 rounded bg-cool-100 px-1.5 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide text-grey">Provisional</span>}<span className="sr-only"> ({enumLabel(l.section)})</span></th>
                      {accounts.years.map((y) => <td key={y} className={`${TD} ${(l.amounts[y] ?? 0) < 0 ? "text-critical" : ""}`}>{l.amounts[y] === undefined ? "—" : money(l.amounts[y])}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
              {accounts.notes.length ? <p className="border-t border-cool-200 px-5 py-3 text-[12px] text-grey">Source: {accounts.notes[0]}.</p> : null}
            </>
          )}
        </Card>
      </div>
    </>
  );
}

/** A category row followed by its budget lines. */
function FragmentRows({ category, a, lines, showActual }: { category: string; a: OperationsAmounts; lines: (OperationsAmounts & { line: string })[]; showActual: boolean }) {
  const single = lines.length === 1 && lines[0].line.toLowerCase() === category.toLowerCase();
  return (
    <>
      <tr className="border-t border-cool-200 bg-white font-medium text-ink">
        <th scope="row" className="px-5 py-2 text-left font-medium">{category}</th>
        <AmountCells a={a} showActual={showActual} />
      </tr>
      {single ? null : lines.map((l) => (
        <tr key={l.line} className="border-t border-cool-100 text-grey">
          <th scope="row" className="py-1.5 pl-9 pr-3 text-left font-normal">{l.line}</th>
          <AmountCells a={l} showActual={showActual} />
        </tr>
      ))}
    </>
  );
}
