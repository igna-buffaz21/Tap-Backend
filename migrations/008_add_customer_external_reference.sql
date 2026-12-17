BEGIN;

-- NULL keeps existing, locally created customers independent from Luggo Club.
ALTER TABLE customer
    ADD COLUMN external_reference TEXT,
    ADD CONSTRAINT customer_business_external_reference_uq
        UNIQUE (business_id, external_reference);

COMMIT;
