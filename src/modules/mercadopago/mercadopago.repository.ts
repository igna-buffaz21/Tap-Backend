import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../../database/database.service';
import type {
  MercadoPagoOrder,
  OrderSnapshot,
  OrderReservationInput,
  OrderPaymentStatus,
} from './types/mercadopago.types';

@Injectable()
export class MercadoPagoRepository {
  constructor(private readonly database: DatabaseService) {}

  async findPaymentStatus(
    businessId: number,
    id: string,
  ): Promise<OrderPaymentStatus | null> {
    const result = await this.database.query<OrderPaymentStatus>(
      `SELECT o.id, o.mercado_pago_order_id, o.requested_amount, o.accredited_amount,
         o.currency, o.status, o.status_detail, o.expires_at, o.accredited_at,
         s.id AS sale_id, p.id AS internal_payment_id,
         s.status AS sale_status, p.status AS payment_status,
         s.cart_detected_at,
         CASE WHEN o.accredited_at >= s.cart_detected_at THEN
           EXTRACT(EPOCH FROM (o.accredited_at - s.cart_detected_at))::float8
         END AS duration_seconds
       FROM mercadopago_orders o
       LEFT JOIN (payment p JOIN sale s ON s.id=p.sale_id AND s.business_id=$1)
         ON p.mercadopago_order_id=o.id
       WHERE o.business_id=$1 AND o.id=$2`,
      [businessId, id],
    );
    return result.rows[0] ?? null;
  }

  async withCheckoutSavepoint<T>(client: PoolClient, work: () => Promise<T>) {
    await client.query('SAVEPOINT checkout_completion');
    try {
      const result = await work();
      await client.query('RELEASE SAVEPOINT checkout_completion');
      return result;
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT checkout_completion');
      await client.query('RELEASE SAVEPOINT checkout_completion');
      throw error;
    }
  }

  async findByKey(businessId: number, key: string, client?: PoolClient) {
    const executor: Pick<DatabaseService, 'query'> = client ?? this.database;
    const result = await executor.query<MercadoPagoOrder>(
      `SELECT * FROM mercadopago_orders WHERE business_id=$1 AND idempotency_key=$2 ${client ? 'FOR UPDATE' : ''}`,
      [businessId, key],
    );
    return result.rows[0] ?? null;
  }

  async reserve(
    input: OrderReservationInput,
  ): Promise<MercadoPagoOrder | null> {
    return (
      (await this.insertReservation(input, this.database)) ??
      this.findByKey(input.businessId, input.idempotencyKey)
    );
  }

  withCheckoutReservation<T>(
    input: OrderReservationInput,
    work: (
      order: MercadoPagoOrder | null,
      created: boolean,
      client: PoolClient,
    ) => Promise<T>,
  ) {
    return this.database.withTransaction(async (client) => {
      const inserted = await this.insertReservation(input, client);
      const order =
        inserted ??
        (await this.findByKey(input.businessId, input.idempotencyKey, client));
      return work(order, inserted !== null, client);
    });
  }

  private async insertReservation(
    input: OrderReservationInput,
    executor: Pick<DatabaseService, 'query'>,
  ) {
    const inserted = await executor.query<MercadoPagoOrder>(
      `INSERT INTO mercadopago_orders (
         business_id, external_reference, idempotency_key, requested_amount
       ) VALUES ($1,$2,$3,$4)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [
        input.businessId,
        `TAP-${randomUUID()}`,
        input.idempotencyKey,
        input.amount,
      ],
    );
    return inserted.rows[0] ?? null;
  }

  async findByReference(businessId: number, reference: string) {
    const result = await this.database.query<MercadoPagoOrder>(
      'SELECT * FROM mercadopago_orders WHERE business_id = $1 AND external_reference = $2',
      [businessId, reference],
    );
    return result.rows[0] ?? null;
  }

  // Serialize API reads and writes for one local order, including webhook delivery.
  withLockedOrder<T>(
    businessId: number,
    id: string,
    work: (order: MercadoPagoOrder | null, client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return this.database.withTransaction(async (client) => {
      await client.query("SET LOCAL lock_timeout = '5s'");
      const result = await client.query<MercadoPagoOrder>(
        'SELECT * FROM mercadopago_orders WHERE business_id = $1 AND id = $2 FOR UPDATE',
        [businessId, id],
      );
      return work(result.rows[0] ?? null, client);
    });
  }

  async updateSnapshot(
    client: PoolClient,
    order: MercadoPagoOrder,
    snapshot: OrderSnapshot,
  ) {
    const result = await client.query<MercadoPagoOrder>(
      `UPDATE mercadopago_orders SET
         mercado_pago_order_id=$3, mercado_pago_payment_id=$4,
         accredited_amount=$5, status=$6, status_detail=$7, payment_method=$8,
         qr_data=COALESCE($9, qr_data), expires_at=COALESCE(expires_at, $10),
         accredited_at=COALESCE(accredited_at, $11), provider_updated_at=$12,
         updated_at=NOW()
       WHERE id=$1 AND business_id=$2 RETURNING *`,
      [
        order.id,
        order.business_id,
        snapshot.mercado_pago_order_id,
        snapshot.mercado_pago_payment_id,
        snapshot.accredited_amount,
        snapshot.status,
        snapshot.status_detail,
        snapshot.payment_method,
        snapshot.qr_data,
        snapshot.expires_at,
        snapshot.accredited_at,
        snapshot.provider_updated_at,
      ],
    );
    return result.rows[0];
  }

  // Commit the cancellation key before the remote call so rollback cannot lose it.
  async ensureCancelKey(businessId: number, id: string) {
    await this.database.query(
      `UPDATE mercadopago_orders SET cancel_idempotency_key=$3, updated_at=NOW()
       WHERE business_id=$1 AND id=$2 AND cancel_idempotency_key IS NULL`,
      [businessId, id, randomUUID()],
    );
  }
}
