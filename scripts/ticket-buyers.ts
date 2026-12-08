import { getPool } from "../api/_db.js";
import { reconciliationErrorDetails } from "../api/_inventory.js";
import { buyersCsv, listTicketBuyers, parseBuyerArguments } from "./_ticket-buyers.js";

async function main() {
  const filter = parseBuyerArguments(process.argv.slice(2), true);
  const buyers = await listTicketBuyers(filter);
  if (filter.csv) {
    process.stdout.write(buyersCsv(buyers));
    return;
  }
  console.log(`${filter.livemode ? "LIVE" : "TEST"} paid purchases for ${filter.priceIds.join(", ")}`);
  console.table(buyers.map((buyer) => ({
    "Buyer name": buyer.customer_name ?? "Not recorded",
    Email: buyer.customer_email ?? "Not recorded",
    Phone: buyer.customer_phone ?? "Not recorded",
    Tickets: buyer.quantity,
    "Price ID": buyer.price_id,
    "Stripe session": buyer.stripe_session_id,
  })));
  console.log(`${buyers.length} purchases; ${buyers.reduce((total, buyer) => total + buyer.quantity, 0)} tickets.`);
}

main().catch((error) => {
  console.error("Unable to list buyers. Usage: npm run tickets:list -- price_ID --live|--test [--csv]. Check DATABASE_URL and run npm run inventory:migrate first.", reconciliationErrorDetails(error));
  process.exitCode = 1;
}).finally(async () => { if (process.env.DATABASE_URL) await getPool().end(); });
