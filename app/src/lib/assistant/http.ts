import "server-only";

/** Small request checks shared by the two assistant API routes. */

/**
 * True unless the request plainly comes from another site. The session cookie
 * is SameSite=Lax already; this also covers sign-in modes where the platform
 * owns the cookie. (A browser cannot send JSON with these headers across sites
 * without a CORS preflight, which these routes never answer.)
 */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) {
    const site = request.headers.get("sec-fetch-site");
    return !site || site === "same-origin";
  }
  let host: string;
  try { host = new URL(origin).host; } catch { return false; }
  return host === request.headers.get("host") || host === request.headers.get("x-forwarded-host");
}

/** Read a JSON object body of bounded size; null when it is missing, too large or not a JSON object. */
export async function readJsonObject(request: Request, maxChars: number): Promise<Record<string, unknown> | null> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) return null;
  let raw: string;
  try { raw = await request.text(); } catch { return null; }
  if (raw.length > maxChars) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
