import { getPool } from "../api/_db.js";
import { reconciliationErrorDetails } from "../api/_inventory.js";
import { backfillTicketBuyers, parseBuyerArguments } from "./_ticket-buyers.js";

async function main() {
  const filter = parseBuyerArguments(process.argv.slice(2));
  const summary = await backfillTicketBuyers(filter);
  console.table(summary);
  if (summary.missingDetails) console.log("Some confirmed purchases have no name, email, or phone number available from Stripe.");
  if (summary.failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Unable to backfill buyers. Usage: npm run tickets:backfill -- price_ID --live|--test. Check database/Stripe settings and run npm run inventory:migrate first.", reconciliationErrorDetails(error));
  process.exitCode = 1;
}).finally(async () => { if (process.env.DATABASE_URL) await getPool().end(); });
