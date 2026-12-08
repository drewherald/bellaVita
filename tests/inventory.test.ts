import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import type Stripe from "stripe";
import { getPool } from "../api/_db.js";
import { ensureCheckoutSession, getAvailability, reconcileReservations, reconciliationErrorDetails, reserveTickets, settleReservation } from "../api/_inventory.js";
import { getStripe } from "../api/_stripe.js";
import { migrateInventory } from "../scripts/_migrations.js";
import { backfillTicketBuyers, listTicketBuyers } from "../scripts/_ticket-buyers.js";

type Reservation = Awaited<ReturnType<typeof reserveTickets>>;

const fixturePriceIds = new Set<string>();
let databaseReady = false;
let databaseStarted = false;

const hasStatus = (statusCode: number) => (error: unknown) => {
  assert.ok(error && typeof error === "object" && "statusCode" in error);
  assert.equal(error.statusCode, statusCode);
  return true;
};

const createInventory = async (
  capacity = 8,
  options: { priceId?: string; livemode?: boolean; initialSold?: number; enabled?: boolean } = {},
) => {
  const priceId = options.priceId ?? `price_inventory_test_${randomUUID().replaceAll("-", "")}`;
  fixturePriceIds.add(priceId);
  await getPool().query(
    `INSERT INTO ticket_inventory (price_id, livemode, capacity, initial_sold, enabled)
     VALUES ($1, $2, $3, $4, $5)`,
    [priceId, options.livemode ?? false, capacity, options.initialSold ?? 0, options.enabled ?? true],
  );
  return priceId;
};

const reserve = (priceId: string, quantity: number, requestId = randomUUID(), livemode = false) => {
  const checkoutParams: Stripe.Checkout.SessionCreateParams = {
    mode: "payment",
    line_items: [{ price: priceId, quantity }],
    success_url: "https://inventory.example.test/events?checkout=success",
    cancel_url: "https://inventory.example.test/events?checkout=cancelled",
    client_reference_id: requestId,
    expand: ["line_items"],
    metadata: { reservation_id: requestId, price_id: priceId, quantity: String(quantity) },
  };
  return reserveTickets({ requestId, priceId, quantity, livemode, checkoutParams });
};

const availability = async (priceId: string, livemode = false) => {
  const result = (await getAvailability([priceId], livemode)).get(priceId);
  assert.ok(result, "Requested prices must have an availability result");
  return {
    capacity: result.capacity,
    sold: result.sold,
    reserved: result.reserved,
    remaining: result.remaining,
    configured: result.configured,
  };
};

const attachSession = async (reservation: Reservation) => {
  const sessionId = `cs_test_inventory_${randomUUID().replaceAll("-", "")}`;
  await getPool().query(
    `UPDATE ticket_reservations
     SET stripe_session_id = $2, status = 'open', checkout_url = $3
     WHERE id = $1`,
    [reservation.id, sessionId, `https://checkout.example.test/${sessionId}`],
  );
  return {
    id: sessionId,
    object: "checkout.session",
    livemode: reservation.livemode,
    mode: "payment",
    status: "complete",
    payment_status: "paid",
    client_reference_id: reservation.id,
    url: `https://checkout.example.test/${sessionId}`,
    expires_at: Math.floor(Date.now() / 1000) + 1_800,
    line_items: {
      object: "list",
      has_more: false,
      url: `/v1/checkout/sessions/${sessionId}/line_items`,
      data: [{
        id: `li_inventory_${randomUUID()}`,
        object: "item",
        quantity: reservation.quantity,
        price: { id: reservation.price_id },
      }],
    },
    metadata: {
      reservation_id: reservation.id,
      price_id: reservation.price_id,
      quantity: String(reservation.quantity),
    },
  } as unknown as Stripe.Checkout.Session;
};

describe("PostgreSQL ticket inventory", { concurrency: false }, () => {
  before(async () => {
    assert.ok(process.env.TEST_DATABASE_URL, "Set TEST_DATABASE_URL to a disposable PostgreSQL test database");
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    process.env.STRIPE_SECRET_KEY = "sk_test_inventory_tests_only";
    getPool();
    databaseStarted = true;
    await migrateInventory();
    databaseReady = true;
  });

  after(async () => {
    if (!databaseStarted) return;
    try {
      if (databaseReady) {
        const priceIds = [...fixturePriceIds];
        await getPool().query("DELETE FROM ticket_reservations WHERE price_id = ANY($1::text[])", [priceIds]);
        await getPool().query("DELETE FROM ticket_inventory WHERE price_id = ANY($1::text[])", [priceIds]);
      }
    } finally {
      await getPool().end();
    }
  });

  test("the authorized reservation reset preserves capacity and rejects paid or additional reservations", async () => {
    const priceId = await createInventory(68, { priceId: "price_1UGlxi2KxPxu7vVIIYNof91a", livemode: true });
    const sql = await readFile(resolve("scripts/reset-ticket-reservations.sql"), "utf8");
    try {
      const reservation = await reserve(priceId, 2, "ff38d3aa-3d38-4662-882a-8db34ad8771d", true);
      await getPool().query("UPDATE ticket_reservations SET status = 'paid' WHERE id = $1", [reservation.id]);
      await assert.rejects(getPool().query(sql), /paid reservations exist/);
      assert.equal((await availability(priceId, true)).sold, 2);
      await getPool().query("UPDATE ticket_reservations SET status = 'expired' WHERE id = $1", [reservation.id]);
      const additional = await reserve(priceId, 1, randomUUID(), true);
      await assert.rejects(getPool().query(sql), /additional reservation/);
      assert.equal((await availability(priceId, true)).reserved, 1);
      await getPool().query("DELETE FROM ticket_reservations WHERE id = $1", [additional.id]);
      await getPool().query(sql);
      assert.deepEqual(await availability(priceId, true), {
        capacity: 68, sold: 0, reserved: 0, remaining: 68, configured: true,
      });
      assert.equal((await getPool().query("SELECT count(*)::integer AS count FROM ticket_reservations")).rows[0].count, 0);
    } finally {
      await getPool().query("DELETE FROM ticket_reservations WHERE price_id = $1", [priceId]);
    }
  });

  test("a delayed expiration after reset is harmless but an unknown payment still fails", async () => {
    const priceId = await createInventory(2);
    const reservation = await reserve(priceId, 2);
    const session = await attachSession(reservation);
    await getPool().query("DELETE FROM ticket_reservations WHERE id = $1", [reservation.id]);
    await settleReservation({ ...session, status: "expired", payment_status: "unpaid" });
    await assert.rejects(settleReservation(session), /Unknown ticket reservation/);
    await assert.rejects(settleReservation({ ...session, status: "open", payment_status: "unpaid" }), /Unknown ticket reservation/);
    assert.equal((await availability(priceId)).remaining, 2);
  });

  test("manual reconciliation retries recently checked holds and reports failed expiration", async (context) => {
    const priceId = await createInventory(2);
    const reservations = await Promise.all([reserve(priceId, 1), reserve(priceId, 1)]);
    const sessions = await Promise.all(reservations.map(async (reservation) => ({
      ...await attachSession(reservation), status: "open", payment_status: "unpaid",
    } as Stripe.Checkout.Session)));
    const failure = Object.assign(new Error("Sensitive upstream response"), {
      type: "StripePermissionError", statusCode: 403, requestId: "req_test_expiration",
      apiKey: "secret_test_value", customer: "private_customer_value",
    });
    context.mock.method(getStripe().checkout.sessions, "retrieve", async (id: string) => sessions.find((session) => session.id === id));
    context.mock.method(getStripe().checkout.sessions, "expire", async (id: string) => {
      if (id === sessions[1].id) throw failure;
      return { ...sessions[0], status: "expired" };
    });
    const errors = context.mock.method(console, "error", () => {});
    try {
      await getPool().query("UPDATE ticket_reservations SET created_at = now() - interval '11 minutes', last_checked_at = now() WHERE price_id = $1", [priceId]);
      assert.equal((await reconcileReservations()).checked, 0);
      assert.deepEqual(await reconcileReservations({ force: true }), {
        checked: 2, expired: 1, paid: 0, stillOpen: 0, failed: 1, skipped: false,
      });
      assert.equal((await availability(priceId)).remaining, 1);
      assert.equal((await availability(priceId)).reserved, 1);
      assert.equal(errors.mock.callCount(), 1);
      assert.deepEqual(errors.mock.calls[0].arguments[1], {
        name: "Error", type: "StripePermissionError", statusCode: 403, requestId: "req_test_expiration",
      });
      assert.deepEqual(reconciliationErrorDetails({ cause: failure }), errors.mock.calls[0].arguments[1]);
    } finally {
      await getPool().query("DELETE FROM ticket_reservations WHERE price_id = $1", [priceId]);
    }
  });

  test("a locked reservation times out without stopping cleanup of other holds", async (context) => {
    const priceId = await createInventory(2);
    const reservations = await Promise.all([reserve(priceId, 1), reserve(priceId, 1)]);
    const sessions = await Promise.all(reservations.map(async (reservation) => ({
      ...await attachSession(reservation), status: "open", payment_status: "unpaid",
    } as Stripe.Checkout.Session)));
    await getPool().query("UPDATE ticket_reservations SET created_at = now() - interval '11 minutes', last_checked_at = now() WHERE price_id = $1", [priceId]);
    // Put the blocked row first, so success on the other row proves the loop continued.
    await getPool().query("UPDATE ticket_reservations SET last_checked_at = NULL WHERE id = $1", [reservations[0].id]);
    context.mock.method(getStripe().checkout.sessions, "retrieve", async (id: string) => sessions.find((session) => session.id === id));
    context.mock.method(getStripe().checkout.sessions, "expire", async (id: string) => ({
      ...sessions.find((session) => session.id === id), status: "expired",
    }));
    const errors = context.mock.method(console, "error", () => {});
    const blocker = await getPool().connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM ticket_reservations WHERE id = $1 FOR UPDATE", [reservations[0].id]);
      assert.deepEqual(await reconcileReservations({ force: true }), {
        checked: 2, expired: 1, paid: 0, stillOpen: 0, failed: 1, skipped: false,
      });
      assert.equal((await availability(priceId)).reserved, 1);
      assert.equal(errors.mock.callCount(), 1);
      assert.equal((errors.mock.calls[0].arguments[1] as { code: string }).code, "55P03");
      await blocker.query("ROLLBACK");
      assert.equal((await reconcileReservations({ force: true })).expired, 1);
      assert.equal((await availability(priceId)).remaining, 2);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await getPool().query("DELETE FROM ticket_reservations WHERE price_id = $1", [priceId]);
    }
  });

  test("concurrent buyers cannot reserve more than the eight available tickets", async () => {
    const priceId = await createInventory(8);
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => reserve(priceId, 1)));
    const successful = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    assert.equal(successful.length, 8);
    assert.equal(rejected.length, 12);
    for (const result of rejected) hasStatus(409)(result.reason);
    assert.deepEqual(await availability(priceId), {
      capacity: 8, sold: 0, reserved: 8, remaining: 0, configured: true,
    });
  });

  test("concurrent retries reserve a request's quantity only once", async () => {
    const priceId = await createInventory();
    const requestId = randomUUID();
    const results = await Promise.all(Array.from({ length: 12 }, () => reserve(priceId, 3, requestId)));
    assert.equal(new Set(results.map((result) => result.id)).size, 1);
    assert.equal(results[0]?.id, requestId);
    assert.equal((await availability(priceId)).reserved, 3);
    assert.equal((await availability(priceId)).remaining, 5);
  });

  test("reusing a request ID cannot change its quantity, price, or Stripe mode", async () => {
    const priceId = await createInventory();
    await createInventory(8, { priceId, livemode: true });
    const otherPriceId = await createInventory();
    const requestId = randomUUID();
    await reserve(priceId, 2, requestId);
    await assert.rejects(reserve(priceId, 3, requestId), hasStatus(409));
    await assert.rejects(reserve(otherPriceId, 2, requestId), hasStatus(409));
    await assert.rejects(reserve(priceId, 2, requestId, true), hasStatus(409));
    assert.equal((await availability(priceId)).reserved, 2);
    assert.equal((await availability(otherPriceId)).reserved, 0);
    assert.equal((await availability(priceId, true)).reserved, 0);
  });

  test("quantity validation rejects invalid values without holding inventory", async () => {
    const priceId = await createInventory(68);
    for (const quantity of [0, -1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(reserve(priceId, quantity), hasStatus(400));
    }
    assert.equal((await availability(priceId)).reserved, 0);
  });

  test("missing or disabled inventory cannot accept purchases", async () => {
    const unknownPriceId = `price_inventory_missing_${randomUUID().replaceAll("-", "")}`;
    await assert.rejects(reserve(unknownPriceId, 1), hasStatus(503));
    assert.equal((await getAvailability([unknownPriceId], false)).has(unknownPriceId), false);
    const disabledPriceId = await createInventory(8, { enabled: false });
    await assert.rejects(reserve(disabledPriceId, 1));
    assert.equal((await availability(disabledPriceId)).reserved, 0);
  });

  test("initial sales and multi-ticket quantities both reduce remaining capacity", async () => {
    const priceId = await createInventory(68, { initialSold: 60 });
    await reserve(priceId, 6);
    await assert.rejects(reserve(priceId, 3), hasStatus(409));
    assert.deepEqual(await availability(priceId), {
      capacity: 68, sold: 60, reserved: 6, remaining: 2, configured: true,
    });
  });

  test("test and live purchases use separate inventory", async () => {
    const priceId = await createInventory(8);
    await createInventory(68, { priceId, livemode: true, initialSold: 1 });
    await reserve(priceId, 2);
    await reserve(priceId, 5, randomUUID(), true);
    assert.deepEqual(await availability(priceId), {
      capacity: 8, sold: 0, reserved: 2, remaining: 6, configured: true,
    });
    assert.deepEqual(await availability(priceId, true), {
      capacity: 68, sold: 1, reserved: 5, remaining: 62, configured: true,
    });
  });

  test("buyer migration upgrades existing reservations and can run twice", async () => {
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const schemaName = `buyer_migration_${randomUUID().replaceAll("-", "")}`;
      await client.query(`CREATE SCHEMA ${schemaName}`);
      await client.query(`SET LOCAL search_path TO ${schemaName}`);
      await client.query(await readFile(resolve("db/001_inventory.sql"), "utf8"));
      await client.query("INSERT INTO ticket_inventory (price_id, livemode, capacity) VALUES ('price_legacy', false, 95)");
      const id = randomUUID();
      await client.query(`INSERT INTO ticket_reservations
        (id, price_id, livemode, quantity, status, checkout_params, expires_at)
        VALUES ($1, 'price_legacy', false, 3, 'paid', '{}', now())`, [id]);
      const migration = await readFile(resolve("db/002_ticket_buyers.sql"), "utf8");
      await client.query(migration);
      await client.query("UPDATE ticket_reservations SET customer_name = 'Legacy Buyer' WHERE id = $1", [id]);
      await client.query(migration);
      const phoneMigration = await readFile(resolve("db/003_ticket_buyer_phone.sql"), "utf8");
      await client.query(phoneMigration);
      const old = await client.query("SELECT customer_phone FROM ticket_reservations WHERE id = $1", [id]);
      assert.equal(old.rows[0].customer_phone, null);
      await client.query("UPDATE ticket_reservations SET customer_phone = '+18595550123' WHERE id = $1", [id]);
      await client.query(phoneMigration);
      const saved = await client.query("SELECT quantity, status, customer_name, customer_email, customer_phone FROM ticket_reservations WHERE id = $1", [id]);
      assert.deepEqual(saved.rows[0], { quantity: 3, status: "paid", customer_name: "Legacy Buyer", customer_email: null, customer_phone: "+18595550123" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("confirmed buyers are saved once; unpaid, stale, and missing details cannot overwrite them", async () => {
    const priceId = await createInventory();
    const reservation = await reserve(priceId, 3);
    const session = await attachSession(reservation);
    session.customer_details = {
      individual_name: "  Alex Buyer  ", name: "Different Billing Name", email: "alex@example.test", phone: "  +18595550123  ",
    } as Stripe.Checkout.Session.CustomerDetails;
    await settleReservation({ ...session, payment_status: "unpaid" });
    assert.deepEqual(await listTicketBuyers({ priceIds: [priceId], livemode: false }), []);
    const unpaid = await getPool().query("SELECT customer_name, customer_phone FROM ticket_reservations WHERE id = $1", [reservation.id]);
    assert.equal(unpaid.rows[0].customer_name, null);
    assert.equal(unpaid.rows[0].customer_phone, null);
    await Promise.all([settleReservation(session), settleReservation(session)]);
    await settleReservation({ ...session, status: "expired", payment_status: "unpaid",
      customer_details: { ...session.customer_details, individual_name: "Wrong buyer", phone: "+18595550999" } });
    await settleReservation({ ...session, customer_details: null });
    assert.deepEqual(await listTicketBuyers({ priceIds: [priceId], livemode: false }), [{
      customer_name: "Alex Buyer", customer_email: "alex@example.test", customer_phone: "+18595550123", quantity: 3,
      price_id: priceId, stripe_session_id: session.id,
    }]);
    assert.equal((await availability(priceId)).sold, 3);
  });

  test("buyer list includes only paid purchases in the requested prices and mode", async () => {
    const priceId = await createInventory();
    await createInventory(8, { priceId, livemode: true });
    const otherPrice = await createInventory();
    const paid = await attachSession(await reserve(priceId, 2));
    paid.customer_details = { name: "Billing Buyer", email: "buyer@example.test" } as Stripe.Checkout.Session.CustomerDetails;
    await settleReservation(paid);
    await reserve(priceId, 1);
    await settleReservation({ ...await attachSession(await reserve(priceId, 1)), status: "expired", payment_status: "unpaid" });
    await settleReservation(await attachSession(await reserve(priceId, 1, randomUUID(), true)));
    await settleReservation(await attachSession(await reserve(otherPrice, 1)));
    const rows = await listTicketBuyers({ priceIds: [priceId], livemode: false });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].customer_name, "Billing Buyer");
    assert.equal(rows[0].quantity, 2);
    assert.equal((await listTicketBuyers({ priceIds: [priceId, otherPrice], livemode: false })).length, 2);
  });

  test("backfill fills old paid purchases, tolerates missing details, and preserves inventory", async (context) => {
    const priceId = await createInventory();
    const sessions: Stripe.Checkout.Session[] = [];
    for (let index = 0; index < 2; index += 1) {
      const session = await attachSession(await reserve(priceId, 2));
      await settleReservation(session);
      sessions.push(session);
    }
    sessions[0].customer_details = { name: "Existing Buyer", email: "existing@example.test", phone: "+18595550123" } as Stripe.Checkout.Session.CustomerDetails;
    const retrieve = context.mock.method(getStripe().checkout.sessions, "retrieve", async (id: string) => sessions.find((session) => session.id === id));
    const before = await availability(priceId);
    assert.deepEqual(await backfillTicketBuyers({ priceIds: [priceId], livemode: false }), {
      checked: 2, updated: 2, missingDetails: 1, failed: 0,
    });
    assert.equal(retrieve.mock.callCount(), 2);
    assert.deepEqual(await availability(priceId), before);
    const buyers = await listTicketBuyers({ priceIds: [priceId], livemode: false });
    assert.equal(buyers[0].customer_name, "Existing Buyer");
    assert.equal(buyers[1].customer_name, null);
    assert.equal((await backfillTicketBuyers({ priceIds: [priceId], livemode: false })).checked, 1);
  });

  test("backfill recovers a missing phone on a purchase that already has a name and email", async (context) => {
    const priceId = await createInventory();
    const session = await attachSession(await reserve(priceId, 2));
    session.customer_details = { name: "Prior Buyer", email: "prior@example.test", phone: null } as Stripe.Checkout.Session.CustomerDetails;
    await settleReservation(session);
    const before = await availability(priceId);
    context.mock.method(getStripe().checkout.sessions, "retrieve", async () => ({
      ...session, customer_details: { ...session.customer_details, phone: "+18595550123" },
    }));
    assert.deepEqual(await backfillTicketBuyers({ priceIds: [priceId], livemode: false }), {
      checked: 1, updated: 1, missingDetails: 0, failed: 0,
    });
    const buyers = await listTicketBuyers({ priceIds: [priceId], livemode: false });
    assert.equal(buyers[0].customer_phone, "+18595550123");
    assert.equal(buyers[0].customer_name, "Prior Buyer");
    assert.deepEqual(await availability(priceId), before);
    assert.equal((await backfillTicketBuyers({ priceIds: [priceId], livemode: false })).checked, 0);
  });

  test("backfill rejects a mismatched Stripe session without changing buyer details", async (context) => {
    const priceId = await createInventory();
    const session = await attachSession(await reserve(priceId, 1));
    await settleReservation(session);
    context.mock.method(getStripe().checkout.sessions, "retrieve", async () => ({
      ...session, client_reference_id: randomUUID(),
      customer_details: { name: "Wrong buyer", email: "wrong@example.test" },
    }));
    context.mock.method(console, "error", () => {});
    assert.equal((await backfillTicketBuyers({ priceIds: [priceId], livemode: false })).failed, 1);
    assert.equal((await listTicketBuyers({ priceIds: [priceId], livemode: false }))[0].customer_name, null);
    assert.equal((await availability(priceId)).sold, 1);
  });

  test("the guest list command exports only CSV and keeps live and test orders separate", async () => {
    const priceId = await createInventory(8, { priceId: `price_${randomUUID().replaceAll("-", "")}` });
    const session = await attachSession(await reserve(priceId, 2));
    session.customer_details = { name: "CLI Buyer", email: "cli@example.test", phone: "+18595550123" } as Stripe.Checkout.Session.CustomerDetails;
    await settleReservation(session);
    const run = promisify(execFile);
    const script = resolve("dist-server/scripts/ticket-buyers.js");
    const { stdout, stderr } = await run(process.execPath, [script, priceId, "--test", "--csv"]);
    assert.equal(stderr, "");
    assert.equal(stdout, '"Buyer name","Email","Phone","Tickets","Price ID","Stripe session"\r\n' +
      `"CLI Buyer","cli@example.test","'+18595550123","2","${priceId}","${session.id}"\r\n`);
    const live = await run(process.execPath, [script, priceId, "--live"]);
    assert.match(live.stdout, /0 purchases; 0 tickets/);
    assert.ok(!live.stdout.includes("CLI Buyer"));
  });

  test("duplicate payment settlement sells tickets once and a stale expiry cannot undo it", async () => {
    const priceId = await createInventory();
    const session = await attachSession(await reserve(priceId, 3));
    await Promise.all(Array.from({ length: 8 }, () => settleReservation(session)));
    await settleReservation({ ...session, status: "expired", payment_status: "unpaid" });
    assert.deepEqual(await availability(priceId), {
      capacity: 8, sold: 3, reserved: 0, remaining: 5, configured: true,
    });
  });

  test("expired checkout releases its full hold once so another customer can buy", async () => {
    const priceId = await createInventory(2);
    const session = await attachSession(await reserve(priceId, 2));
    await assert.rejects(reserve(priceId, 1), hasStatus(409));
    const expiredSession = { ...session, status: "expired", payment_status: "unpaid" } as Stripe.Checkout.Session;
    await Promise.all([settleReservation(expiredSession), settleReservation(expiredSession)]);
    assert.equal((await availability(priceId)).remaining, 2);
    await reserve(priceId, 2);
    assert.equal((await availability(priceId)).remaining, 0);
  });

  test("completed but unpaid checkout keeps its hold until payment succeeds", async () => {
    const priceId = await createInventory(2);
    const session = await attachSession(await reserve(priceId, 2));
    await settleReservation({ ...session, payment_status: "unpaid" });
    assert.deepEqual(await availability(priceId), {
      capacity: 2, sold: 0, reserved: 2, remaining: 0, configured: true,
    });
    await assert.rejects(reserve(priceId, 1), hasStatus(409));
    await settleReservation(session);
    assert.equal((await availability(priceId)).sold, 2);
    assert.equal((await availability(priceId)).reserved, 0);
  });

  test("a completed free checkout consumes tickets after a full discount", async () => {
    const priceId = await createInventory();
    const session = await attachSession(await reserve(priceId, 2));
    await settleReservation({ ...session, payment_status: "no_payment_required" });
    assert.equal((await availability(priceId)).sold, 2);
    assert.equal((await availability(priceId)).reserved, 0);
  });

  test("a passed deadline alone cannot release a checkout that remains open", async () => {
    const priceId = await createInventory(2);
    const session = await attachSession(await reserve(priceId, 2));
    await getPool().query("UPDATE ticket_reservations SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [session.metadata?.reservation_id]);
    await settleReservation({ ...session, status: "open", payment_status: "unpaid", expires_at: Math.floor(Date.now() / 1000) - 60 });
    assert.equal((await availability(priceId)).reserved, 2);
    await assert.rejects(reserve(priceId, 1), hasStatus(409));
  });

  test("mismatched Session identity, mode, or metadata cannot settle another reservation", async () => {
    const priceId = await createInventory();
    const session = await attachSession(await reserve(priceId, 2));
    const forgedSessions: Stripe.Checkout.Session[] = [
      { ...session, id: `${session.id}_other` },
      { ...session, livemode: true },
      { ...session, client_reference_id: randomUUID() },
      { ...session, metadata: { ...session.metadata, price_id: "price_unrelated" } },
      { ...session, metadata: { ...session.metadata, quantity: "3" } },
      { ...session, line_items: { ...session.line_items!, data: [{ ...session.line_items!.data[0], quantity: 3 }] } },
      { ...session, line_items: { ...session.line_items!, has_more: true } },
    ];
    for (const forgedSession of forgedSessions) {
      await assert.rejects(settleReservation(forgedSession));
      assert.equal((await availability(priceId)).reserved, 2);
      assert.equal((await availability(priceId)).sold, 0);
    }
    await settleReservation(session);
    assert.equal((await availability(priceId)).sold, 2);
  });

  test("uncertain Stripe creation keeps the reservation held", async (context) => {
    const priceId = await createInventory(2);
    const reservation = await reserve(priceId, 2);
    context.mock.method(getStripe().checkout.sessions, "create", async () => { throw new Error("Timed out"); });
    await assert.rejects(ensureCheckoutSession(reservation));
    assert.equal((await availability(priceId)).reserved, 2);
    await assert.rejects(reserve(priceId, 1), hasStatus(409));
  });

  test("Stripe retries use the persisted parameters and the same idempotency key", async (context) => {
    const priceId = await createInventory(2);
    const reservation = await reserve(priceId, 2);
    const session = { ...await attachSession(reservation), status: "open", payment_status: "unpaid" } as Stripe.Checkout.Session;
    const calls: Array<{params: unknown; options: unknown}> = [];
    context.mock.method(getStripe().checkout.sessions, "create", async (params: unknown, options: unknown) => {
      calls.push({ params, options });
      return session;
    });
    await ensureCheckoutSession(reservation);
    await ensureCheckoutSession(reservation);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.deepEqual(call.params, reservation.checkout_params);
      assert.deepEqual(call.options, { idempotencyKey: `bv_ticket_${reservation.id}` });
    }
    assert.equal((await availability(priceId)).reserved, 2);
  });

  test("a hold remains available to its buyer until the ten-minute deadline", async (context) => {
    const priceId = await createInventory(2);
    const reservation = await reserve(priceId, 2);
    assert.equal(reservation.expires_at.getTime() - reservation.created_at.getTime(), 10 * 60 * 1000);
    const now = Date.now();
    context.mock.method(Date, "now", () => now);
    reservation.created_at = new Date(now - 10 * 60 * 1000 + 1);
    const session = { ...await attachSession(reservation), status: "open", payment_status: "unpaid" } as Stripe.Checkout.Session;
    context.mock.method(getStripe().checkout.sessions, "create", async () => session);
    const expire = context.mock.method(getStripe().checkout.sessions, "expire", async () => { throw new Error("Too early to expire"); });
    await ensureCheckoutSession(reservation);
    assert.equal(expire.mock.callCount(), 0);
    assert.equal((await availability(priceId)).reserved, 2);
  });

  test("a ten-minute-old hold releases only after Stripe confirms expiration", async (context) => {
    const priceId = await createInventory(2);
    const reservation = await reserve(priceId, 2);
    const now = Date.now();
    context.mock.method(Date, "now", () => now);
    reservation.created_at = new Date(now - 10 * 60 * 1000);
    const session = { ...await attachSession(reservation), status: "open", payment_status: "unpaid" } as Stripe.Checkout.Session;
    context.mock.method(getStripe().checkout.sessions, "create", async () => session);
    context.mock.method(getStripe().checkout.sessions, "expire", async () => ({ ...session, status: "expired" }));
    await ensureCheckoutSession(reservation);
    assert.equal((await availability(priceId)).remaining, 2);
  });

  test("payment winning an expiration race is recorded as sold", async (context) => {
    const priceId = await createInventory(2);
    const reservation = await reserve(priceId, 2);
    reservation.created_at = new Date(Date.now() - 11 * 60 * 1000);
    const paidSession = await attachSession(reservation);
    context.mock.method(getStripe().checkout.sessions, "create", async () => ({ ...paidSession, status: "open", payment_status: "unpaid" }));
    context.mock.method(getStripe().checkout.sessions, "expire", async () => { throw new Error("Session already completed"); });
    context.mock.method(getStripe().checkout.sessions, "retrieve", async () => paidSession);
    await ensureCheckoutSession(reservation);
    assert.equal((await availability(priceId)).sold, 2);
    assert.equal((await availability(priceId)).remaining, 0);
  });

  test("an unbound hold older than the safe retry window cannot create another session", async (context) => {
    const priceId = await createInventory(2);
    const reservation = await reserve(priceId, 2);
    reservation.created_at = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const create = context.mock.method(getStripe().checkout.sessions, "create", async () => { throw new Error("Must not create"); });
    await assert.rejects(ensureCheckoutSession(reservation), hasStatus(503));
    assert.equal(create.mock.callCount(), 0);
    assert.equal((await availability(priceId)).reserved, 2);
  });
});
