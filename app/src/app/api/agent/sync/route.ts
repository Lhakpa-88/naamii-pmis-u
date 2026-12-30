import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import type { CurrentUser, Role } from "@naamii/core";
import { anonymousQuery } from "@/lib/db";
import { env } from "@/lib/env";
import { recordAgentCheck, runImport, type AgentFinding, type AgentReport, type AgentSource } from "@/lib/entry/import";

/**
 * Entry point for the PMIS data agent (see agent/README.md).
 *
 * The agent runs outside the web application, reads the source workbooks,
 * builds one workbook in the PMIS template layout and posts it here. The
 * workbook then goes through exactly the same importer as an upload made by
 * Finance & Operations: every row validated, all rows saved or none, every
 * change audited. Nothing can be written through this route that the Data
 * Entry page would refuse.
 *
 * Access: a shared secret (PMIS_AGENT_TOKEN) sent as a Bearer token. The route
 * answers 404 when no token is configured, so it does not exist until enabled.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_ITEMS = 300;

function tokenMatches(header: string | null, expected: string): boolean {
  const given = /^Bearer\s+(.+)$/i.exec(header ?? "")?.[1] ?? "";
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

const text = (v: unknown, max: number): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

/** Accept only the fields we store, with bounded sizes. */
function parseReport(raw: FormDataEntryValue | null): AgentReport {
  let o: Record<string, unknown> = {};
  if (typeof raw === "string" && raw.trim()) {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") o = parsed as Record<string, unknown>;
  }
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.slice(0, MAX_ITEMS).filter((x) => x && typeof x === "object") : []);
  const sources: AgentSource[] = list(o.sources).map((s) => ({
    name: text(s.name, 200) ?? "(unnamed source)",
    path: text(s.path, 400),
    hash: text(s.hash, 100),
    status: s.status === "failed" || s.status === "unchanged" ? s.status : "success",
    rows: Number.isFinite(Number(s.rows)) ? Math.max(0, Math.trunc(Number(s.rows))) : 0,
    message: text(s.message, 500),
  }));
  const findings: AgentFinding[] = list(o.findings).map((f) => ({
    code: (text(f.code, 40) ?? "NEEDS_REVIEW").toUpperCase().replace(/[^A-Z0-9_]/g, "_"),
    message: text(f.message, 1000) ?? "(no detail given)",
    source: text(f.source, 200),
    sheet: text(f.sheet, 100),
    field: text(f.field, 100),
  }));
  return { summary: text(o.summary, 500), sources, findings };
}

export async function POST(request: Request) {
  const expected = env.agentToken;
  if (!expected) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (!tokenMatches(request.headers.get("authorization"), expected)) {
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }

  // The agent acts as its own Finance & Operations account, so Row Level
  // Security and the audit trail apply to it like to any other administrator.
  const { rows } = await anonymousQuery<{ id: string; email: string; name: string; role: Role; lab_id: string | null }>(
    "SELECT id, email, name, role, lab_id FROM app.resolve_user($1, NULL)", [env.agentUser]);
  const row = rows[0];
  if (!row || row.role !== "admin") {
    return NextResponse.json({ error: `The data agent account (${env.agentUser}) does not exist, is deactivated, or is not a Finance & Operations account.` }, { status: 409 });
  }
  const user: CurrentUser = { id: row.id, email: row.email, name: row.name, role: row.role, labId: row.lab_id };

  let form: FormData, report: AgentReport;
  try {
    form = await request.formData();
    report = parseReport(form.get("report"));
  } catch {
    return NextResponse.json({ error: "The request could not be read. Send multipart form data with a JSON 'report' field." }, { status: 400 });
  }
  const mode = String(form.get("mode") ?? "check");
  const trigger = form.get("trigger") === "sync_now" ? "sync_now" : "schedule";

  if (mode === "heartbeat") {
    await recordAgentCheck(user, report, trigger);
    revalidatePath("/", "layout");
    return NextResponse.json({ ok: true, recorded: "check" });
  }

  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) return NextResponse.json({ error: "No workbook was sent." }, { status: 400 });
  if (file.size > MAX_UPLOAD_BYTES) return NextResponse.json({ error: "The workbook is larger than 8 MB." }, { status: 413 });

  const checkOnly = mode !== "import";
  const outcome = await runImport(user, (file.name || "data-agent.xlsx").slice(0, 200), await file.arrayBuffer(), checkOnly, { trigger, agent: report });
  if (outcome.ok && !checkOnly) revalidatePath("/", "layout");
  return NextResponse.json(outcome, { status: outcome.ok ? 200 : 422 });
}
