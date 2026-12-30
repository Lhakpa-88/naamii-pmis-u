import "server-only";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import ExcelJS from "exceljs";
import { ENTRY_SHEETS, type CurrentUser, type EntryEntity, type FieldSpec, type SheetSpec } from "@naamii/core";
import { env } from "../env";
import { runImport, type ImportOutcome } from "../entry/import";

/**
 * Proposals: how the assistant changes data without ever writing it.
 *
 * The assistant hands over rows in the layout of the Excel template. They are
 * turned into a workbook and passed through the ordinary importer in
 * check-only mode, as the signed-in user. When the check passes, the rows are
 * signed into a short-lived token that goes to the browser; nothing is saved.
 * Only when the person presses Apply does the token come back, get verified,
 * and go through the same importer again — this time for real. Who may change
 * what is decided there (and by Row Level Security), not here.
 */

export type ProposalValue = string | number | boolean | null;
export type ProposalRow = Record<string, ProposalValue>;
export type ProposalRows = Partial<Record<EntryEntity, ProposalRow[]>>;

export interface Proposal {
  id: string;
  userId: string;
  /** Milliseconds since epoch. */
  expiresAt: number;
  summary: string;
  rows: ProposalRows;
}

/** What the browser shows on a proposal card (built on the server from the signed rows). */
export interface ProposalSheetView {
  entity: EntryEntity;
  sheet: string;
  rows: number;
  toAdd: number;
  toUpdate: number;
  columns: { key: string; header: string }[];
  records: ProposalRow[];
}
export interface ProposalView {
  id: string;
  token: string;
  summary: string;
  expiresAt: number;
  sheets: ProposalSheetView[];
}

export const PROPOSAL_TTL_MS = 15 * 60_000;
export const MAX_PROPOSAL_ROWS = 200;
const MAX_SUMMARY_CHARS = 500;
const MAX_TEXT_CHARS = 2000; // the importer's own limit for a text cell
const MAX_TOKEN_CHARS = 400_000;

// ---- Rows: accept only what the template defines ---------------------------

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function cleanSummary(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, MAX_SUMMARY_CHARS) : "";
}

/**
 * Check the shape of proposed rows (from the model, or from a token) against
 * ENTRY_SHEETS and keep only supplied values. This is about shape only —
 * whether a value is valid, and whether this person may enter it, is the
 * importer's decision.
 */
export function normalizeRows(input: unknown): { rows: ProposalRows; count: number; problems: string[] } {
  const rows: ProposalRows = {};
  const problems: string[] = [];
  let count = 0;
  if (!isPlainObject(input)) return { rows, count, problems: ["The changes must be given as an object with one list per sheet."] };

  for (const spec of ENTRY_SHEETS) {
    const list = input[spec.entity];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) { problems.push(`"${spec.entity}" must be a list of rows.`); continue; }
    const known = new Map(spec.fields.map((f) => [f.key, f]));
    const out: ProposalRow[] = [];
    list.forEach((item, i) => {
      const where = `${spec.sheet}, item ${i + 1}`;
      if (!isPlainObject(item)) { problems.push(`${where}: must be an object keyed by field.`); return; }
      const row: ProposalRow = {};
      for (const [key, value] of Object.entries(item)) {
        if (!known.has(key)) { problems.push(`${where}: unknown field "${key}". Fields of this sheet: ${spec.fields.map((f) => f.key).join(", ")}.`); continue; }
        if (value === null || value === undefined) continue;
        if (typeof value === "string") {
          const s = value.trim();
          if (s.length > MAX_TEXT_CHARS) problems.push(`${where}: "${key}" is too long (maximum ${MAX_TEXT_CHARS} characters).`);
          else if (s) row[key] = s;
        } else if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") {
          row[key] = value;
        } else {
          problems.push(`${where}: "${key}" must be text, a number, true/false or left out.`);
        }
      }
      if (Object.keys(row).length === 0) { problems.push(`${where}: the row is empty.`); return; }
      out.push(row);
    });
    if (out.length) { rows[spec.entity] = out; count += out.length; }
  }
  if (count > MAX_PROPOSAL_ROWS) problems.push(`Too many rows in one proposal (${count}); the maximum is ${MAX_PROPOSAL_ROWS}. Split the change into smaller proposals.`);
  if (count === 0 && problems.length === 0) problems.push("No rows were given. Put at least one row in one of the sheets.");
  return { rows, count, problems };
}

// ---- Workbook ---------------------------------------------------------------

/** Columns a sheet of the proposal carries: the required ones and those some row supplies. */
function usedFields(spec: SheetSpec, list: ProposalRow[]): FieldSpec[] {
  return spec.fields.filter((f) => f.required || list.some((r) => r[f.key] !== undefined && r[f.key] !== null));
}

/** The proposal as a workbook in the template layout (headings from the same definition the importer uses). */
export async function buildWorkbook(rows: ProposalRows): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "PMIS assistant";
  for (const spec of ENTRY_SHEETS) {
    const list = rows[spec.entity];
    if (!list?.length) continue;
    const fields = usedFields(spec, list);
    const ws = wb.addWorksheet(spec.sheet);
    ws.addRow(fields.map((f) => f.header));
    for (const r of list) ws.addRow(fields.map((f) => r[f.key] ?? null));
  }
  const b = Buffer.from(await wb.xlsx.writeBuffer());
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

/** Name the import is recorded under (import history, and "source file" on every row it saves). */
export function proposalFileName(id: string): string {
  return `PMIS assistant proposal ${id.slice(0, 8)}.xlsx`;
}

// ---- Token ------------------------------------------------------------------

/**
 * HMAC with the session secret, in the style of the session cookie. The fixed
 * prefix keeps the two apart: a proposal signature can never pass as a session
 * cookie, nor the other way round.
 */
function sign(body: string): string {
  return createHmac("sha256", env.sessionSecret).update(`pmis-assistant-proposal:v1:${body}`).digest("base64url");
}

interface TokenPayload { v: 1; id: string; uid: string; exp: number; summary: string; rows: ProposalRows }

/** Token "<base64url payload>.<hmac>": signed, bound to one user, valid for 15 minutes. */
export function signProposal(p: Proposal): string {
  const payload: TokenPayload = { v: 1, id: p.id, uid: p.userId, exp: p.expiresAt, summary: p.summary, rows: p.rows };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${sign(body)}`;
}

export type VerifyResult = { ok: true; proposal: Proposal } | { ok: false; reason: "invalid" | "wrong_user" | "expired" };

export function verifyProposalToken(token: unknown, userId: string, now = Date.now()): VerifyResult {
  const invalid: VerifyResult = { ok: false, reason: "invalid" };
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS) return invalid;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return invalid;
  const body = token.slice(0, dot), mac = token.slice(dot + 1);
  const expected = sign(body);
  if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return invalid;

  let payload: Partial<TokenPayload>;
  try { payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<TokenPayload>; } catch { return invalid; }
  if (!payload || payload.v !== 1 || typeof payload.id !== "string" || typeof payload.uid !== "string" || typeof payload.exp !== "number") return invalid;
  if (payload.uid !== userId) return { ok: false, reason: "wrong_user" };
  if (!(payload.exp > now)) return { ok: false, reason: "expired" };
  const { rows, problems } = normalizeRows(payload.rows);
  if (problems.length) return invalid;
  return { ok: true, proposal: { id: payload.id, userId: payload.uid, expiresAt: payload.exp, summary: cleanSummary(payload.summary), rows } };
}

// ---- Propose (check only) and apply ----------------------------------------

function toView(proposal: Proposal, token: string, outcome: ImportOutcome): ProposalView {
  const sheets: ProposalSheetView[] = [];
  for (const spec of ENTRY_SHEETS) {
    const list = proposal.rows[spec.entity];
    if (!list?.length) continue;
    const counted = outcome.sheets.find((s) => s.sheet === spec.sheet);
    sheets.push({
      entity: spec.entity, sheet: spec.sheet, rows: list.length,
      toAdd: counted?.inserted ?? 0, toUpdate: counted?.updated ?? 0,
      columns: usedFields(spec, list).map((f) => ({ key: f.key, header: f.header })),
      records: list,
    });
  }
  return { id: proposal.id, token, summary: proposal.summary, expiresAt: proposal.expiresAt, sheets };
}

/** Columns the importer would silently leave out for this person make a proposal misleading: treat them as a refusal. */
function withIgnoredColumnsRefused(outcome: ImportOutcome): ImportOutcome {
  if (outcome.warnings.length === 0) return outcome;
  const extra = outcome.warnings.map((w) => ({ sheet: null, row: null, field: null, code: "NOT_PERMITTED", message: `${w} Your role may not enter these; nothing would be saved for them.` }));
  return { ...outcome, ok: false, issues: [...outcome.issues, ...extra], issuesTotal: outcome.issuesTotal + extra.length };
}

export interface ProposeResult {
  /** The importer's verdict on the rows (check only — nothing saved, nothing recorded). */
  outcome: ImportOutcome;
  /** Present only when every row passed. */
  view: ProposalView | null;
}

/** Validate proposed rows as `user` without saving anything; sign them into a proposal when they pass. */
export async function proposeChanges(user: CurrentUser, summary: string, rows: ProposalRows, now = Date.now()): Promise<ProposeResult> {
  const id = randomUUID();
  const outcome = withIgnoredColumnsRefused(await runImport(user, proposalFileName(id), await buildWorkbook(rows), true));
  if (!outcome.ok) return { outcome, view: null };
  const proposal: Proposal = { id, userId: user.id, expiresAt: now + PROPOSAL_TTL_MS, summary, rows };
  return { outcome, view: toView(proposal, signProposal(proposal), outcome) };
}

// A proposal is applied once. Kept in memory: it stops double clicks and replays
// on this server process; a replay elsewhere would only re-save the same values.
const applied = new Map<string, number>(); // proposal id → expiry

function claim(p: Proposal, now: number): boolean {
  for (const [id, exp] of applied) if (exp <= now) applied.delete(id);
  if (applied.has(p.id)) return false;
  applied.set(p.id, p.expiresAt);
  return true;
}

export type ApplyResult = { status: "applied" | "rejected"; outcome: ImportOutcome } | { status: "already_applied" };

/**
 * Save a verified proposal through the importer, as `user`. The importer
 * validates every row again and enforces what this person may change, so a
 * token can never carry more authority than the person presenting it.
 */
export async function applyProposal(user: CurrentUser, proposal: Proposal, now = Date.now()): Promise<ApplyResult> {
  if (!claim(proposal, now)) return { status: "already_applied" };
  let saved = false;
  try {
    const fileName = proposalFileName(proposal.id);
    const file = await buildWorkbook(proposal.rows);
    // Access may have changed since the proposal was made: check first, so no column is quietly dropped.
    const check = withIgnoredColumnsRefused(await runImport(user, fileName, file, true));
    if (check.warnings.length > 0) return { status: "rejected", outcome: check };
    const outcome = await runImport(user, fileName, file, false);
    saved = outcome.ok;
    return { status: saved ? "applied" : "rejected", outcome };
  } finally {
    if (!saved) applied.delete(proposal.id); // nothing was saved: the person may try again
  }
}
