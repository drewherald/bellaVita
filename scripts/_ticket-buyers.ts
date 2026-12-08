import { getPool } from "../api/_db.js";
import { getStripe } from "../api/_stripe.js";
import { reconciliationErrorDetails, settleReservation } from "../api/_inventory.js";

export type BuyerFilter = { priceIds: string[]; livemode: boolean };
export type TicketBuyer = {
  customer_name: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  quantity: number;
  price_id: string;
  stripe_session_id: string | null;
};

export function parseBuyerArguments(args: string[], allowCsv = false): BuyerFilter & { csv: boolean } {
  const modes = args.filter((arg) => arg === "--live" || arg === "--test");
  const priceIds = args.filter((arg) => /^price_[a-zA-Z0-9]+$/.test(arg));
  const allowed = new Set([...priceIds, ...modes, ...(allowCsv ? ["--csv"] : [])]);
  if (modes.length !== 1 || !priceIds.length || args.some((arg) => !allowed.has(arg))) {
    throw new Error("Supply one or more price IDs and exactly one of --live or --test.");
  }
  return { priceIds: [...new Set(priceIds)], livemode: modes[0] === "--live", csv: args.includes("--csv") };
}

export async function listTicketBuyers(filter: BuyerFilter): Promise<TicketBuyer[]> {
  const result = await getPool().query<TicketBuyer>(`
    SELECT customer_name, customer_email, customer_phone, quantity, price_id, stripe_session_id
    FROM ticket_reservations
    WHERE status = 'paid' AND price_id = ANY($1::text[]) AND livemode = $2
    ORDER BY customer_name ASC NULLS LAST, created_at, id
  `, [filter.priceIds, filter.livemode]);
  return result.rows;
}

export function buyersCsv(buyers: TicketBuyer[]): string {
  const cell = (value: string | number | null) => {
    let text = value === null ? "" : String(value);
    // Keep user-entered details from being interpreted as spreadsheet formulas.
    if (/^[\s]*[=+@-]/.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  };
  const rows = [
    ["Buyer name", "Email", "Phone", "Tickets", "Price ID", "Stripe session"],
    ...buyers.map((buyer) => [buyer.customer_name, buyer.customer_email, buyer.customer_phone, buyer.quantity, buyer.price_id, buyer.stripe_session_id]),
  ];
  return rows.map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}

export async function backfillTicketBuyers(filter: BuyerFilter) {
  const result = await getPool().query<{ id: string; stripe_session_id: string }>(`
    SELECT id, stripe_session_id FROM ticket_reservations
    WHERE status = 'paid' AND price_id = ANY($1::text[]) AND livemode = $2
      AND stripe_session_id IS NOT NULL AND (customer_name IS NULL OR customer_email IS NULL OR customer_phone IS NULL)
    ORDER BY created_at, id
  `, [filter.priceIds, filter.livemode]);
  const summary = { checked: 0, updated: 0, missingDetails: 0, failed: 0 };
  for (const reservation of result.rows) {
    summary.checked += 1;
    try {
      const session = await getStripe().checkout.sessions.retrieve(reservation.stripe_session_id, { expand: ["line_items"] });
      if (session.metadata?.reservation_id !== reservation.id || session.status !== "complete" ||
        !["paid", "no_payment_required"].includes(session.payment_status)) {
        throw new Error("The session is not a confirmed purchase for this reservation.");
      }
      // Reuse the same mode, price, quantity and session checks as webhook settlement.
      await settleReservation(session);
      summary.updated += 1;
      const saved = await getPool().query<{ missing: boolean }>(
        "SELECT customer_name IS NULL OR customer_email IS NULL OR customer_phone IS NULL AS missing FROM ticket_reservations WHERE id = $1",
        [reservation.id],
      );
      if (saved.rows[0]?.missing) summary.missingDetails += 1;
    } catch (error) {
      summary.failed += 1;
      console.error(`Unable to backfill reservation ${reservation.id}.`, reconciliationErrorDetails(error));
    }
  }
  return summary;
}
