import { getPool } from "../api/_db.js";
import { reconciliationErrorDetails } from "../api/_inventory.js";
import { migrateInventory } from "./_migrations.js";

migrateInventory()
  .then(() => console.log("Inventory schema is ready. Existing tickets and reservations were preserved."))
  .catch((error) => {
    console.error("Unable to migrate inventory. Check DATABASE_URL and database permissions.", reconciliationErrorDetails(error));
    process.exitCode = 1;
  })
  .finally(async () => { if (process.env.DATABASE_URL) await getPool().end(); });
