// Drop, recreate, migrate and seed a LOCAL database with the DEMO data.
// This DESTROYS everything in the target database, so it refuses to run
//   * against anything that does not look like a local/dev server, and
//   * against a database people have entered data into, unless you confirm
//     by naming that database:  PMIS_CONFIRM_RESET=<database name> npm run db:reset
import { loadEnv, adminUrl, dropDatabase, hasEnteredData, migrate, seed, targetDatabase } from "./lib.mjs";
loadEnv();
const host = new URL(adminUrl()).hostname;
const database = targetDatabase();
if (!["127.0.0.1", "localhost"].includes(host) && !process.env.PMIS_ALLOW_REMOTE_RESET) {
  console.error(`Refusing to reset a non-local database (${host}). Set PMIS_ALLOW_REMOTE_RESET=1 to override.`);
  process.exit(2);
}
if (process.env.PMIS_CONFIRM_RESET !== database && (await hasEnteredData())) {
  console.error(
    `Refusing to reset "${database}": people have entered data into it, and a reset deletes all of it.\n` +
    `Back it up first. To really replace it with the demo data, run:\n` +
    `  PMIS_CONFIRM_RESET=${database} npm run db:reset\n` +
    `To try something on a throw-away database instead, point DATABASE_ADMIN_URL and DATABASE_URL at another database name.`);
  process.exit(2);
}
console.log(`Resetting database "${database}" on ${host}`);
await dropDatabase();
await migrate();
await seed();
