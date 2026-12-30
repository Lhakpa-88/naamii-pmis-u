import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { getCurrentUser } from "@/lib/auth/current-user";
import { readJsonObject, sameOrigin } from "@/lib/assistant/http";
import { applyProposal, verifyProposalToken } from "@/lib/assistant/proposals";

/**
 * Apply a proposal the assistant prepared — the only way a chat changes data.
 *
 * POST { token }  →  the import outcome (same shape as an Excel upload).
 *
 * The token is the signed proposal handed to the browser by /api/assistant.
 * It must be intact, issued to the signed-in person and less than 15 minutes
 * old. Its rows then go through the ordinary importer as that person: every
 * row validated again, all saved or none, every change audited, and nothing
 * accepted that the Data Entry page would refuse for their role.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BODY_CHARS = 500_000;

const fail = (status: number, error: string) => NextResponse.json({ error }, { status });

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return fail(401, "You are not signed in. Sign in again and retry.");
  if (user.mustChangePassword) return fail(403, "Change your password before using the assistant.");
  if (!sameOrigin(request)) return fail(403, "This request did not come from PMIS.");

  const body = await readJsonObject(request, MAX_BODY_CHARS);
  if (!body) return fail(400, "The request could not be read.");

  const verified = verifyProposalToken(body.token, user.id);
  if (!verified.ok) {
    if (verified.reason === "expired") return fail(410, "This proposal has expired (a proposal can be applied for 15 minutes). Ask the assistant to prepare it again.");
    if (verified.reason === "wrong_user") return fail(403, "This proposal was prepared for a different account and cannot be applied from this one.");
    return fail(400, "This proposal is not valid. Ask the assistant to prepare it again.");
  }

  const result = await applyProposal(user, verified.proposal);
  if (result.status === "already_applied") return fail(409, "This proposal has already been applied.");
  if (result.status === "applied") revalidatePath("/", "layout");
  return NextResponse.json(result.outcome, { status: result.status === "applied" ? 200 : 422 });
}
