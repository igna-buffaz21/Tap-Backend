BEGIN;

ALTER TABLE payment
    ADD COLUMN mercadopago_order_id UUID UNIQUE REFERENCES mercadopago_orders(id);

-- Preserve the scanned units and the quoted prices while awaiting payment.
ALTER TABLE sale_item ADD COLUMN rfid_epcs TEXT[];

COMMIT;
