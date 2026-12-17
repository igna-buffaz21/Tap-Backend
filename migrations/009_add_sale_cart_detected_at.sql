BEGIN;

-- Captured by the backend at the first signal of a confirmed detection.
-- Historical and non-sensor sales remain NULL; do not infer from created_at.
ALTER TABLE sale ADD COLUMN cart_detected_at TIMESTAMPTZ;

-- Payment accreditation is already stored in mercadopago_orders.accredited_at
-- (migration 006). Duration is derived from those two timestamps on reads.

COMMIT;
