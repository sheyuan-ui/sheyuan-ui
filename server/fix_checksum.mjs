import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = dirname(fileURLToPath(import.meta.url));
// 与 serve.ts 一致：resolve(import.meta.dirname, "../../data/helmet-hub.db")
// 但 env.sh 覆盖了 HELMET_HUB_DB=$HOME/helmet-hub/data/helmet-hub.db
const dbEnv = process.env.HELMET_HUB_DB;
const dbPath = dbEnv || join(__dirname, "data", "helmet-hub.db");
const migrationsDir = join(__dirname, "src", "db", "migrations");

console.log("db:", dbPath);
console.log("migrations:", migrationsDir);

const db = new DatabaseSync(dbPath);
const rows = db.prepare("SELECT name, checksum FROM schema_migrations").all();

for (const row of rows) {
  const fpath = join(migrationsDir, row.name);
  let sql;
  try {
    sql = readFileSync(fpath, "utf8");
  } catch {
    console.log(`SKIP missing file: ${row.name}`);
    continue;
  }
  const csum = createHash("sha256").update(sql).digest("hex");
  if (csum !== row.checksum) {
    db.prepare("UPDATE schema_migrations SET checksum = ? WHERE name = ?").run(csum, row.name);
    console.log(`UPDATED ${row.name}: ${row.checksum.slice(0, 8)} -> ${csum.slice(0, 8)}`);
  } else {
    console.log(`OK ${row.name}`);
  }
}
db.close();
console.log("done");
