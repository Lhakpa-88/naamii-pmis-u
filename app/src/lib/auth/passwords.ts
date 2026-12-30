import "server-only";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Queryable } from "../db";

/**
 * Password hashing happens here, in the application, with Node's built-in
 * scrypt — so the database needs no extension library (see
 * db/migrations/0011_no_extensions.sql). The database stores the hash, decides
 * who may set it, counts wrong attempts and audits changes.
 *
 * Stored format:  scrypt$N$r$p$<salt base64>$<key base64>
 */

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 72;
export const PASSWORD_RULE = `At least ${PASSWORD_MIN} characters, with at least one letter and one number.`;

const N = 16384, R = 8, P = 1, KEY_BYTES = 32, SALT_BYTES = 16;

function derive(password: string, salt: Buffer, n: number, r: number, p: number, bytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, bytes, { N: n, r, p, maxmem: 256 * n * r }, (err, key) => (err ? reject(err) : resolve(key))));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, N, R, P, KEY_BYTES);
  return ["scrypt", N, R, P, salt.toString("base64"), key.toString("base64")].join("$");
}

// Checked when the user ID is unknown, so an unknown ID takes as long as a wrong password.
const DUMMY = `scrypt$${N}$${R}$${P}$${Buffer.alloc(SALT_BYTES).toString("base64")}$${Buffer.alloc(KEY_BYTES).toString("base64")}`;

/** True when `password` matches the stored hash. Never throws on a malformed hash. */
export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parts = (stored ?? DUMMY).split("$");
  const usable = parts.length === 6 && parts[0] === "scrypt";
  const [, n, r, p, salt, key] = usable ? parts : DUMMY.split("$");
  try {
    const expected = Buffer.from(key, "base64");
    const actual = await derive(password, Buffer.from(salt, "base64"), Number(n), Number(r), Number(p), expected.length);
    return timingSafeEqual(actual, expected) && usable && !!stored;
  } catch {
    return false;
  }
}

/** Why a proposed password is not acceptable, or null when it is. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN) return `The password must be at least ${PASSWORD_MIN} characters long.`;
  if (password.length > PASSWORD_MAX) return `The password must be at most ${PASSWORD_MAX} characters long.`;
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) return "The password must contain at least one letter and one number.";
  return null;
}

export type LoginOutcome = { status: "ok"; userId: string; mustChange: boolean } | { status: "invalid" | "locked" };

/**
 * Check a user ID + password. The answer never reveals whether the user ID
 * exists; five wrong passwords lock the account for 15 minutes.
 * `q` may be an anonymous connection: the two functions are SECURITY DEFINER.
 */
export async function checkLogin(q: Queryable, userId: string, password: string): Promise<LoginOutcome> {
  const { rows } = await q.query<{ user_id: string; password_hash: string; locked: boolean }>(
    "SELECT user_id, password_hash, locked FROM app.login_lookup($1)", [userId]);
  const found = rows[0];
  const matches = await verifyPassword(password, found?.password_hash);
  if (!found) return { status: "invalid" };
  const result = (await q.query<{ must_change: boolean; status: "ok" | "invalid" | "locked" }>(
    "SELECT must_change, status FROM app.login_result($1, $2)", [found.user_id, matches])).rows[0];
  return result?.status === "ok" ? { status: "ok", userId: found.user_id, mustChange: result.must_change } : { status: result?.status === "locked" ? "locked" : "invalid" };
}

/** Administrator sets or resets a user's password; the user must then choose their own at next sign-in. */
export async function adminSetPassword(q: Queryable, userId: string, password: string): Promise<void> {
  await q.query("SELECT app.admin_set_password($1, $2)", [userId, await hashPassword(password)]);
}

/** The signed-in user replaces their own password; false when the current one is wrong. `q` must be that user's session. */
export async function changeOwnPassword(q: Queryable, current: string, next: string): Promise<boolean> {
  const stored = (await q.query<{ hash: string | null }>("SELECT app.own_password_hash() AS hash")).rows[0]?.hash;
  if (!(await verifyPassword(current, stored))) return false;
  await q.query("SELECT app.set_own_password($1)", [await hashPassword(next)]);
  return true;
}

export interface PasswordStatus { hasPassword: boolean; mustChange: boolean; locked: boolean; lastLoginAt: Date | null }

/** Password state per user id, for the Users & Roles page (empty for non-administrators). */
export async function loadPasswordStatus(q: Queryable): Promise<Map<string, PasswordStatus>> {
  const { rows } = await q.query<{ user_id: string; has_password: boolean; must_change: boolean; locked: boolean; last_login_at: Date | null }>(
    "SELECT user_id, has_password, must_change, locked, last_login_at FROM app.password_status()");
  return new Map(rows.map((r) => [r.user_id, { hasPassword: r.has_password, mustChange: r.must_change, locked: r.locked, lastLoginAt: r.last_login_at }]));
}
