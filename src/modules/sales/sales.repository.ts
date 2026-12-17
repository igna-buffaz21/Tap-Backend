import { Injectable } from '@nestjs/common';
import { QueryResult, QueryResultRow } from 'pg';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../../database/database.service';
import {
  CreateSaleItemRecord,
  SaleItemsRepository,
} from '../sale-items/sale-items.repository';
import {
  SaleStockAvailabilityItem,
  StockMovementsRepository,
} from '../stock-movements/stock-movements.repository';
import { Sale } from './entities/sale.entity';
import type {
  LoyaltyCustomerSyncInput,
  SaleDetail,
  SalesListFilter,
  SalesAnalyticsFilter,
  SalesAnalyticsMetric,
} from './types/sales.types';

interface QueryExecutor {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
}

export interface SaleAccessFilter {
  allowedBranchIds?: number[];
  createdByUserId?: number;
}

export interface SalePagination {
  limit: number;
  offset: number;
}

export interface SalePage {
  sales: Array<Omit<Sale, 'items'> & { created_by_user_name: string | null }>;
  total: number;
}

export interface CreateSaleRecord {
  cart_detected_at?: Date;
  branch_id: number;
  customer_id: number | null;
  discount_amount: number;
  notes: string | null;
  items: CreateSaleItemRecord[];
}

export interface SaleProductPrice {
  id: number;
  sale_price: number | null;
}

export class SaleInsufficientStockError extends Error {
  constructor(
    readonly productId: number,
    readonly availableQuantity: number,
    readonly requestedQuantity: number,
  ) {
    super('Insufficient stock for sale');
  }
}

export type CancelSaleResult =
  | { status: 'not_found' }
  | { status: 'already_cancelled' }
  | { status: 'cancelled'; sale: Sale };

type SaleRow = Omit<
  Sale,
  'subtotal' | 'discount_amount' | 'total_amount' | 'items'
> & {
  subtotal: number | string;
  discount_amount: number | string;
  total_amount: number | string;
};

@Injectable()
export class SalesRepository {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly saleItemsRepository: SaleItemsRepository,
    private readonly stockMovementsRepository: StockMovementsRepository,
  ) {}

  async getAnalytics(
    metric: SalesAnalyticsMetric,
    filter: SalesAnalyticsFilter,
    limit = 10,
  ) {
    let sql: string;
    switch (metric) {
      case 'overview':
        sql = `${this.analyticsSalesCte()}
          SELECT jsonb_build_object(
            'total_revenue', ROUND(COALESCE(SUM(total_amount), 0), 2)::text,
            'total_sales', COUNT(*),
            'average_ticket', ROUND(AVG(total_amount), 2)::text,
            'total_products_sold', (SELECT COALESCE(SUM(si.quantity), 0)::float8
              FROM sale_item si JOIN analytics_sales s ON s.id = si.sale_id),
            'average_checkout_seconds', ROUND(AVG(checkout_seconds), 3)::float8,
            'gross_profit', CASE WHEN COUNT(*) = 0 THEN '0.00' ELSE NULL END
          ) AS result FROM analytics_sales`;
        break;
      case 'revenue':
        sql = `${this.analyticsSalesCte()}, ${this.analyticsBucketsCte(filter)}
          SELECT jsonb_build_object('granularity', $6::text,
            'data', COALESCE(jsonb_agg(jsonb_build_object(
              'date', label, 'revenue', revenue) ORDER BY bucket), '[]'::jsonb)) AS result
          FROM (SELECT b.bucket, b.label,
              ROUND(COALESCE(SUM(s.total_amount), 0), 2)::text AS revenue
            FROM buckets b LEFT JOIN bucketed_sales s ON s.bucket = b.bucket
            GROUP BY b.bucket, b.label) evolution`;
        break;
      case 'top-products':
        // Allocate header discounts using historical line subtotals. Largest
        // remainder allocation preserves the exact sale total down to the cent.
        sql = `${this.analyticsSalesCte()}, line_totals AS (
            SELECT si.id, si.sale_id, si.product_id, si.quantity, si.subtotal,
              s.total_amount, SUM(si.subtotal) OVER (PARTITION BY si.sale_id) AS line_total
            FROM sale_item si JOIN analytics_sales s ON s.id = si.sale_id
          ), raw_items AS (
            SELECT *, COALESCE(subtotal * total_amount * 100 / NULLIF(line_total, 0), 0) AS cents
            FROM line_totals
          ), ranked_items AS (
            SELECT *, ROW_NUMBER() OVER (PARTITION BY sale_id ORDER BY cents - FLOOR(cents) DESC, id) AS rank,
              SUM(FLOOR(cents)) OVER (PARTITION BY sale_id) AS allocated_cents
            FROM raw_items
          ), product_totals AS (
            SELECT product_id, SUM(quantity)::float8 AS quantity_sold,
              ROUND(SUM((FLOOR(cents) + CASE WHEN rank <= total_amount * 100 - allocated_cents
                THEN 1 ELSE 0 END) / 100), 2)::text AS total_revenue
            FROM ranked_items GROUP BY product_id
          ), top_products AS (
            SELECT t.product_id::text AS product_id, p.name AS product_name,
              t.quantity_sold, t.total_revenue
            FROM product_totals t LEFT JOIN product p ON p.id = t.product_id AND p.business_id = $1
            ORDER BY t.quantity_sold DESC, t.product_id ASC LIMIT $7
          ) SELECT jsonb_build_object('data', COALESCE(jsonb_agg(to_jsonb(t)
              ORDER BY t.quantity_sold DESC, t.product_id::bigint ASC), '[]'::jsonb)) AS result
            FROM top_products t`;
        break;
      case 'sales-by-hour':
        sql = `${this.analyticsSalesCte()}, hours AS (SELECT generate_series(0, 23) AS hour),
          counts AS (SELECT EXTRACT(HOUR FROM accredited_at AT TIME ZONE $5)::int AS hour,
            COUNT(*) AS total_sales FROM analytics_sales GROUP BY 1)
          SELECT jsonb_build_object('data', jsonb_agg(jsonb_build_object(
            'hour', h.hour, 'total_sales', COALESCE(c.total_sales, 0)) ORDER BY h.hour)) AS result
          FROM hours h LEFT JOIN counts c ON c.hour = h.hour`;
        break;
      case 'checkout-time':
        sql = `${this.analyticsSalesCte()}, ${this.analyticsBucketsCte(filter)}, evolution AS (
            SELECT b.bucket, b.label, ROUND(AVG(s.checkout_seconds), 3)::float8 AS average_seconds,
              COUNT(s.checkout_seconds) AS sample_size
            FROM buckets b LEFT JOIN bucketed_sales s ON s.bucket = b.bucket
            GROUP BY b.bucket, b.label
          ) SELECT jsonb_build_object(
            'average_seconds', ROUND(AVG(checkout_seconds), 3)::float8,
            'median_seconds', percentile_cont(0.5) WITHIN GROUP (ORDER BY checkout_seconds::float8),
            'min_seconds', MIN(checkout_seconds)::float8,
            'max_seconds', MAX(checkout_seconds)::float8,
            'p90_seconds', percentile_cont(0.9) WITHIN GROUP (ORDER BY checkout_seconds::float8),
            'sample_size', COUNT(checkout_seconds), 'granularity', $6::text,
            'evolution', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'date', label, 'average_seconds', average_seconds, 'sample_size', sample_size)
              ORDER BY bucket), '[]'::jsonb) FROM evolution)
          ) AS result FROM analytics_sales`;
        break;
    }
    const result = await this.databaseService.query<{
      result: Record<string, unknown>;
    }>(sql, [
      filter.businessId,
      filter.allowedBranchIds,
      filter.from,
      filter.to,
      filter.timeZone,
      filter.granularity,
      limit,
    ]);
    return result.rows[0].result;
  }

  // One eligibility rule shared by every metric; payments are reduced to one
  // row per sale before joining items, preventing duplicated money and counts.
  private analyticsSalesCte(): string {
    return `WITH parameters AS (
      SELECT $1::bigint AS business_id, $2::bigint[] AS branch_ids,
        $3::timestamptz AS from_at, $4::timestamptz AS to_at,
        $5::text AS time_zone, $6::text AS granularity, $7::int AS product_limit
    ), paid_sales AS (
      SELECT s.id, s.total_amount, s.cart_detected_at, payments.accredited_at
      FROM parameters args JOIN sale s
        ON s.business_id = args.business_id AND s.branch_id = ANY(args.branch_ids)
      JOIN LATERAL (
        SELECT SUM(p.amount) FILTER (WHERE p.status = 'COMPLETED'
            AND o.status = 'processed' AND o.status_detail = 'accredited'
            AND o.accredited_amount = o.requested_amount AND p.amount = o.requested_amount
            AND o.accredited_at IS NOT NULL) AS paid,
          MAX(o.accredited_at) FILTER (WHERE p.status = 'COMPLETED'
            AND o.status = 'processed' AND o.status_detail = 'accredited'
            AND o.accredited_amount = o.requested_amount AND p.amount = o.requested_amount) AS accredited_at,
          BOOL_OR(p.status = 'REFUNDED' OR o.status = 'refunded') AS refunded
        FROM payment p LEFT JOIN mercadopago_orders o
          ON o.id = p.mercadopago_order_id AND o.business_id = s.business_id
        WHERE p.sale_id = s.id
      ) payments ON true
      WHERE s.status = 'COMPLETED' AND s.total_amount > 0
        AND payments.paid >= s.total_amount AND NOT COALESCE(payments.refunded, false)
        AND payments.accredited_at >= args.from_at AND payments.accredited_at < args.to_at
    ), analytics_sales AS (
      SELECT *, CASE WHEN isfinite(cart_detected_at) AND isfinite(accredited_at)
        AND accredited_at >= cart_detected_at
        THEN EXTRACT(EPOCH FROM accredited_at - cart_detected_at) END AS checkout_seconds
      FROM paid_sales
    )`;
  }

  private analyticsBucketsCte(filter: SalesAnalyticsFilter): string {
    const hourly = filter.granularity === 'hour';
    const bucket = hourly
      ? "date_bin('1 hour', accredited_at, $3::timestamptz)"
      : 'date_trunc($6, accredited_at AT TIME ZONE $5) AT TIME ZONE $5';
    const series = hourly
      ? "SELECT step AS bucket FROM generate_series($3::timestamptz, $4::timestamptz - interval '1 microsecond', interval '1 hour') step"
      : `SELECT step AT TIME ZONE $5 AS bucket FROM generate_series(
          date_trunc($6, $3::timestamptz AT TIME ZONE $5),
          date_trunc($6, ($4::timestamptz - interval '1 microsecond') AT TIME ZONE $5),
          CASE WHEN $6 = 'month' THEN interval '1 month' ELSE interval '1 day' END) step`;
    const label = hourly
      ? `to_char(bucket AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`
      : `to_char(bucket AT TIME ZONE $5, '${filter.granularity === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD'}')`;
    return `bucketed_sales AS (SELECT *, ${bucket} AS bucket FROM analytics_sales),
      bucket_series AS (${series}), buckets AS (SELECT bucket, ${label} AS label FROM bucket_series)`;
  }

  withTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.databaseService.withTransaction(work);
  }

  async findBranchStockSettings(
    client: PoolClient,
    branchId: number,
    businessId: number,
  ) {
    const result = await client.query<{ sales_stock_enabled: boolean }>(
      `SELECT sales_stock_enabled FROM branch
       WHERE id = $1 AND business_id = $2 FOR SHARE`,
      [branchId, businessId],
    );
    return result.rows[0] ?? null;
  }

  validateStock(
    client: PoolClient,
    businessId: number,
    branchId: number,
    items: SaleStockAvailabilityItem[],
  ) {
    return this.stockMovementsRepository.validateSaleStockAvailabilityInTransaction(
      client,
      businessId,
      branchId,
      items,
    );
  }

  applyStockMovement(
    ...args: Parameters<
      StockMovementsRepository['createBulkAndApplyInTransaction']
    >
  ) {
    return this.stockMovementsRepository.createBulkAndApplyInTransaction(
      ...args,
    );
  }

  async hasSaleStockMovement(
    client: PoolClient,
    businessId: number,
    sale: Sale,
  ): Promise<boolean> {
    const result = await client.query<{ has_stock_movement: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM stock_movement
         WHERE business_id = $1 AND branch_id = $2
           AND type = 'OUT' AND reason = 'SALE' AND notes = $3
       ) AS has_stock_movement`,
      [businessId, Number(sale.branch_id), `Venta #${sale.id}`],
    );
    return result.rows[0].has_stock_movement;
  }

  async createInTransaction(
    client: PoolClient,
    businessId: number,
    createdByUserId: number,
    sale: CreateSaleRecord,
    status: 'OPEN' | 'COMPLETED' = 'COMPLETED',
  ): Promise<Sale> {
    // Calculamos el subtotal desde los items que ya tienen el precio obtenido de product.
    const subtotal = this.roundCurrency(
      sale.items.reduce((sum, item) => sum + item.subtotal, 0),
    );
    // Restamos el descuento validado para guardar el total final de la venta.
    const totalAmount = this.roundCurrency(subtotal - sale.discount_amount);

    // Guardamos la cabecera de la venta; todavía no se confirma nada en la base.
    const result = await client.query<SaleRow>(
      `
          INSERT INTO sale (
            business_id,
            branch_id,
            customer_id,
            status,
            subtotal,
            discount_amount,
            total_amount,
            notes,
            created_by,
            cart_detected_at
          )
          VALUES ($1, $2, $3, $9, $4, $5, $6, $7, $8, $10)
          RETURNING *
        `,
      [
        businessId,
        sale.branch_id,
        sale.customer_id,
        subtotal,
        sale.discount_amount,
        totalAmount,
        sale.notes,
        createdByUserId,
        status,
        sale.cart_detected_at ?? null,
      ],
    );
    // Convertimos la fila recién creada al formato que devuelve la API.
    const created = this.mapSale(result.rows[0]);

    // Guardamos todos los productos y cantidades vendidos, dentro de la misma transacción.
    created.items = await this.saleItemsRepository.createMany(
      client,
      created.id,
      sale.items,
    );

    return created;
  }

  async lockForCheckout(
    client: PoolClient,
    businessId: number,
    saleId: number,
  ) {
    const result = await client.query<SaleRow>(
      'SELECT * FROM sale WHERE id=$1 AND business_id=$2 FOR UPDATE',
      [saleId, businessId],
    );
    return result.rows[0]
      ? this.getSaleWithItems(client, this.mapSale(result.rows[0]))
      : null;
  }

  async setCheckoutStatus(
    client: PoolClient,
    businessId: number,
    saleId: number,
    status: 'COMPLETED' | 'CANCELLED',
  ) {
    await client.query(
      'UPDATE sale SET status=$3, updated_at=NOW() WHERE id=$1 AND business_id=$2',
      [saleId, businessId, status],
    );
  }

  async hasMercadoPagoPayment(
    client: PoolClient,
    businessId: number,
    saleId: number,
  ) {
    const result = await client.query(
      `SELECT 1 FROM payment p JOIN sale s ON s.id=p.sale_id
       WHERE s.id=$1 AND s.business_id=$2 AND p.mercadopago_order_id IS NOT NULL LIMIT 1`,
      [saleId, businessId],
    );
    return result.rows.length > 0;
  }

  async findByIdForBusiness(
    id: number,
    businessId: number,
    accessFilter?: SaleAccessFilter,
  ): Promise<SaleDetail | null> {
    const values: unknown[] = [id, businessId];
    const conditions = ['s.id = $1', 's.business_id = $2'];
    this.applyAccessFilter(conditions, values, accessFilter);

    const result = await this.databaseService.query<
      SaleRow & { customer_name: string | null }
    >(
      `
        SELECT s.*, c.name AS customer_name, (
          SELECT MIN(o.accredited_at)
          FROM payment p JOIN mercadopago_orders o ON o.id = p.mercadopago_order_id
          WHERE p.sale_id = s.id AND o.business_id = s.business_id
        ) AS accredited_at
        FROM sale s
        LEFT JOIN customer c
          ON c.id = s.customer_id AND c.business_id = s.business_id
        WHERE ${conditions.join('\n          AND ')}
      `,
      values,
    );
    const sale = result.rows[0];

    if (!sale) {
      return null;
    }

    const detail = await this.getSaleWithItems(
      this.databaseService,
      this.mapSale(sale),
    );
    return { ...detail, customer_name: sale.customer_name ?? null };
  }

  async isFullyPaidForBusiness(
    id: number,
    businessId: number,
    executor: QueryExecutor = this.databaseService,
  ): Promise<boolean> {
    const result = await executor.query<{ paid: boolean }>(
      `SELECT s.status = 'COMPLETED' AND s.total_amount > 0
         AND s.total_amount <= (
           SELECT COALESCE(SUM(p.amount), 0)
           FROM payment p
           WHERE p.sale_id = s.id AND p.status = 'COMPLETED'
         ) AS paid
       FROM sale s
       WHERE s.id = $1 AND s.business_id = $2`,
      [id, businessId],
    );
    return result.rows[0]?.paid === true;
  }

  async lockForLoyaltySync(
    client: PoolClient,
    id: number,
    businessId: number,
    allowedBranchIds: number[],
  ): Promise<Sale | null> {
    const result = await client.query<SaleRow>(
      `SELECT s.* FROM sale s
       JOIN branch b ON b.id = s.branch_id AND b.business_id = s.business_id
       WHERE s.id = $1 AND s.business_id = $2
         AND s.branch_id = ANY($3::bigint[])
       FOR UPDATE OF s`,
      [id, businessId, allowedBranchIds],
    );
    return result.rows[0] ? this.mapSale(result.rows[0]) : null;
  }

  async upsertLoyaltyCustomer(
    client: PoolClient,
    businessId: number,
    customer: LoyaltyCustomerSyncInput,
  ): Promise<string> {
    const result = await client.query<{ id: string }>(
      `INSERT INTO customer (business_id, external_reference, name, phone, email)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (business_id, external_reference) DO UPDATE
       SET name = EXCLUDED.name, phone = EXCLUDED.phone,
           email = EXCLUDED.email, updated_at = NOW()
       RETURNING id::text`,
      [
        businessId,
        customer.external_reference,
        customer.name,
        customer.phone,
        customer.email,
      ],
    );
    return result.rows[0].id;
  }

  async attachLoyaltyCustomer(
    client: PoolClient,
    id: number,
    businessId: number,
    customerId: string,
  ): Promise<boolean> {
    const result = await client.query(
      `UPDATE sale SET customer_id = $3, updated_at = NOW()
       WHERE id = $1 AND business_id = $2
         AND (customer_id IS NULL OR customer_id = $3)`,
      [id, businessId, customerId],
    );
    return result.rowCount === 1;
  }

  async findAllForBusiness(
    businessId: number,
    accessFilter?: SaleAccessFilter,
    pagination: SalePagination = { limit: 10, offset: 0 },
    filters: SalesListFilter = {},
  ): Promise<SalePage> {
    // Empezamos por el negocio autorizado para no exponer ventas de otro tenant.
    const values: unknown[] = [businessId];
    const conditions = ['s.business_id = $1'];
    // Agregamos las restricciones de sucursal o de ventas propias cuando corresponda.
    this.applyAccessFilter(conditions, values, accessFilter);

    for (const [value, column, operator] of [
      [filters.from, 'created_at', '>='],
      [filters.to, 'created_at', '<'],
      [filters.minAmount, 'total_amount', '>='],
      [filters.maxAmount, 'total_amount', '<='],
      [filters.status, 'status', '='],
      [filters.branchId, 'branch_id', '='],
    ] as const) {
      if (value === undefined) continue;
      values.push(value);
      conditions.push(`s.${column} ${operator} $${values.length}`);
    }
    const sortColumn =
      filters.sortBy === 'total_amount' ? 's.total_amount' : 's.created_at';
    const direction = filters.order === 'asc' ? 'ASC' : 'DESC';

    const countResult = await this.databaseService.query<{ total: string }>(
      `
        SELECT COUNT(*) AS total
        FROM sale s
        WHERE ${conditions.join('\n          AND ')}
      `,
      values,
    );
    const pageValues = [...values, pagination.limit, pagination.offset];

    const result = await this.databaseService.query<
      SaleRow & { created_by_user_name: string | null }
    >(
      `
        SELECT s.*, u.name AS created_by_user_name, (
          SELECT MIN(o.accredited_at)
          FROM payment p JOIN mercadopago_orders o ON o.id = p.mercadopago_order_id
          WHERE p.sale_id = s.id AND o.business_id = s.business_id
        ) AS accredited_at
        FROM sale s
        LEFT JOIN app_user u
          ON u.id = s.created_by
          AND (u.business_id = s.business_id OR u.business_id IS NULL)
        WHERE ${conditions.join('\n          AND ')}
        ORDER BY ${sortColumn} ${direction}, s.id ${direction}
        LIMIT $${pageValues.length - 1}
        OFFSET $${pageValues.length}
      `,
      pageValues,
    );

    // El listado es liviano: devuelve las cabeceras; el detalle trae los items.
    return {
      sales: result.rows.map((row) => {
        const { items: _items, ...sale } = this.mapSale(row);
        return { ...sale, created_by_user_name: row.created_by_user_name };
      }),
      total: Number(countResult.rows[0]?.total ?? 0),
    };
  }

  async cancelForBusiness(
    id: number,
    businessId: number,
    beforeCancel: (client: PoolClient, sale: Sale) => Promise<void>,
    accessFilter?: SaleAccessFilter,
  ): Promise<CancelSaleResult> {
    // Abrimos una transacción única para que el reintegro de stock y el cambio de estado sean inseparables.
    return this.databaseService.withTransaction(async (client) => {
      // Preparamos filtros por id, negocio y alcance antes de bloquear la venta.
      const values: unknown[] = [id, businessId];
      const conditions = ['s.id = $1', 's.business_id = $2'];
      this.applyAccessFilter(conditions, values, accessFilter);

      // Bloqueamos la venta para que dos solicitudes no puedan anularla y reponer stock al mismo tiempo.
      const saleResult = await client.query<SaleRow>(
        `
          SELECT s.*
          FROM sale s
          WHERE ${conditions.join('\n            AND ')}
          FOR UPDATE
        `,
        values,
      );
      const saleRow = saleResult.rows[0];

      // Si la venta no existe o no pertenece al alcance autorizado, no hacemos ningún cambio.
      if (!saleRow) {
        return { status: 'not_found' };
      }

      // Si ya fue anulada, evitamos crear un segundo reintegro de stock.
      if (saleRow.status === 'CANCELLED') {
        return { status: 'already_cancelled' };
      }

      // Leemos los items originales para saber exactamente qué cantidades hay que restituir.
      const sale = await this.getSaleWithItems(client, this.mapSale(saleRow));

      await beforeCancel(client, sale);

      // Marcamos la venta como anulada solo después de reponer todo el stock correctamente.
      const cancelledResult = await client.query<SaleRow>(
        `
          UPDATE sale
          SET status = 'CANCELLED', updated_at = NOW()
          WHERE id = $1
          RETURNING *
        `,
        [id],
      );

      // Devolvemos el detalle actualizado; DatabaseService hará COMMIT al terminar sin errores.
      return {
        status: 'cancelled',
        sale: {
          ...this.mapSale(cancelledResult.rows[0]),
          items: sale.items,
        },
      };
    });
  }

  async branchBelongsToBusinessAndAccess(
    branchId: number,
    businessId: number,
    accessFilter?: SaleAccessFilter,
  ): Promise<boolean> {
    const values: unknown[] = [branchId, businessId];
    const conditions = ['id = $1', 'business_id = $2'];

    if (accessFilter?.allowedBranchIds !== undefined) {
      if (accessFilter.allowedBranchIds.length === 0) {
        return false;
      }

      values.push(accessFilter.allowedBranchIds);
      conditions.push(`id = ANY($${values.length}::bigint[])`);
    }

    const result = await this.databaseService.query(
      `
        SELECT 1
        FROM branch
        WHERE ${conditions.join('\n          AND ')}
        LIMIT 1
      `,
      values,
    );

    return result.rowCount === 1;
  }

  async customerBelongsToBusiness(
    customerId: number,
    businessId: number,
  ): Promise<boolean> {
    const result = await this.databaseService.query(
      `
        SELECT 1
        FROM customer
        WHERE id = $1
          AND business_id = $2
        LIMIT 1
      `,
      [customerId, businessId],
    );

    return result.rowCount === 1;
  }

  async findProductsForSale(
    productIds: number[],
    businessId: number,
    activeOnly = false,
  ): Promise<SaleProductPrice[]> {
    const result = await this.databaseService.query<{
      id: number | string;
      sale_price: number | string | null;
    }>(
      `
        SELECT id, sale_price
        FROM product
        WHERE business_id = $1
          AND id = ANY($2::bigint[])
          ${activeOnly ? "AND status = 'ACTIVE'" : ''}
      `,
      [businessId, productIds],
    );

    return result.rows.map((product) => ({
      id: Number(product.id),
      sale_price:
        product.sale_price === null ? null : Number(product.sale_price),
    }));
  }

  private async getSaleWithItems(
    executor: QueryExecutor,
    sale: Sale,
  ): Promise<Sale> {
    const items = await executor.query<{
      id: number;
      sale_id: number;
      product_id: number;
      product_name: string | null;
      quantity: number | string;
      unit_price: number | string;
      subtotal: number | string;
      created_at: Date;
    }>(
      `
        SELECT si.*, p.name AS product_name
        FROM sale_item si
        LEFT JOIN product p
          ON p.id = si.product_id
          AND p.business_id = $2
        WHERE si.sale_id = $1
        ORDER BY si.id ASC
      `,
      [sale.id, sale.business_id],
    );

    return {
      ...sale,
      items: items.rows.map((item) => ({
        ...item,
        quantity: Number(item.quantity),
        unit_price: Number(item.unit_price),
        subtotal: Number(item.subtotal),
      })),
    };
  }

  private mapSale(row: SaleRow): Sale {
    const detectedAt = row.cart_detected_at ?? null;
    const accreditedAt = row.accredited_at ?? null;
    const elapsed =
      detectedAt && accreditedAt
        ? (accreditedAt.getTime() - detectedAt.getTime()) / 1000
        : null;
    return {
      ...row,
      cart_detected_at: detectedAt,
      accredited_at: accreditedAt,
      duration_seconds: elapsed !== null && elapsed >= 0 ? elapsed : null,
      subtotal: Number(row.subtotal),
      discount_amount: Number(row.discount_amount),
      total_amount: Number(row.total_amount),
      items: [],
    };
  }

  private roundCurrency(value: number): number {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  private applyAccessFilter(
    conditions: string[],
    values: unknown[],
    accessFilter?: SaleAccessFilter,
  ): void {
    if (accessFilter?.allowedBranchIds !== undefined) {
      if (accessFilter.allowedBranchIds.length === 0) {
        conditions.push('FALSE');
      } else {
        values.push(accessFilter.allowedBranchIds);
        conditions.push(`branch_id = ANY($${values.length}::bigint[])`);
      }
    }

    if (accessFilter?.createdByUserId !== undefined) {
      values.push(accessFilter.createdByUserId);
      conditions.push(`created_by = $${values.length}`);
    }
  }
}
