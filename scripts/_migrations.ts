import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { transaction } from "../api/_db.js";

export async function migrateInventory() {
  const schemas = await Promise.all(["001_inventory.sql", "002_ticket_buyers.sql", "003_ticket_buyer_phone.sql"].map(
    (file) => readFile(resolve("db", file), "utf8"),
  ));
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(728416091)");
    for (const schema of schemas) await client.query(schema);
  });
}
