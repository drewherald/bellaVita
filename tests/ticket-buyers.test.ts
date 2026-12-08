import assert from "node:assert/strict";
import { test } from "node:test";
import { buyersCsv, parseBuyerArguments } from "../scripts/_ticket-buyers.js";

test("buyer commands require a price selection and an explicit Stripe mode", () => {
  for (const args of [[], ["price_123"], ["--live"], ["price_123", "--live", "--test"], ["price_123", "--live", "--all"], ["price_123", "--live", "--csv"]]) {
    assert.throws(() => parseBuyerArguments(args));
  }
  assert.deepEqual(parseBuyerArguments(["price_123", "price_456", "price_123", "--live", "--csv"], true), {
    priceIds: ["price_123", "price_456"], livemode: true, csv: true,
  });
});

test("CSV preserves names with commas, quotes, newlines and accents while neutralizing formulas", () => {
  const row = { customer_email: null, customer_phone: null, quantity: 2, price_id: "price_123", stripe_session_id: "cs_123" };
  const csv = buyersCsv([
    { ...row, customer_name: 'Zoë, "Buyer"\nFamily', customer_phone: "+18595550123" },
    { ...row, customer_name: '=HYPERLINK("example")', customer_email: "+formula@example.test" },
    { ...row, customer_name: null },
  ]);
  assert.equal(csv, '"Buyer name","Email","Phone","Tickets","Price ID","Stripe session"\r\n' +
    '"Zoë, ""Buyer""\nFamily","","\'+18595550123","2","price_123","cs_123"\r\n' +
    '"\'=HYPERLINK(""example"")","\'+formula@example.test","","2","price_123","cs_123"\r\n' +
    '"","","","2","price_123","cs_123"\r\n');
  assert.equal(buyersCsv([]).split("\r\n").length, 2);
});
