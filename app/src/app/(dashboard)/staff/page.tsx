import { CONTRACT_WARNING_DAYS, groupBy, isOrgWide } from "@naamii/core";
import { requireUser } from "@/lib/auth/current-user";
import { withUser } from "@/lib/db";
import { loadStaff } from "@/lib/data/staff";
import { StaffTable } from "@/components/staff/staff-table";
import { Card, CardHeader } from "@/components/ui/card";
import { KpiCard } from "@/components/ui/kpi-card";
import { EmptyState, PageHeader } from "@/components/ui/page-header";

export const metadata = { title: "Staff" };

export default async function StaffPage() {
  const user = await requireUser();
  const today = new Date();
  // RLS decides who is listed: everyone for Finance & Operations and the ED, the lab for a PI, the project teams for a Project Lead.
  const all = await withUser(user.id, (q) => loadStaff(q, today));
  const orgWide = isOrgWide(user.role);
  const people = all.filter((p) => p.active), former = all.filter((p) => !p.active);

  const ending = people.filter((p) => p.contract.status === "ending_soon");
  const ended = people.filter((p) => p.contract.status === "ended");
  const groups = [...groupBy(people, (p) => p.group)].sort(([a, ap], [b, bp]) => Number(!ap[0].labId) - Number(!bp[0].labId) || a.localeCompare(b));
  const title = orgWide ? "Staff" : "My Team";
  const scope = orgWide ? "Everyone at NAAMII, by lab and unit." : user.role === "pi" ? "The people in your lab and on your projects." : "The people working on your projects.";

  return (
    <>
      <PageHeader title={title} subtitle={`${scope} Position, supervisor, joining date and contract end come from the HR records; pay is not shown here.`} crumbs={[{ label: "NAAMII", href: "/" }, { label: title }]} />
      {people.length === 0 ? <EmptyState title="No staff to show yet" body={orgWide ? "Staff records are loaded by the data agent or imported under Data Entry." : "No staff records are linked to your projects yet."} /> : (
        <>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <KpiCard label="People" value={String(people.length)} sub={`${groups.length} lab${groups.length === 1 ? "" : "s"} and units`} />
            <KpiCard label="On a project team" value={String(people.filter((p) => p.projects.length > 0).length)} sub="Charged to a project in PMIS" />
            <KpiCard label="Contracts ending soon" value={String(ending.length)} sub={`Within ${CONTRACT_WARNING_DAYS} days`} emphasis={ending.length ? "warning" : undefined} />
            <KpiCard label="Contracts past end date" value={String(ended.length)} sub="Renewal or exit to confirm" emphasis={ended.length ? "critical" : undefined} />
          </div>

          {ending.length + ended.length > 0 ? (
            <Card className="mt-5">
              <CardHeader title="Contracts needing attention" subtitle={`Ended, or ending within ${CONTRACT_WARNING_DAYS} days`} />
              <StaffTable people={[...ended, ...ending].sort((a, b) => (a.contractEnd ?? "").localeCompare(b.contractEnd ?? ""))} />
            </Card>
          ) : null}

          <div className="mt-5 flex flex-col gap-5">
            {groups.map(([group, members]) => (
              <Card key={group}>
                <CardHeader title={group} subtitle={`${members.length} ${members.length === 1 ? "person" : "people"}`} />
                <StaffTable people={members} />
              </Card>
            ))}
          </div>

          {former.length > 0 ? (
            <details className="mt-5 rounded-card border border-cool-200 bg-white">
              <summary className="cursor-pointer px-5 py-4 text-[15px] font-semibold text-ink">Former staff <span className="font-normal text-grey">· {former.length}</span></summary>
              <StaffTable people={former} />
            </details>
          ) : null}
        </>
      )}
      <p className="mt-5 text-[11.5px] text-grey">A person appears on a project when the staff allocation records charge their time to it. Contract dates are flagged {CONTRACT_WARNING_DAYS} days before they end.</p>
    </>
  );
}
