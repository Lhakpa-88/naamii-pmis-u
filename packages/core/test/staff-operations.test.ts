import { describe, expect, it } from "vitest";
import { contractState, fiscalQuarter, navItemsFor, parseRecord, sheetFor, summariseOperations, type OperationsRow } from "../src/index.js";

const today = new Date(Date.UTC(2026, 11, 30)); // 30 Dec 2026

describe("contract state", () => {
  it("flags a contract that ends within 60 days, and one that has ended", () => {
    expect(contractState("2027-07-15", today)).toEqual({ status: "active", daysLeft: 197 });
    expect(contractState("2027-02-28", today).status).toBe("ending_soon");
    expect(contractState("2026-12-30", today)).toEqual({ status: "ending_soon", daysLeft: 0 });
    expect(contractState("2026-12-14", today)).toEqual({ status: "ended", daysLeft: -16 });
    expect(contractState(null, today)).toEqual({ status: "open_ended", daysLeft: null });
  });
});

describe("staff, operations and accounts sheets", () => {
  it("are entered by Finance & Operations only and do not belong to a project", () => {
    for (const e of ["staff", "operations", "accounts"] as const) {
      expect(sheetFor(e).financeOnly).toBe(true);
      expect(sheetFor(e).scope).toBe("organisation");
      expect(sheetFor(e).fields.filter((f) => sheetFor(e).keys.includes(f.key)).every((f) => f.required)).toBe(true);
    }
  });

  it("rejects a contract that ends before the person joined, and a malformed e-mail", () => {
    const r = parseRecord(sheetFor("staff"), { name: "A Person", joined_on: "2026-05-01", contract_end: "2026-04-30", email: "not-an-email", employment_type: "Intern" });
    expect(r.values.employment_type).toBe("intern");
    expect(r.errors.map((e) => e.field)).toEqual(["Contract until", "Email"]);
    expect(parseRecord(sheetFor("staff"), { name: "A Person", joined_on: "2026-05-01", contract_end: "2027-04-30", email: "a.person@example.org" }).errors).toEqual([]);
  });
});

describe("operations budget", () => {
  const row = (line: string, period: string, budget: number, actual = 0, category = "Office", kind: "expense" | "income" = "expense"): OperationsRow => ({ line, period: `${period}-01`, category, kind, budget, actual });

  it("puts August to July into four fiscal quarters", () => {
    expect(["2026-08", "2026-10", "2026-11", "2027-01", "2027-02", "2027-04", "2027-05", "2027-07"].map((m) => fiscalQuarter(`${m}-01`))).toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
  });

  it("totals by category and line, keeps budget and actual apart, and counts actuals for closed months only", () => {
    const s = summariseOperations([
      row("Rent", "2026-08", 100, 90), row("Rent", "2026-11", 100, 110), row("Rent", "2026-12", 100, 999), row("Rent", "2027-06", 100),
      row("Staff", "2026-08", 500, 400, "Personnel"),
      row("Overhead recovered", "2026-08", 700, 650, "Income", "income"),
    ], "2026-11-01");
    expect(s.categories.map((c) => [c.kind, c.category, c.budget])).toEqual([["expense", "Personnel", 500], ["expense", "Office", 400], ["income", "Income", 700]]);
    expect(s.expense).toMatchObject({ budget: 900, budgetToDate: 700, actual: 600 });
    expect(s.categories[1].quarters.map((q) => [q.budget, q.actual])).toEqual([[100, 90], [200, 110], [0, 0], [100, 0]]);
    expect([s.netBudget, s.netActual, s.hasActuals]).toEqual([-200, 50, true]);
    expect(summariseOperations([row("Rent", "2026-08", 100)], "2026-11-01").hasActuals).toBe(false);
  });
});

describe("navigation", () => {
  it("shows Staff and Operations to org-wide roles, the team to PIs and Project Leads, and the assistant to everyone", () => {
    const hrefs = (role: Parameters<typeof navItemsFor>[0]) => navItemsFor(role).map((n) => n.href);
    for (const role of ["ed", "admin"] as const) expect(hrefs(role)).toEqual(expect.arrayContaining(["/staff", "/operations", "/assistant"]));
    for (const role of ["pi", "project_lead"] as const) {
      expect(hrefs(role)).toEqual(expect.arrayContaining(["/staff", "/assistant"]));
      expect(hrefs(role)).not.toContain("/operations");
    }
  });
});
