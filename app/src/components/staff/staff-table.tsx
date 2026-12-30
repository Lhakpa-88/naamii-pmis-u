import Link from "next/link";
import { CONTRACT_STATUS_LABEL, enumLabel, type ContractState } from "@naamii/core";
import type { StaffMember } from "@/lib/data/staff";
import { formatDate } from "@/lib/format";

/** Contract end date with a flag when it is close or has passed. */
export function ContractCell({ end, state }: { end: string | null; state: ContractState }) {
  if (state.status === "open_ended") return <span className="text-grey">Not recorded</span>;
  const flag = state.status === "ended"
    ? <span className="ml-2 rounded bg-[#fde8e8] px-1.5 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide text-critical">{CONTRACT_STATUS_LABEL.ended}</span>
    : state.status === "ending_soon"
      ? <span className="ml-2 rounded bg-[#fff6e5] px-1.5 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide text-warning">{state.daysLeft === 0 ? "Ends today" : `${state.daysLeft} days left`}</span>
      : null;
  return <span className="whitespace-nowrap"><span className={`tnum ${state.status === "ended" ? "font-semibold text-critical" : "text-ink"}`}>{formatDate(end)}</span>{flag}</span>;
}

/**
 * One table of people: who they are, what they work on, who supervises them
 * and until when their contract runs. Pay is never shown here.
 */
export function StaffTable({ people, showProjects = true }: { people: StaffMember[]; showProjects?: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px]">
        <thead className="bg-cool-100 text-[11.5px] uppercase tracking-wide text-grey">
          <tr>
            <th scope="col" className="px-5 py-2 text-left font-semibold">Name</th>
            <th scope="col" className="px-3 py-2 text-left font-semibold">Position</th>
            {showProjects ? <th scope="col" className="px-3 py-2 text-left font-semibold">Projects</th> : null}
            <th scope="col" className="px-3 py-2 text-left font-semibold">Supervisor</th>
            <th scope="col" className="px-3 py-2 text-left font-semibold">Joined</th>
            <th scope="col" className="px-3 py-2 text-left font-semibold">Contract until</th>
          </tr>
        </thead>
        <tbody>
          {people.map((p) => (
            <tr key={p.id} className={`border-t border-cool-200 align-top ${p.contract.status === "ended" && p.active ? "bg-[#fff8f8]" : ""}`}>
              <td className="min-w-[10rem] px-5 py-2">
                <span className="font-medium text-ink">{p.name}</span>
                {p.employmentType && p.employmentType !== "employee" ? <span className="ml-2 rounded bg-cool-100 px-1.5 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide text-grey">{enumLabel(p.employmentType)}</span> : null}
                {p.notes ? <p className="mt-0.5 text-[11.5px] text-grey">{p.notes}</p> : null}
              </td>
              <td className="min-w-[9rem] px-3 py-2 text-ink">{p.position ?? "—"}</td>
              {showProjects ? (
                <td className="px-3 py-2">
                  {p.projects.length === 0 ? <span className="text-grey">—</span> : (
                    <ul className="flex flex-col gap-0.5">
                      {p.projects.map((pr) => (
                        <li key={pr.id}>
                          <Link href={`/projects/${pr.id}`} className="text-ink hover:underline" title={pr.name}>{pr.code}</Link>
                          {pr.allocationPct === null ? null : <span className="tnum text-grey"> · {pr.allocationPct}%</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
              ) : null}
              <td className="px-3 py-2 text-grey">{p.supervisor ?? "—"}</td>
              <td className="tnum whitespace-nowrap px-3 py-2 text-grey">{formatDate(p.joinedOn)}</td>
              <td className="px-3 py-2"><ContractCell end={p.contractEnd} state={p.contract} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
