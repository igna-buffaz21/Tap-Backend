BEGIN;

-- El control de stock en ventas se habilita explícitamente por sucursal.
ALTER TABLE branch
    ADD COLUMN sales_stock_enabled BOOLEAN NOT NULL DEFAULT FALSE;

COMMIT;
