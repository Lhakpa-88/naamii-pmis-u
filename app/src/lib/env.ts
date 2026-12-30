import "server-only";

/** Typed access to server-side settings. Values come from the root .env (see next.config.ts). */
export type AuthMode = "password" | "dev" | "demo" | "entra";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}. See .env.example.`);
  return v;
}

export const env = {
  get databaseUrl(): string {
    return required("DATABASE_URL");
  },
  get authMode(): AuthMode {
    const m = (process.env.PMIS_AUTH_MODE ?? "password").toLowerCase();
    if (m !== "password" && m !== "dev" && m !== "demo" && m !== "entra") throw new Error(`PMIS_AUTH_MODE must be 'password', 'dev', 'demo' or 'entra' (got '${m}')`);
    // Sign-in without a password must never reach a real installation.
    if ((m === "dev" || m === "demo") && process.env.NODE_ENV === "production" && process.env.PMIS_ALLOW_INSECURE_LOGIN !== "true") {
      throw new Error(`PMIS_AUTH_MODE='${m}' signs people in without a password and is refused in production. Use 'password' or 'entra'.`);
    }
    return m;
  },
  get sessionSecret(): string {
    return required("SESSION_SECRET");
  },
  get demoBanner(): boolean {
    return (process.env.PMIS_DEMO_BANNER ?? "true").toLowerCase() !== "false";
  },
  /** Shared secret for the data agent endpoint; null (endpoint switched off) unless at least 32 characters long. */
  get agentToken(): string | null {
    const t = (process.env.PMIS_AGENT_TOKEN ?? "").trim();
    return t.length >= 32 ? t : null;
  },
  /** E-mail of the Finance & Operations account the data agent writes as. */
  get agentUser(): string {
    return (process.env.PMIS_AGENT_USER ?? "data-agent@pmis.internal").trim().toLowerCase();
  },
  /** Claude API key for the in-app assistant; null (assistant switched off) when none is configured. */
  get anthropicApiKey(): string | null {
    const k = (process.env.ANTHROPIC_API_KEY ?? "").trim();
    return k ? k : null;
  },
  /** Claude model the assistant talks to. */
  get assistantModel(): string {
    return (process.env.PMIS_ASSISTANT_MODEL ?? "").trim() || "claude-sonnet-5-6";
  },
  get isProduction(): boolean {
    return process.env.NODE_ENV === "production";
  },
};
