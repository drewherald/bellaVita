ALTER TABLE ticket_reservations
  ADD COLUMN IF NOT EXISTS customer_phone text;
