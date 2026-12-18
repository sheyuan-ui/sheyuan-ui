import { DatabaseSync } from "node:sqlite";
const dbPath = process.env.HELMET_HUB_DB;
const db = new DatabaseSync(dbPath);

console.log("=== device_status table ===");
const cols = db.prepare("PRAGMA table_info(device_status)").all();
console.log(JSON.stringify(cols, null, 2));
const rows = db.prepare("SELECT * FROM device_status ORDER BY rowid DESC LIMIT 3").all();
console.log("rows:", JSON.stringify(rows, null, 2));

db.close();
