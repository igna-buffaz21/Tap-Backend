BEGIN;

CREATE TABLE mercadopago_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    business_id BIGINT NOT NULL REFERENCES business(id),

    mercado_pago_order_id VARCHAR(100) UNIQUE,
    mercado_pago_payment_id VARCHAR(100) UNIQUE,
    external_reference VARCHAR(64) NOT NULL UNIQUE,

    idempotency_key UUID NOT NULL UNIQUE,
    cancel_idempotency_key UUID UNIQUE,

    requested_amount NUMERIC(14,2) NOT NULL
        CHECK (requested_amount > 0),

    accredited_amount NUMERIC(14,2) NOT NULL DEFAULT 0
        CHECK (accredited_amount >= 0),

    currency CHAR(3) NOT NULL DEFAULT 'ARS',

    status VARCHAR(50) NOT NULL DEFAULT 'pending_creation',
    status_detail VARCHAR(100),
    payment_method VARCHAR(100),

    qr_data TEXT,

    expires_at TIMESTAMPTZ,
    accredited_at TIMESTAMPTZ,
    provider_updated_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_mercadopago_orders_business
    ON mercadopago_orders(business_id);

COMMIT;