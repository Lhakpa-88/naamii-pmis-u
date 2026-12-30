// Create or update the organisation structure the data agent's projects refer
// to: the organisation, its labs, the user accounts named in the private
// config and the agent's own Finance & Operations account.
//
//   DATABASE_ADMIN_URL=postgres://... node agent/bootstrap-org.mjs [--config path]
//
// Safe to run again: labs are matched on their code; a user who already
// exists (matched on e-mail) is left unchanged.
// No passwords are set here — Finance & Operations sets first passwords under
// Users & Roles (or `npm run db:set-password` for the very first administrator).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf("--config");
const configPath = resolve(i === -1 ? join(here, "config.local.json") : process.argv[i + 1]);
if (!existsSync(configPath)) { console.error(`No agent config at ${configPath}.`); process.exit(2); }
const config = JSON.parse(readFileSync(configPath, "utf8"));
const url = process.env.DATABASE_ADMIN_URL;
if (!url) { console.error("Set DATABASE_ADMIN_URL to the admin connection of the database to prepare."); process.exit(2); }

const AGENT = { email: (config.agentUser ?? "data-agent@pmis.internal").toLowerCase(), name: "PMIS Data Agent", role: "admin" };
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("BEGIN");
  const orgName = config.organization?.name ?? "Organisation";
  let org = (await client.query("SELECT id FROM organizations ORDER BY created_at LIMIT 1")).rows[0];
  if (!org) org = (await client.query("INSERT INTO organizations (name, short_name) VALUES ($1, $2) RETURNING id", [orgName, config.organization?.short_name ?? null])).rows[0];
  else await client.query("UPDATE organizations SET name = $2, short_name = $3 WHERE id = $1", [org.id, orgName, config.organization?.short_name ?? null]);

  const labId = new Map();
  for (const lab of config.labs ?? []) {
    const { rows } = await client.query(
      `INSERT INTO labs (organization_id, code, name, active) VALUES ($1, $2, $3, true)
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [org.id, lab.code, lab.name]);
    labId.set(lab.code, rows[0].id);
  }

  // People first, the agent's own account last (so "Admin" in development sign-in stays a person).
  const userId = new Map();
  for (const u of [...(config.users ?? []), AGENT]) {
    const email = u.email.toLowerCase();
    const lab = u.lab ? labId.get(u.lab) ?? null : null;
    if (u.lab && !lab) throw new Error(`User ${email} refers to the lab ${u.lab}, which is not in the config.`);
    const existing = (await client.query("SELECT id FROM users WHERE lower(email) = $1", [email])).rows[0];
    // An account that already exists is left as it is: its role may have been changed under Users & Roles since.
    const id = existing?.id
      ?? (await client.query("INSERT INTO users (email, name, role, lab_id) VALUES ($1, $2, $3, $4) RETURNING id", [email, u.name, u.role, lab])).rows[0].id;
    userId.set(email, id);
    if (u.role === "pi" && lab) await client.query("INSERT INTO pi_lab (user_id, lab_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, lab]);
  }
  for (const lab of config.labs ?? []) {
    if (!lab.pi_email) continue;
    const pi = userId.get(lab.pi_email.toLowerCase());
    if (!pi) throw new Error(`Lab ${lab.code} names the PI ${lab.pi_email}, who is not in the users list.`);
    await client.query("UPDATE labs SET pi_user_id = $2 WHERE id = $1", [labId.get(lab.code), pi]);
    await client.query("INSERT INTO pi_lab (user_id, lab_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [pi, labId.get(lab.code)]);
  }
  await client.query("COMMIT");
  console.log(`Organisation ready: ${labId.size} labs, ${userId.size - 1} user accounts and the data agent account (${AGENT.email}).`);
} catch (err) {
  await client.query("ROLLBACK");
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
