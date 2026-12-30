import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { env } from "@/lib/env";
import { ClaudeApiError, type ClaudeErrorKind } from "@/lib/assistant/claude";
import { readJsonObject, sameOrigin } from "@/lib/assistant/http";
import { ASSISTANT_OFF_MESSAGE, allowMessage, parseMessages, runAssistant } from "@/lib/assistant/run";

/**
 * The in-app assistant: one chat turn.
 *
 * POST { messages: [{ role: "user" | "assistant", content: string }] }
 *   →  { reply: string, proposals: [...] }
 *
 * The caller must be signed in (same lookup as every page). Everything the
 * assistant reads, it reads as that person under Row Level Security, and it
 * cannot save anything: a change comes back as a proposal that the person
 * applies through /api/assistant/apply. The conversation is not stored.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BODY_CHARS = 400_000;

const fail = (status: number, error: string) => NextResponse.json({ error }, { status });

/** What to tell the person when the Claude API fails; the detail goes to the server log only. */
const API_FAILURE: Record<ClaudeErrorKind, { status: number; message: string }> = {
  auth: { status: 503, message: "The assistant’s API key was not accepted. Ask the PMIS administrator to check it (ANTHROPIC_API_KEY)." },
  billing: { status: 503, message: "The assistant is unavailable: its API account has reached its spending limit or has a billing problem. Ask the PMIS administrator." },
  model: { status: 503, message: "The assistant’s model is not available to this installation. Ask the PMIS administrator to check PMIS_ASSISTANT_MODEL." },
  rate_limit: { status: 503, message: "The assistant is busy at the moment. Try again in a minute." },
  overloaded: { status: 503, message: "The assistant is busy at the moment. Try again in a minute." },
  timeout: { status: 504, message: "The assistant took too long to answer. Try again, or ask a narrower question." },
  network: { status: 502, message: "The assistant service could not be reached. Try again shortly." },
  server: { status: 502, message: "The assistant service had a problem. Try again shortly." },
  bad_request: { status: 502, message: "The assistant could not process this conversation. Start a new conversation and try again." },
};

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return fail(401, "You are not signed in. Sign in again and retry.");
  if (user.mustChangePassword) return fail(403, "Change your password before using the assistant.");
  if (!sameOrigin(request)) return fail(403, "This request did not come from PMIS.");

  const apiKey = env.anthropicApiKey;
  if (!apiKey) return fail(503, `${ASSISTANT_OFF_MESSAGE}.`);

  const body = await readJsonObject(request, MAX_BODY_CHARS);
  if (!body) return fail(400, "The request could not be read.");
  const parsed = parseMessages(body.messages);
  if ("error" in parsed) return fail(400, parsed.error);

  if (!allowMessage(user.id)) return fail(429, "You have sent a lot of messages in a short time. Wait a few minutes and try again.");

  try {
    return NextResponse.json(await runAssistant(user, parsed.messages, { apiKey, model: env.assistantModel }));
  } catch (err) {
    if (err instanceof ClaudeApiError) {
      console.error(`[assistant] Claude API failure (${err.kind}, status ${err.status ?? "none"}, request ${err.requestId ?? "unknown"}): ${err.message}`);
      const f = API_FAILURE[err.kind];
      return fail(f.status, f.message);
    }
    console.error("[assistant] unexpected failure:", err);
    return fail(500, "Something went wrong while answering. Try again.");
  }
}
