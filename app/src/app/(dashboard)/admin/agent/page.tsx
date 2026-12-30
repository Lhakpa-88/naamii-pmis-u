import { requireRole } from "@/lib/auth/current-user";
import { withUser } from "@/lib/db";
import { env } from "@/lib/env";
import { loadAgentRuns } from "@/lib/data/admin";
import { formatDateTime } from "@/lib/format";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { KpiCard } from "@/components/ui/kpi-card";
import { PageHeader } from "@/components/ui/page-header";

export const metadata = { title: "Data agent" };

const STATUS_TEXT: Record<string, string> = {
  success: "Data updated",
  unchanged: "Nothing new",
  partial: "Partly updated",
  failed: "Failed",
  running: "Running",
};

function StatusPill({ status }: { status: string }) {
  const tone = status === "success" ? "bg-good/10 text-good" : status === "failed" ? "bg-critical/10 text-critical" : "bg-cool-100 text-ink";
  return <span className={`rounded-full px-2 py-0.5 text-[12px] font-medium ${tone}`}>{STATUS_TEXT[status] ?? status}</span>;
}

/** "3 hours ago" style age, so a stalled agent is obvious at a glance. */
function age(from: Date, now: number): string {
  const mins = Math.max(0, Math.round((now - from.getTime()) / 60000));
  if (mins < 60) return mins <= 1 ? "just now" : `${mins} minutes ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export default async function DataAgentPage() {
  const user = await requireRole("admin");
  const { runs, files, findings } = await withUser(user.id, (q) => loadAgentRuns(q));
  const now = new Date().getTime();
  const latest = runs[0];
  const lastUpdate = runs.find((r) => r.status === "success");
  const latestFiles = latest ? files.filter((f) => f.import_run_id === latest.id) : [];
  const latestFindings = latest ? findings.filter((f) => f.import_run_id === latest.id) : [];
  const stale = latest ? now - latest.started_at.getTime() > 36 * 3600 * 1000 : false;
  const enabled = env.agentToken !== null;

  return (
    <>
      <PageHeader
        title="Data agent"
        subtitle="The agent reads the project workbooks kept in OneDrive and keeps PMIS up to date. It can only change what Finance & Operations could enter by hand, and every change it makes is in the audit trail."
        crumbs={[{ label: "NAAMII", href: "/" }, { label: "Administration" }, { label: "Data agent" }]}
      />

      {!enabled ? (
        <div role="status" className="mb-5 rounded-card border border-warning/40 bg-warning/10 px-5 py-3 text-[13px] text-ink">
          The agent is switched off on this installation: no agent token is configured (PMIS_AGENT_TOKEN). Data can still be entered under Data Entry.
        </div>
      ) : null}

      <div className="mb-5 grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="Last check"
          value={latest ? age(latest.started_at, now) : "Never"}
          sub={latest ? `${formatDateTime(latest.started_at.toISOString())} · ${STATUS_TEXT[latest.status] ?? latest.status}` : "The agent has not run yet."}
          emphasis={latest?.status === "failed" ? "critical" : stale ? "warning" : undefined}
        />
        <KpiCard
          label="Last data update"
          value={lastUpdate ? age(lastUpdate.started_at, now) : "None yet"}
          sub={lastUpdate ? formatDateTime(lastUpdate.started_at.toISOString()) : "No run has saved data yet."}
        />
        <KpiCard
          label="Source files read"
          value={latest ? String(latest.files_total) : "0"}
          sub={latest ? `${latest.files_changed} changed · ${latest.files_unchanged} unchanged · ${latest.files_failed} failed` : undefined}
          emphasis={latest && latest.files_failed > 0 ? "critical" : undefined}
        />
        <KpiCard
          label="Needs your attention"
          value={String(latestFindings.length)}
          sub={latestFindings.length ? "Listed below, from the last check." : "Nothing open from the last check."}
          emphasis={latestFindings.length ? "warning" : undefined}
        />
      </div>

      {stale ? (
        <div role="status" className="mb-5 rounded-card border border-warning/40 bg-warning/10 px-5 py-3 text-[13px] text-ink">
          The agent last ran {age(latest.started_at, now)}. It runs from the Finance &amp; Operations computer, so it only runs while that computer and the Claude app are on.
        </div>
      ) : null}

      <div className="grid gap-5">
        <Card>
          <CardHeader title="Needs your attention" subtitle="What the agent could not decide by itself in its last check. Nothing here was guessed into the data." />
          {latestFindings.length === 0 ? (
            <CardBody><p className="text-[13px] text-grey">{latest ? "Nothing open." : "The agent has not run yet."}</p></CardBody>
          ) : (
            <table className="w-full text-[13px]">
              <thead className="bg-cool-100 text-[11.5px] uppercase tracking-wide text-grey">
                <tr><th className="px-5 py-2 text-left font-semibold">Where</th><th className="px-3 py-2 text-left font-semibold">What</th><th className="px-3 py-2 text-left font-semibold">Detail</th></tr>
              </thead>
              <tbody>
                {latestFindings.map((f) => (
                  <tr key={f.id} className="border-t border-cool-200 align-top">
                    <td className="px-5 py-2 text-ink">{f.source_file}{f.source_sheet ? <span className="text-grey"> · {f.source_sheet}{f.source_row ? ` / row ${f.source_row}` : ""}</span> : null}</td>
                    <td className="whitespace-nowrap px-3 py-2 font-semibold text-ink">{f.error_code.replace(/_/g, " ").toLowerCase()}</td>
                    <td className="px-3 py-2 text-ink">{f.field ? <span className="text-grey">{f.field}: </span> : null}{f.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <Card>
          <CardHeader title="Source files" subtitle="What the agent read in its last check, and how many PMIS rows each file supplied." />
          {latestFiles.length === 0 ? (
            <CardBody><p className="text-[13px] text-grey">No source files recorded yet.</p></CardBody>
          ) : (
            <table className="w-full text-[13px]">
              <thead className="bg-cool-100 text-[11.5px] uppercase tracking-wide text-grey">
                <tr><th className="px-5 py-2 text-left font-semibold">File</th><th className="px-3 py-2 text-left font-semibold">Folder</th><th className="px-3 py-2 text-left font-semibold">Result</th><th className="px-3 py-2 text-right font-semibold">Rows</th><th className="px-3 py-2 text-left font-semibold">Note</th></tr>
              </thead>
              <tbody>
                {latestFiles.map((f, i) => (
                  <tr key={i} className="border-t border-cool-200 align-top">
                    <td className="px-5 py-2 text-ink">{f.source_file}</td>
                    <td className="px-3 py-2 text-grey">{f.source_path ?? "—"}</td>
                    <td className={`whitespace-nowrap px-3 py-2 ${f.status === "failed" ? "font-semibold text-critical" : "text-grey"}`}>{f.status === "success" ? "read" : f.status}</td>
                    <td className="tnum px-3 py-2 text-right text-ink">{f.rows_upserted}</td>
                    <td className="px-3 py-2 text-grey">{f.message ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <Card>
          <CardHeader title="Run history" subtitle="Most recent first" />
          {runs.length === 0 ? <CardBody><p className="text-[13px] text-grey">No runs yet.</p></CardBody> : runs.map((r) => {
            const open = findings.filter((f) => f.import_run_id === r.id).length;
            return (
              <div key={r.id} className="flex flex-wrap items-center gap-x-6 gap-y-1 border-t border-cool-200 px-5 py-3 text-[13px]">
                <span className="tnum font-semibold text-ink">{formatDateTime(r.started_at.toISOString())}</span>
                <StatusPill status={r.status} />
                <span className="text-grey">{r.triggered_by === "sync_now" ? "started on request" : "scheduled"}</span>
                <span className="tnum text-grey">{r.files_total} files · {r.files_changed} changed · <span className={r.files_failed ? "font-semibold text-critical" : ""}>{r.files_failed} failed</span>{open ? ` · ${open} to review` : ""}</span>
                {r.notes ? <span className="text-grey">— {r.notes}</span> : null}
              </div>
            );
          })}
        </Card>

        <Card>
          <CardHeader title="How the agent works" />
          <CardBody>
            <ol className="list-decimal space-y-1.5 pl-5 text-[13px] text-ink">
              <li>Once a day it reads the lab fund reports, the project budget sheet and the staff plans in the Finance &amp; Operations OneDrive. It never changes those files.</li>
              <li>It turns them into one workbook in the PMIS template layout and sends it to PMIS, where it passes the same checks as an Excel upload under Data Entry: all rows are saved, or none.</li>
              <li>Anything it cannot match to a project, or cannot read with confidence, is listed under “Needs your attention” instead of being guessed.</li>
              <li>Milestones, risks and forecasts entered by Project Leads are theirs: the agent does not overwrite them.</li>
            </ol>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
