import "server-only";

/**
 * Minimal server-side client for the Claude Messages API (POST /v1/messages),
 * written with fetch so the app carries no extra dependency. It sends one
 * request and returns the parsed message; the tool loop lives in run.ts.
 *
 * The API key never leaves the server and is never logged. Failures become a
 * ClaudeApiError classified by HTTP status and error type (never by message
 * text, which may change).
 */

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
/** Lets the API answer on its recommended substitute model when a safety classifier declines a request. */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MAX_RETRIES = 2;

export interface ClaudeTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/**
 * One content block of a message. Only the block types this app acts on are
 * narrowed (see the guards below); every other block (thinking, fallback, …)
 * is carried back to the API exactly as it was received.
 */
export interface ClaudeBlock { type: string; [key: string]: unknown }
export type ClaudeTextBlock = ClaudeBlock & { type: "text"; text: string };
export type ClaudeToolUseBlock = ClaudeBlock & { type: "tool_use"; id: string; name: string; input: unknown };
export interface ClaudeToolResultBlock { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }

export interface ClaudeMessage {
  role: "user" | "assistant";
  content: string | (ClaudeBlock | ClaudeToolResultBlock)[];
}

export interface ClaudeResponse {
  id: string;
  model: string;
  content: ClaudeBlock[];
  stop_reason: string | null;
  usage?: Record<string, unknown>;
}

export const isTextBlock = (b: ClaudeBlock): b is ClaudeTextBlock => b.type === "text" && typeof b.text === "string";
export const isToolUseBlock = (b: ClaudeBlock): b is ClaudeToolUseBlock => b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string";

export type ClaudeErrorKind = "auth" | "billing" | "model" | "rate_limit" | "overloaded" | "bad_request" | "timeout" | "network" | "server";

export class ClaudeApiError extends Error {
  constructor(
    public kind: ClaudeErrorKind,
    message: string,
    public status: number | null = null,
    /** The API's `error.type`, e.g. "rate_limit_error". */
    public type: string | null = null,
    public requestId: string | null = null,
    /** Seconds the API asked us to wait before trying again (retry-after header). */
    public retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "ClaudeApiError";
  }
}

export interface ClaudeRequest {
  apiKey: string;
  model: string;
  system: string;
  messages: ClaudeMessage[];
  tools: ClaudeTool[];
  maxTokens: number;
  /** Absolute time (ms since epoch) after which no request is started and a running one is abandoned. */
  deadline: number;
}

// The fallback parameter is a beta: when the API refuses it for this account or
// model, it is left out for the rest of the process instead of failing every message.
let fallbackRefused = false;

function wantsFallback(model: string): boolean {
  // The Haiku models have no server-side fallback.
  return !fallbackRefused && !model.startsWith("claude-haiku");
}

function buildBody(req: ClaudeRequest, fallback: boolean): string {
  return JSON.stringify({
    model: req.model,
    max_tokens: req.maxTokens,
    // Thinking stays at the model's default (adaptive); "low" keeps a chat turn short and cheap.
    output_config: { effort: "low" },
    // Cache the conversation so far: later rounds of the same turn re-read it at a fraction of the price.
    cache_control: { type: "ephemeral" },
    system: req.system,
    tools: req.tools,
    messages: req.messages,
    ...(fallback ? { fallbacks: "default" } : {}),
  });
}

interface ErrorBody { error?: { type?: unknown; message?: unknown; details?: { error_code?: unknown } }; request_id?: unknown }

function classify(status: number, type: string | null, code: string | null): ClaudeErrorKind {
  // A reached spend cap arrives as a 429 but does not clear by waiting a few seconds.
  if (status === 402 || code === "enforced_spend_limit_reached") return "billing";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "model";
  if (status === 429) return "rate_limit";
  if (status === 529 || type === "overloaded_error") return "overloaded";
  if (status === 504 || type === "timeout_error") return "timeout";
  if (status >= 500) return "server";
  return "bad_request";
}

const RETRYABLE: ReadonlySet<ClaudeErrorKind> = new Set(["rate_limit", "overloaded", "timeout", "server", "network"]);

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function send(req: ClaudeRequest, fallback: boolean): Promise<ClaudeResponse> {
  const remaining = req.deadline - Date.now();
  if (remaining <= 1000) throw new ClaudeApiError("timeout", "No time left for another request to the Claude API.");

  let res: Response;
  try {
    res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": req.apiKey,
        "anthropic-version": API_VERSION,
        ...(fallback ? { "anthropic-beta": FALLBACK_BETA } : {}),
      },
      body: buildBody(req, fallback),
      signal: AbortSignal.timeout(remaining),
      cache: "no-store",
    });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") throw new ClaudeApiError("timeout", "The Claude API did not answer in time.");
    throw new ClaudeApiError("network", "The Claude API could not be reached.");
  }

  const requestId = res.headers.get("request-id");
  if (!res.ok) {
    let body: ErrorBody = {};
    try { body = (await res.json()) as ErrorBody; } catch { /* not JSON: classify by status alone */ }
    const type = typeof body.error?.type === "string" ? body.error.type : null;
    const code = typeof body.error?.details?.error_code === "string" ? body.error.details.error_code : null;
    const detail = typeof body.error?.message === "string" ? body.error.message : res.statusText;
    throw new ClaudeApiError(classify(res.status, type, code), `Claude API error ${res.status}${type ? ` (${type})` : ""}: ${detail}`, res.status, type,
      requestId ?? (typeof body.request_id === "string" ? body.request_id : null), Number(res.headers.get("retry-after")) || null);
  }

  let parsed: unknown;
  try { parsed = await res.json(); } catch { throw new ClaudeApiError("server", "The Claude API sent an answer that could not be read.", res.status, null, requestId); }
  const msg = parsed as Partial<ClaudeResponse> | null;
  if (!msg || !Array.isArray(msg.content)) throw new ClaudeApiError("server", "The Claude API sent an answer in an unexpected shape.", res.status, null, requestId);
  return {
    id: String(msg.id ?? ""),
    model: String(msg.model ?? req.model),
    content: msg.content.filter((b): b is ClaudeBlock => !!b && typeof b === "object" && typeof (b as ClaudeBlock).type === "string"),
    stop_reason: typeof msg.stop_reason === "string" ? msg.stop_reason : null,
    usage: msg.usage,
  };
}

/**
 * Send one Messages request. Transient failures (rate limit, overload, server
 * error, network) are retried a couple of times while the deadline allows.
 */
export async function createMessage(req: ClaudeRequest): Promise<ClaudeResponse> {
  let fallback = wantsFallback(req.model);
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await send(req, fallback);
      return res;
    } catch (err) {
      if (!(err instanceof ClaudeApiError)) throw err;
      if (fallback && err.kind === "bad_request") {
        // The fallback beta may not be available for this account or model: send
        // the same request once without it, and stop asking for it if that works.
        fallback = false;
        const res = await send(req, false);
        fallbackRefused = true;
        return res;
      }
      if (attempt >= MAX_RETRIES || !RETRYABLE.has(err.kind)) throw err;
      const wait = Math.min(err.retryAfter ? err.retryAfter * 1000 : 600 * 2 ** attempt, 5000);
      if (Date.now() + wait >= req.deadline - 1000) throw err;
      await sleep(wait);
    }
  }
}
