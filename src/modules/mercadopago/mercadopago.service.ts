import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { Observable } from 'rxjs';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import * as QRCode from 'qrcode';
import { AuthorizationScopeService } from '../auth/authorization-scope.service';
import { User } from '../users/entities/user.entity';
import { MercadoPagoRepository } from './mercadopago.repository';
import { CreateMercadoPagoOrderDto } from './types/dto/create-mercadopago-order.dto';
import { SalesService } from '../sales/sales.service';
import { PaymentsService } from '../payments/payments.service';
import type { RfidProductFlowResult } from '../esp32/types/esp32.types';
import type {
  MercadoPagoOrder,
  OrderSnapshot,
  ProviderOrder,
  OrderPaymentStatus,
} from './types/mercadopago.types';
import type { RfidCheckout } from '../payments/types/rfid-checkout.types';
import type { TestCheckoutDto } from '../sales/types/dto/test-checkout.dto';
import type { CheckoutQuote } from '../sales/types/sales.types';

@Injectable()
export class MercadoPagoService {
  private readonly logger = new Logger(MercadoPagoService.name);

  constructor(
    private readonly repository: MercadoPagoRepository,
    private readonly config: ConfigService,
    private readonly authorization: AuthorizationScopeService,
    private readonly sales: SalesService,
    private readonly payments: PaymentsService,
  ) {}

  async createRfidCheckout(
    user: User,
    branchValue: unknown,
    keyValue: unknown,
    scan: () => Promise<RfidProductFlowResult>,
  ) {
    const businessId = this.businessForUser(user);
    const key = this.uuid(keyValue, 'X-Idempotency-Key');
    const branchId = await this.sales.validateRfidCheckoutBranch(
      branchValue,
      user,
    );
    const previous = await this.repository.findByKey(businessId, key);
    const previousCheckout = previous
      ? await this.payments.getRfidCheckout(businessId, previous.id)
      : null;
    let orderId: string;
    if (previous && previousCheckout) {
      if (
        previousCheckout.branch_id !== branchId ||
        previousCheckout.created_by !== user.authorization!.userId ||
        previousCheckout.items.some((item) => item.rfid_epcs.length === 0)
      )
        throw new ConflictException('Key is already used by another operation');
      orderId = previous.id;
    } else {
      if (previous)
        throw new ConflictException(
          'Key is already used by a standalone order',
        );
      const flow = await scan();
      const quote = await this.sales.quoteRfidCheckout(branchId, flow, user);
      orderId = await this.reserveCheckout(businessId, key, quote);
    }
    const checkout = await this.payments.getRfidCheckout(businessId, orderId);
    if (!checkout) throw new ConflictException('Checkout preparation failed');
    const paymentOrder =
      checkout.payment_status === 'PENDING'
        ? await this.createOrder(
            { amount: checkout.amount, description: 'Compra RFID TAP' },
            user,
            key,
          )
        : await this.getOrder(orderId, user);
    return {
      products: checkout.items.flatMap((item) =>
        item.rfid_epcs.map((epc) => ({ epc, product: item.product })),
      ),
      total: checkout.items.reduce((sum, item) => sum + item.quantity, 0),
      payment_order: paymentOrder,
    };
  }

  async createTestCheckout(
    user: User,
    dto: TestCheckoutDto,
    keyValue: unknown,
  ) {
    const businessId = this.businessForUser(user);
    const key = this.uuid(keyValue, 'X-Idempotency-Key');
    const sale = await this.sales.validateTestCheckout(dto, user);
    const previous = await this.repository.findByKey(businessId, key);
    let checkout = previous
      ? await this.payments.getRfidCheckout(businessId, previous.id)
      : null;
    let orderId: string;
    if (previous) {
      if (!checkout) {
        throw new ConflictException(
          'Key is already used by a standalone order',
        );
      }
      // Compare the original cart without recalculating its saved prices.
      const originalItems = checkout.items
        .map((item) => [item.product_id, item.quantity])
        .sort((a, b) => a[0] - b[0]);
      const requestedItems = sale.items
        .map((item) => [item.product_id, item.quantity])
        .sort((a, b) => a[0] - b[0]);
      if (
        checkout.branch_id !== sale.branch_id ||
        checkout.created_by !== user.authorization!.userId ||
        checkout.items.some((item) => item.rfid_epcs.length > 0) ||
        JSON.stringify(originalItems) !== JSON.stringify(requestedItems)
      ) {
        throw new ConflictException('Key is already used by another checkout');
      }
      orderId = previous.id;
    } else {
      const quote = await this.sales.quoteTestCheckout(sale, user);
      orderId = await this.reserveCheckout(businessId, key, quote);
      checkout = await this.payments.getRfidCheckout(businessId, orderId);
    }
    if (!checkout) throw new ConflictException('Checkout preparation failed');
    const paymentOrder =
      checkout.payment_status === 'PENDING'
        ? await this.createOrder(
            {
              amount: checkout.amount,
              description: 'Compra de prueba sin RFID',
            },
            user,
            key,
          )
        : await this.getOrder(orderId, user);
    return {
      sale_id: checkout.sale_id,
      items: checkout.items.map((item) => ({
        product_id: item.product_id,
        quantity: item.quantity,
        unit_price: item.unit_price,
        subtotal: item.subtotal,
      })),
      total_amount: checkout.amount,
      payment_order: paymentOrder,
    };
  }

  private reserveCheckout(
    businessId: number,
    key: string,
    quote: CheckoutQuote,
  ): Promise<string> {
    return this.repository.withCheckoutReservation(
      { businessId, idempotencyKey: key, amount: quote.amount },
      async (local, created, client) => {
        if (!local || local.requested_amount !== quote.amount) {
          throw new ConflictException('Idempotency key is already used');
        }
        await this.payments.prepareRfidCheckout(
          client,
          local,
          quote.sale,
          quote.userId,
          created,
        );
        return local.id;
      },
    );
  }

  async cancelRfidCheckout(keyValue: unknown, user: User) {
    const businessId = this.businessForUser(user);
    const key = this.uuid(keyValue, 'X-Idempotency-Key');
    const existing = await this.repository.findByKey(businessId, key);
    if (!existing) return;
    const checkout = await this.payments.getRfidCheckout(
      businessId,
      existing.id,
    );
    if (!checkout || checkout.created_by !== user.authorization!.userId)
      throw new ForbiddenException('Checkout does not belong to user');
    let remoteFailed = false;
    if (existing.mercado_pago_order_id && existing.status === 'created') {
      try {
        await this.cancelOrder(existing.id, user);
      } catch {
        remoteFailed = true;
      }
    }
    await this.repository.withLockedOrder(
      businessId,
      existing.id,
      async (order, client) => {
        if (order) await this.payments.abortRfidCheckout(client, order);
      },
    );
    if (remoteFailed)
      throw new ServiceUnavailableException(
        'No se pudo confirmar la cancelación en Mercado Pago. Contactá al operador.',
      );
  }

  async createOrder(
    dto: CreateMercadoPagoOrderDto,
    user: User,
    requestKey: unknown,
  ) {
    const businessId = this.businessForUser(user);
    const key = this.uuid(requestKey, 'X-Idempotency-Key');
    if (
      !dto ||
      typeof dto !== 'object' ||
      Array.isArray(dto) ||
      Object.keys(dto).some(
        (field) => !['amount', 'description'].includes(field),
      )
    ) {
      throw new BadRequestException('Only amount and description are accepted');
    }
    const amount = this.money(dto.amount);
    if (amount === '0.00')
      throw new BadRequestException('amount must be positive');
    if (
      typeof dto.description !== 'string' ||
      !dto.description.trim() ||
      dto.description.trim().length > 150
    ) {
      throw new BadRequestException(
        'description must contain 1 to 150 characters',
      );
    }
    this.setting('USER_ID');
    // The client's key is also the provider key; reserve it before any remote call.
    const reserved = await this.repository.reserve({
      businessId,
      idempotencyKey: key,
      amount,
    });
    if (!reserved)
      throw new ConflictException(
        'Idempotency key is unavailable for this business',
      );
    if (reserved.requested_amount !== amount) {
      throw new ConflictException(
        'Idempotency key was already used with a different request',
      );
    }
    const order = await this.repository.withLockedOrder(
      businessId,
      reserved.id,
      async (local, client) => {
        const row = this.requireOrder(local);
        // A webhook can recover the remote ID before the creation response is
        // saved. Replay creation with its original key if its QR is still missing.
        if (
          row.mercado_pago_order_id &&
          (row.qr_data || row.status !== 'created')
        ) {
          return this.refresh(client, row);
        }
        // Mercado Pago documents a 24h idempotency window. Never blindly recreate
        // an unresolved operation after that window has elapsed.
        if (Date.now() - row.created_at.getTime() >= 23 * 60 * 60 * 1000) {
          throw new ConflictException(
            'Unresolved creation requires reconciliation before another attempt',
          );
        }
        const remote = await this.request(
          'POST',
          '/v1/orders',
          row.idempotency_key,
          {
            type: 'qr',
            external_reference: row.external_reference,
            description: dto.description.trim(),
            total_amount: row.requested_amount,
            expiration_time: this.expirationTime(),
            config: {
              qr: {
                external_pos_id: this.setting('EXTERNAL_POS_ID'),
                mode: 'dynamic',
              },
            },
            transactions: { payments: [{ amount: row.requested_amount }] },
          },
        );
        return this.saveRemote(client, row, remote);
      },
    );
    if (order.status === 'created' && !order.qr_data) {
      throw new BadGatewayException(
        'Order saved without QR content; retry creation with the same key',
      );
    }
    return this.response(order);
  }

  async getOrder(id: string, user: User) {
    const businessId = this.businessForUser(user);
    const order = await this.repository.withLockedOrder(
      businessId,
      this.uuid(id, 'id'),
      async (local, client) => {
        const row = this.requireOrder(local);
        return row.mercado_pago_order_id ? this.refresh(client, row) : row;
      },
    );
    return this.response(order);
  }

  async observeOrder(
    id: string,
    user: User,
  ): Promise<Observable<MessageEvent>> {
    const businessId = this.businessForUser(user);
    const orderId = this.uuid(id, 'id');
    const initial = await this.repository.findPaymentStatus(
      businessId,
      orderId,
    );
    if (!initial) throw new NotFoundException('Mercado Pago order not found');

    return new Observable((subscriber) => {
      let closed = false;
      let reading = false;
      let previous = '';
      const emit = (row: OrderPaymentStatus) => {
        const checkout =
          row.internal_payment_id === null
            ? null
            : {
                payment_id: Number(row.internal_payment_id),
                sale_id: Number(row.sale_id),
                sale_status: row.sale_status!,
                payment_status: row.payment_status!,
              };
        const status = this.checkoutStatus(row, checkout);
        const data = {
          id: row.id,
          order_id: row.mercado_pago_order_id,
          amount: row.requested_amount,
          accredited_amount: row.accredited_amount,
          currency: row.currency,
          status: row.status,
          status_detail: row.status_detail,
          expires_at: row.expires_at,
          accredited_at: row.accredited_at,
          cart_detected_at: row.cart_detected_at,
          duration_seconds: row.duration_seconds,
          checkout: checkout
            ? {
                ...checkout,
                status,
                success: status === 'completed',
                error:
                  status === 'error'
                    ? 'No se pudo completar la compra. Contactá al operador.'
                    : null,
              }
            : null,
        };
        const serialized = JSON.stringify(data);
        if (serialized !== previous) {
          previous = serialized;
          subscriber.next({ type: 'payment', data });
        }
      };
      emit(initial);
      // Read committed local state: works across API instances without polling MP.
      const polling = setInterval(() => {
        if (closed || reading) return;
        reading = true;
        void this.repository
          .findPaymentStatus(businessId, orderId)
          .then((row) => {
            if (closed) return;
            if (!row) throw new Error('Order no longer available');
            emit(row);
          })
          .catch(() => {
            if (closed) return;
            subscriber.next({
              type: 'paymentError',
              data: {
                message: 'Could not read payment status; reconnect to resume',
              },
            });
            subscriber.complete();
          })
          .finally(() => {
            reading = false;
          });
      }, 1000);
      const heartbeat = setInterval(
        () => subscriber.next({ type: 'heartbeat', data: {} }),
        15000,
      );
      return () => {
        closed = true;
        clearInterval(polling);
        clearInterval(heartbeat);
      };
    });
  }

  async cancelOrder(id: string, user: User) {
    const businessId = this.businessForUser(user);
    const orderId = this.uuid(id, 'id');
    await this.repository.ensureCancelKey(businessId, orderId);
    const order = await this.repository.withLockedOrder(
      businessId,
      orderId,
      async (local, client) => {
        let row = this.requireOrder(local);
        if (!row.mercado_pago_order_id)
          throw new ConflictException(
            'Retry creation before cancelling this order',
          );
        row = await this.refresh(client, row);
        if (row.status === 'canceled') return row;
        if (row.status !== 'created')
          throw new ConflictException('Only pending orders can be cancelled');
        await this.request(
          'POST',
          `/v1/orders/${encodeURIComponent(row.mercado_pago_order_id!)}/cancel`,
          row.cancel_idempotency_key!,
        );
        // Read the authoritative resource again rather than assuming cancellation succeeded.
        return this.refresh(client, row);
      },
    );
    return this.response(order);
  }

  async generateQr(qrData: string): Promise<string> {
    if (typeof qrData !== 'string' || !qrData || qrData.length > 10000) {
      throw new BadGatewayException(
        'Mercado Pago did not return usable QR content',
      );
    }
    return QRCode.toDataURL(qrData, {
      type: 'image/png',
      errorCorrectionLevel: 'M',
      margin: 4,
      width: 512,
    });
  }

  validateWebhookSignature(
    signature: unknown,
    requestId: unknown,
    dataId: unknown,
  ): void {
    const secret = this.setting('WEBHOOK_SECRET');
    if (
      typeof signature !== 'string' ||
      !signature ||
      typeof requestId !== 'string' ||
      !requestId ||
      typeof dataId !== 'string' ||
      !/^ORD[A-Za-z0-9]+$/.test(dataId)
    ) {
      this.logger.warn({
        event: 'mercadopago_webhook_rejected',
        reason: 'missing_or_invalid_fields',
        has_signature: typeof signature === 'string' && signature.length > 0,
        has_request_id: typeof requestId === 'string' && requestId.length > 0,
        has_query_data_id: typeof dataId === 'string' && dataId.length > 0,
        valid_order_id:
          typeof dataId === 'string' && /^ORD[A-Za-z0-9]+$/.test(dataId),
      });
      throw new UnauthorizedException('Invalid webhook signature');
    }
    const parts = signature.split(',').map((part) => part.trim().split('='));
    const timestamps = parts.filter(([key]) => key === 'ts');
    const hashes = parts.filter(([key]) => key === 'v1');
    const ts = timestamps[0]?.[1];
    const hash = hashes[0]?.[1];
    if (
      timestamps.length !== 1 ||
      hashes.length !== 1 ||
      !ts ||
      !/^\d+$/.test(ts) ||
      !hash ||
      !/^[a-fA-F0-9]{64}$/.test(hash)
    ) {
      this.logger.warn({
        event: 'mercadopago_webhook_rejected',
        reason: 'malformed_signature',
      });
      throw new UnauthorizedException('Invalid webhook signature');
    }
    // Current Node SDK preserves case; support the lowercase manifest as well.
    // Both paths require a valid HMAC with the same application secret.
    const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
    const expected = createHmac('sha256', secret).update(manifest).digest();
    const lowercaseManifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;
    const lowercaseExpected = createHmac('sha256', secret)
      .update(lowercaseManifest)
      .digest();
    const received = Buffer.from(hash, 'hex');
    const matchesOriginal = timingSafeEqual(expected, received);
    const matchesLowercase = timingSafeEqual(lowercaseExpected, received);
    if (!matchesOriginal && !matchesLowercase) {
      this.logger.warn({
        event: 'mercadopago_webhook_rejected',
        reason: 'signature_mismatch',
        checked_id_formats: ['original', 'lowercase'],
      });
      throw new UnauthorizedException('Invalid webhook signature');
    }
    if (!matchesOriginal) {
      this.logger.log({
        event: 'mercadopago_webhook_signature_compatibility',
        id_normalization: 'lowercase',
      });
    }
  }

  async handleWebhook(
    body: unknown,
    dataId: unknown,
    signature: unknown,
    requestId: unknown,
  ) {
    const event = body as {
      type?: unknown;
      action?: unknown;
      data?: { id?: unknown; status?: unknown; status_detail?: unknown };
    } | null;
    this.logger.log({
      event: 'mercadopago_webhook_received',
      order_id: typeof dataId === 'string' ? dataId.slice(0, 100) : null,
      type: typeof event?.type === 'string' ? event.type.slice(0, 100) : null,
      action:
        typeof event?.action === 'string' ? event.action.slice(0, 100) : null,
      reported_status:
        typeof event?.data?.status === 'string'
          ? event.data.status.slice(0, 100)
          : null,
      reported_status_detail:
        typeof event?.data?.status_detail === 'string'
          ? event.data.status_detail.slice(0, 100)
          : null,
    });
    this.validateWebhookSignature(signature, requestId, dataId);
    this.logger.log({
      event: 'mercadopago_webhook_signature_valid',
      order_id: dataId,
    });
    if (!event || event.type !== 'order' || event.data?.id !== dataId) {
      throw new BadRequestException(
        'Expected an Order notification matching data.id',
      );
    }
    const businessId = this.configuredBusiness();
    // The body is a signal only. Even the external reference comes from the API.
    const remote = await this.request(
      'GET',
      `/v1/orders/${encodeURIComponent(dataId as string)}`,
    );
    if (
      remote.id !== dataId ||
      String(remote.user_id) !== this.setting('USER_ID') ||
      typeof remote.external_reference !== 'string'
    ) {
      throw new BadGatewayException(
        'Provider order does not match configured seller',
      );
    }
    const local = await this.repository.findByReference(
      businessId,
      remote.external_reference,
    );
    if (!local)
      throw new NotFoundException('Local Mercado Pago order not found');
    const saved = await this.repository.withLockedOrder(
      businessId,
      local.id,
      async (found, client) => {
        const row = this.requireOrder(found);
        if (row.mercado_pago_order_id && row.mercado_pago_order_id !== dataId) {
          throw new BadGatewayException('Provider order identifier mismatch');
        }
        // Fetch under the row lock, so simultaneous notifications cannot apply an
        // older network response after a newer response has already committed.
        const current = await this.request(
          'GET',
          `/v1/orders/${encodeURIComponent(dataId)}`,
        );
        if (current.id !== dataId) {
          throw new BadGatewayException('Provider order identifier mismatch');
        }
        return this.saveRemote(client, row, current);
      },
    );
    // DatabaseService has committed before this acknowledgement.
    this.logger.log({
      event: 'mercadopago_webhook_processed',
      local_order_id: saved.id,
      order_id: saved.mercado_pago_order_id,
      status: saved.status,
      status_detail: saved.status_detail,
      accredited_amount: saved.accredited_amount,
    });
    return { received: true };
  }

  private async refresh(client: PoolClient, row: MercadoPagoOrder) {
    const remote = await this.request(
      'GET',
      `/v1/orders/${encodeURIComponent(row.mercado_pago_order_id!)}`,
    );
    return this.saveRemote(client, row, remote);
  }

  private async saveRemote(
    client: PoolClient,
    row: MercadoPagoOrder,
    remote: ProviderOrder,
  ) {
    const snapshot = this.snapshot(row, remote);
    if (
      row.provider_updated_at &&
      snapshot.provider_updated_at < row.provider_updated_at
    )
      return row;
    if (
      row.status !== 'pending_creation' &&
      row.status !== 'created' &&
      snapshot.status === 'created'
    )
      return row;
    const saved = await this.repository.updateSnapshot(client, row, snapshot);
    try {
      await this.repository.withCheckoutSavepoint(client, () =>
        this.payments.reconcileMercadoPago(client, saved),
      );
    } catch (error) {
      if (!(
        error instanceof ConflictException ||
        error instanceof BadRequestException
      ))
        throw error;
      await this.payments.abortRfidCheckout(client, saved);
    }
    return saved;
  }

  private snapshot(
    row: MercadoPagoOrder,
    remote: ProviderOrder,
  ): OrderSnapshot {
    const payments = remote.transactions?.payments;
    if (
      !/^ORD[A-Za-z0-9]+$/.test(remote.id) ||
      remote.type !== 'qr' ||
      (row.mercado_pago_order_id !== null &&
        remote.id !== row.mercado_pago_order_id) ||
      String(remote.user_id) !== this.setting('USER_ID') ||
      remote.external_reference !== row.external_reference ||
      row.currency !== 'ARS' ||
      remote.currency !== row.currency ||
      this.providerMoney(remote.total_amount) !== row.requested_amount ||
      remote.config?.qr?.external_pos_id !== this.setting('EXTERNAL_POS_ID') ||
      remote.config.qr.mode !== 'dynamic' ||
      !Array.isArray(payments) ||
      payments.length !== 1 ||
      !payments[0]?.id ||
      (row.mercado_pago_payment_id !== null &&
        payments[0].id !== row.mercado_pago_payment_id) ||
      this.providerMoney(payments[0].amount) !== row.requested_amount ||
      typeof remote.status !== 'string' ||
      typeof remote.status_detail !== 'string'
    ) {
      throw new BadGatewayException(
        'Provider order does not match the local operation',
      );
    }
    const payment = payments[0];
    const credited =
      remote.status === 'processed' && remote.status_detail === 'accredited';
    if (
      credited &&
      (payment.status !== 'processed' ||
        payment.status_detail !== 'accredited' ||
        this.providerMoney(payment.paid_amount) !== row.requested_amount ||
        (remote.total_paid_amount !== undefined &&
          this.providerMoney(remote.total_paid_amount) !==
            row.requested_amount))
    ) {
      throw new BadGatewayException(
        'Accredited payment does not match the requested amount or transaction status',
      );
    }
    const updated = this.providerDate(remote.last_updated_date);
    const created = this.providerDate(remote.created_date);
    let expires = row.expires_at;
    if (!expires) {
      try {
        expires = new Date(
          created.getTime() + this.durationMilliseconds(remote.expiration_time),
        );
      } catch {
        throw new BadGatewayException('Invalid provider expiration_time');
      }
    }
    return {
      mercado_pago_order_id: remote.id,
      mercado_pago_payment_id: payment.id,
      accredited_amount: credited
        ? row.requested_amount
        : row.accredited_amount,
      status: remote.status,
      status_detail: remote.status_detail,
      payment_method:
        payment.payment_method?.id ?? payment.payment_method?.type ?? null,
      qr_data: remote.type_response?.qr_data ?? null,
      expires_at: expires,
      // Orders may omit date_approved. For a validated accredited order, use
      // its provider update time as a fallback, preserving the first saved date.
      accredited_at: credited
        ? row.accredited_at ??
          (payment.date_approved
            ? this.providerDate(payment.date_approved)
            : updated)
        : null,
      provider_updated_at: updated,
    };
  }

  private checkoutStatus(
    order: Pick<MercadoPagoOrder, 'status' | 'status_detail'>,
    checkout: Pick<RfidCheckout, 'sale_status' | 'payment_status'> | null,
  ) {
    return !checkout
      ? null
      : checkout.payment_status === 'FAILED' ||
          (checkout.payment_status === 'COMPLETED' &&
            checkout.sale_status !== 'COMPLETED')
        ? 'error'
        : checkout.payment_status === 'COMPLETED' &&
            checkout.sale_status === 'COMPLETED' &&
            order.status === 'processed' &&
            order.status_detail === 'accredited'
          ? 'completed'
          : checkout.payment_status === 'REFUNDED'
            ? 'refunded'
            : checkout.payment_status === 'CANCELLED'
              ? 'cancelled'
              : 'pending';
  }

  private async response(order: MercadoPagoOrder) {
    const checkout = await this.payments.getRfidCheckout(
      Number(order.business_id),
      order.id,
    );
    const checkoutStatus = this.checkoutStatus(order, checkout);
    return {
      id: order.id,
      order_id: order.mercado_pago_order_id,
      payment_id: order.mercado_pago_payment_id,
      external_reference: order.external_reference,
      amount: order.requested_amount,
      accredited_amount: order.accredited_amount,
      currency: order.currency,
      status: order.status,
      status_detail: order.status_detail,
      accredited:
        order.status === 'processed' &&
        order.status_detail === 'accredited' &&
        order.accredited_amount === order.requested_amount,
      payment_method: order.payment_method,
      expires_at: order.expires_at,
      accredited_at: order.accredited_at,
      cart_detected_at: checkout?.cart_detected_at ?? null,
      duration_seconds: checkout?.duration_seconds ?? null,
      qr_data: order.qr_data,
      qr_image:
        order.qr_data && !checkout
          ? await this.generateQr(order.qr_data)
          : null,
      checkout: checkout
        ? {
            ...checkout,
            status: checkoutStatus,
            success: checkoutStatus === 'completed',
            error:
              checkoutStatus === 'error'
                ? 'No se pudo completar la compra. Contactá al operador.'
                : null,
          }
        : null,
      created_at: order.created_at,
      updated_at: order.updated_at,
    };
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    idempotencyKey?: string,
    body?: unknown,
  ): Promise<ProviderOrder> {
    const token = this.setting('ACCESS_TOKEN');
    const timeout = Number(this.config.get('MERCADO_PAGO_TIMEOUT_MS') ?? 8000);
    if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 10000) {
      throw new ServiceUnavailableException(
        'Invalid Mercado Pago timeout configuration',
      );
    }
    const signal = AbortSignal.timeout(timeout);
    try {
      const response = await fetch(`https://api.mercadopago.com${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        // Never expose the token, remote body, or buyer data in an exception.
        if (response.status === 409)
          throw new ConflictException(
            'Mercado Pago reported an operation conflict; retry with the same key',
          );
        if (response.status === 429 || response.status >= 500)
          throw new ServiceUnavailableException(
            'Mercado Pago is temporarily unavailable; retry the same operation',
          );
        throw new BadGatewayException(
          `Mercado Pago rejected the request (HTTP ${response.status})`,
        );
      }
      const data: unknown = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data))
        throw new BadGatewayException('Invalid Mercado Pago response');
      return data as ProviderOrder;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (signal.aborted)
        throw new GatewayTimeoutException(
          'Mercado Pago timed out; retry with the same idempotency key',
        );
      throw new BadGatewayException('Could not communicate with Mercado Pago');
    }
  }

  private businessForUser(user: User) {
    const businessId = this.authorization.resolveBusinessId(user);
    if (businessId !== this.configuredBusiness())
      throw new ForbiddenException(
        'Mercado Pago is not configured for this business',
      );
    return businessId;
  }

  private configuredBusiness() {
    const value = Number(this.setting('BUSINESS_ID'));
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new ServiceUnavailableException(
        'Invalid Mercado Pago business configuration',
      );
    return value;
  }

  private requireOrder(order: MercadoPagoOrder | null) {
    if (!order) throw new NotFoundException('Mercado Pago order not found');
    return order;
  }

  private setting(name: string): string {
    const value = this.config.get<string>(`MERCADO_PAGO_${name}`)?.trim();
    if (!value)
      throw new ServiceUnavailableException(
        `MERCADO_PAGO_${name} is not configured`,
      );
    return value;
  }

  private uuid(value: unknown, field: string): string {
    if (
      typeof value !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value,
      )
    ) {
      throw new BadRequestException(`${field} must be a UUID`);
    }
    return value.toLowerCase();
  }

  private money(value: unknown): string {
    if (typeof value !== 'string' || !/^\d{1,12}(\.\d{1,2})?$/.test(value)) {
      throw new BadRequestException(
        'amount must be a decimal string with at most 12 integer digits and 2 decimals',
      );
    }
    const [whole, fraction = ''] = value.split('.');
    return `${BigInt(whole)}.${fraction.padEnd(2, '0')}`;
  }

  private providerMoney(value: unknown): string {
    try {
      return this.money(value);
    } catch {
      throw new BadGatewayException('Invalid provider amount');
    }
  }

  private providerDate(value: string): Date {
    const date = new Date(value);
    if (!value || !Number.isFinite(date.getTime()))
      throw new BadGatewayException('Invalid provider timestamp');
    return date;
  }

  private expirationTime() {
    const value =
      this.config.get<string>('MERCADO_PAGO_EXPIRATION_TIME') ?? 'PT5M';
    this.durationMilliseconds(value);
    return value;
  }

  private durationMilliseconds(value: string) {
    const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value);
    const seconds = match
      ? Number(match[1] ?? 0) * 3600 +
        Number(match[2] ?? 0) * 60 +
        Number(match[3] ?? 0)
      : 0;
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400) {
      throw new ServiceUnavailableException(
        'MERCADO_PAGO_EXPIRATION_TIME must be an ISO 8601 duration between 1s and 24h',
      );
    }
    return seconds * 1000;
  }
}
