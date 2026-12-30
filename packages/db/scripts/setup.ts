import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
const databaseUrl = process.env.DATABASE_URL ?? "postgres://dayframe:dayframe@localhost:54322/dayframe";
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

async function run() {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const migrations = readdirSync(resolve(root, "migrations"))
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .map((file) => `migrations/${file}`);

    const apply = async (file: string) => {
      console.log(`Applying ${file}`);
      await client.query(readFileSync(resolve(root, file), "utf8"));
    };
    for (const file of migrations) await apply(file);

    // seed.sql empties every table first, so it never runs over data unless asked to by name.
    const reset = process.argv.includes("--reset");
    const { rows } = await client.query<{ used: boolean }>("select exists (select 1 from users) as used");
    if (reset || !rows[0].used) await apply("seed.sql");
    else console.log("Kept the existing data. To replace it with the demo data, run npm run db:reset.");
    console.log("Dayframe database is ready.");
  } finally {
    await client.end();
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
