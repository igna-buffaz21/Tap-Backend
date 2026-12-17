import { SalesService } from '../../sales/sales.service';
import { PaymentsService } from '../../payments/payments.service';
import { Logger } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { User } from '../../users/entities/user.entity';
import { MercadoPagoRepository } from '../mercadopago.repository';
import { MercadoPagoService } from '../mercadopago.service';
import type {
  MercadoPagoOrder,
  ProviderOrder,
  OrderPaymentStatus,
} from '../types/mercadopago.types';

describe('MercadoPagoService', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const key = '22222222-2222-4222-8222-222222222222';
  const user = {
    authorization: { userId: 7, businessId: 1, branchIds: [], roles: [] },
  } as unknown as User;
  let local: MercadoPagoOrder;
  let remote: ProviderOrder;
  let service: MercadoPagoService;
  let fetchMock: jest.SpyInstance;
  let streamStatus: OrderPaymentStatus;
  const repository = {
    findByKey: jest.fn(),
    withCheckoutSavepoint: jest.fn(),
    reserve: jest.fn(),
    withCheckoutReservation: jest.fn(),
    withLockedOrder: jest.fn(),
    updateSnapshot: jest.fn(),
    ensureCancelKey: jest.fn(),
    findByReference: jest.fn(),
    findPaymentStatus: jest.fn(),
  };
  const sales = {
    validateRfidCheckoutBranch: jest.fn(),
    quoteRfidCheckout: jest.fn(),
  };
  const payments = {
    reconcileMercadoPago: jest.fn(),
    getRfidCheckout: jest.fn(),
    prepareRfidCheckout: jest.fn(),
    abortRfidCheckout: jest.fn(),
  };
  const config = new ConfigService({
    MERCADO_PAGO_ACCESS_TOKEN: 'test-token',
    MERCADO_PAGO_WEBHOOK_SECRET: 'test-secret',
    MERCADO_PAGO_USER_ID: '2631965428',
    MERCADO_PAGO_EXTERNAL_POS_ID: 'TAPPOS001',
    MERCADO_PAGO_BUSINESS_ID: '1',
    MERCADO_PAGO_EXPIRATION_TIME: 'PT5M',
  });
  const reply = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status });
  const signed = (dataId = 'ORD123456') => {
    const requestId = 'request-123';
    const ts = '1742505638683';
    const hash = createHmac('sha256', 'test-secret')
      .update(`id:${dataId};request-id:${requestId};ts:${ts};`)
      .digest('hex');
    return { requestId, signature: `ts=${ts},v1=${hash}` };
  };
  const webhook = () => {
    const { requestId, signature } = signed();
    return service.handleWebhook(
      { type: 'order', data: { id: remote.id }, status: 'untrusted' },
      remote.id,
      signature,
      requestId,
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    payments.getRfidCheckout.mockResolvedValue(null);
    payments.reconcileMercadoPago.mockResolvedValue(undefined);
    repository.findByKey.mockResolvedValue(null);
    repository.withCheckoutSavepoint.mockImplementation(async (_client, work) =>
      work(),
    );
    local = {
      id,
      business_id: '1',
      mercado_pago_order_id: null,
      mercado_pago_payment_id: null,
      external_reference: `TAP-${id}`,
      idempotency_key: key,
      cancel_idempotency_key: null,
      requested_amount: '1000.00',
      accredited_amount: '0.00',
      currency: 'ARS',
      status: 'pending_creation',
      status_detail: null,
      payment_method: null,
      qr_data: null,
      expires_at: null,
      accredited_at: null,
      provider_updated_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };
    remote = {
      id: 'ORD123456',
      user_id: '2631965428',
      type: 'qr',
      external_reference: local.external_reference,
      total_amount: '1000.00',
      currency: 'ARS',
      status: 'created',
      status_detail: 'created',
      created_date: '2026-11-26T13:00:00.000Z',
      last_updated_date: '2026-11-26T13:00:00.000Z',
      expiration_time: 'PT5M',
      config: { qr: { external_pos_id: 'TAPPOS001', mode: 'dynamic' } },
      transactions: {
        payments: [
          {
            id: 'PAY123456',
            amount: '1000.00',
            status: 'created',
            status_detail: 'ready_to_process',
          },
        ],
      },
      type_response: { qr_data: '000201010212-test-qr-content' },
    };
    streamStatus = {
      ...local,
      cart_detected_at: null,
      duration_seconds: null,
      status: 'created',
      status_detail: 'created',
      sale_id: '10',
      internal_payment_id: '11',
      sale_status: 'OPEN',
      payment_status: 'PENDING',
    };
    repository.findPaymentStatus.mockImplementation(async () => ({
      ...streamStatus,
    }));
    repository.reserve.mockImplementation(async () => ({ ...local }));
    repository.withCheckoutReservation.mockImplementation(
      async (_input, work) => work({ ...local }, true, {}),
    );
    repository.withLockedOrder.mockImplementation(
      async (_business, _id, work) => work({ ...local }, {}),
    );
    repository.updateSnapshot.mockImplementation(
      async (_client, _row, snapshot) => {
        local = {
          ...local,
          ...snapshot,
        };
        return { ...local };
      },
    );
    repository.ensureCancelKey.mockImplementation(async () => {
      local.cancel_idempotency_key ??= '44444444-4444-4444-8444-444444444444';
    });
    repository.findByReference.mockImplementation(async () => ({ ...local }));
    service = new MercadoPagoService(
      repository as unknown as MercadoPagoRepository,
      config,
      new AuthorizationScopeService(),
      sales as unknown as SalesService,
      payments as unknown as PaymentsService,
    );
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => reply(remote));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('reserves first, creates a dynamic order, persists exact money and renders a PNG', async () => {
    const result = await service.createOrder(
      { amount: '1000', description: 'Compra TAP' },
      user,
      key,
    );
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.mercadopago.com/v1/orders');
    expect(options.headers['X-Idempotency-Key']).toBe(local.idempotency_key);
    expect(JSON.parse(options.body)).toMatchObject({
      total_amount: '1000.00',
      external_reference: local.external_reference,
      config: { qr: { external_pos_id: 'TAPPOS001', mode: 'dynamic' } },
      transactions: { payments: [{ amount: '1000.00' }] },
    });
    expect(repository.reserve.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0],
    );
    expect(result).toMatchObject({
      id,
      order_id: remote.id,
      amount: '1000.00',
      status: 'created',
      accredited: false,
    });
    expect(result.expires_at?.toISOString()).toBe('2026-11-26T13:05:00.000Z');
    const png = Buffer.from(result.qr_image!.split(',')[1], 'base64');
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    expect(png.readUInt32BE(16)).toBe(512);
    expect(repository.updateSnapshot.mock.calls[0][2]).not.toHaveProperty(
      'qr_image',
    );
  });

  it('reuses the persisted keys, reference and body after a network failure', async () => {
    fetchMock.mockRejectedValueOnce(new Error('connection reset'));
    await expect(
      service.createOrder(
        { amount: '1000.00', description: 'Compra TAP' },
        user,
        key,
      ),
    ).rejects.toThrow('Could not communicate');
    await service.createOrder(
      { amount: '1000.00', description: 'Compra TAP' },
      user,
      key,
    );
    const first = fetchMock.mock.calls[0][1];
    const retry = fetchMock.mock.calls[1][1];
    expect(retry.headers['X-Idempotency-Key']).toBe(
      first.headers['X-Idempotency-Key'],
    );
    expect(retry.body).toBe(first.body);
    expect(local.idempotency_key).toBe(key);
  });

  it('rejects changed input for the same operation key before contacting the provider', async () => {
    await expect(
      service.createOrder(
        { amount: '2000.00', description: 'Compra TAP' },
        user,
        key,
      ),
    ).rejects.toThrow('different request');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not expose an operation when its global idempotency key belongs to another business', async () => {
    repository.reserve.mockResolvedValueOnce(null);
    await expect(
      service.createOrder(
        { amount: '1000.00', description: 'Compra TAP' },
        user,
        key,
      ),
    ).rejects.toThrow('unavailable for this business');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('propagates a provider conflict if a retry changes the description', async () => {
    fetchMock.mockResolvedValueOnce(reply({}, 409));
    await expect(
      service.createOrder(
        { amount: '1000.00', description: 'Different description' },
        user,
        key,
      ),
    ).rejects.toThrow('operation conflict');
    expect(fetchMock.mock.calls[0][1].headers['X-Idempotency-Key']).toBe(key);
    expect(local.mercado_pago_order_id).toBeNull();
  });

  it('does not create another remote order when the original ID is already persisted', async () => {
    local.mercado_pago_order_id = remote.id;
    await service.createOrder(
      { amount: '1000.00', description: 'Compra TAP' },
      user,
      key,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].method).toBe('GET');
  });

  it('does not retry an ambiguous creation after the provider idempotency window', async () => {
    local.created_at = new Date(Date.now() - 24 * 3600000);
    await expect(
      service.createOrder(
        { amount: '1000.00', description: 'Compra TAP' },
        user,
        key,
      ),
    ).rejects.toThrow('reconciliation');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('recovers missing QR data after a webhook saved the remote ID first', async () => {
    local.mercado_pago_order_id = remote.id;
    local.status = 'created';
    const result = await service.createOrder(
      { amount: '1000.00', description: 'Compra TAP' },
      user,
      key,
    );
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(fetchMock.mock.calls[0][1].headers['X-Idempotency-Key']).toBe(
      local.idempotency_key,
    );
    expect(result.qr_image).toMatch(/^data:image\/png;base64,/);
  });

  it.each(['1000.001', '1e3', '-1.00', '0.00', 1000])(
    'rejects invalid creation amount %s',
    async (amount) => {
      await expect(
        service.createOrder(
          { amount: amount as string, description: 'Compra TAP' },
          user,
          key,
        ),
      ).rejects.toThrow();
      expect(repository.reserve).not.toHaveBeenCalled();
    },
  );

  it('prevents another business from using the shared seller credentials', async () => {
    const other = {
      authorization: { ...user.authorization!, businessId: 2 },
    } as User;
    await expect(service.getOrder(id, other)).rejects.toThrow(
      'not configured for this business',
    );
    expect(repository.withLockedOrder).not.toHaveBeenCalled();
  });

  it('returns 404 when the local order is outside the tenant', async () => {
    repository.withLockedOrder.mockImplementationOnce(
      async (_business, _id, work) => work(null, {}),
    );
    await expect(service.getOrder(id, user)).rejects.toThrow('not found');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('validates signatures preserving the case of Order IDs', () => {
    const { signature, requestId } = signed();
    expect(() =>
      service.validateWebhookSignature(signature, requestId, remote.id),
    ).not.toThrow();
    expect(() =>
      service.validateWebhookSignature(
        signature,
        requestId,
        remote.id.toLowerCase(),
      ),
    ).toThrow('Invalid webhook signature');
  });

  it('accepts a lowercase manifest while querying the original Order ID', async () => {
    const { signature, requestId } = signed(remote.id.toLowerCase());
    await expect(
      service.handleWebhook(
        { type: 'order', data: { id: remote.id } },
        remote.id,
        signature,
        requestId,
      ),
    ).resolves.toEqual({ received: true });
    expect(Logger.prototype.log).toHaveBeenCalledWith({
      event: 'mercadopago_webhook_signature_compatibility',
      id_normalization: 'lowercase',
    });
    for (const [url] of fetchMock.mock.calls) {
      expect(url).toBe(`https://api.mercadopago.com/v1/orders/${remote.id}`);
    }
  });

  it.each(['original', 'lowercase'])(
    'rejects an incorrect secret for the %s manifest',
    (format) => {
      const dataId =
        format === 'original' ? remote.id : remote.id.toLowerCase();
      const hash = createHmac('sha256', 'incorrect-secret')
        .update(`id:${dataId};request-id:request-123;ts:123;`)
        .digest('hex');
      expect(() =>
        service.validateWebhookSignature(
          `ts=123,v1=${hash}`,
          'request-123',
          remote.id,
        ),
      ).toThrow('Invalid webhook signature');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    undefined,
    'ts=123,v1=invalid',
    'ts=123,v1=' + '0'.repeat(64),
    'ts=1,ts=2,v1=' + 'a'.repeat(64),
  ])(
    'rejects missing or malformed signatures before any API or database operation',
    async (signature) => {
      await expect(
        service.handleWebhook(
          { type: 'order', data: { id: remote.id } },
          remote.id,
          signature,
          'request-123',
        ),
      ).rejects.toThrow('Invalid webhook signature');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(repository.findByReference).not.toHaveBeenCalled();
    },
  );

  function markAccredited() {
    remote.status = 'processed';
    remote.status_detail = 'accredited';
    remote.total_paid_amount = '1000.00';
    remote.last_updated_date = '2026-11-26T13:01:00.000Z';
    Object.assign(remote.transactions.payments[0], {
      status: 'processed',
      status_detail: 'accredited',
      paid_amount: '1000.00',
      date_approved: '2026-11-26T13:01:00.000Z',
      reference: { id: '123456789' },
      payment_method: { id: 'account_money' },
    });
  }

  it('accredits from the verified API response and safely processes duplicate notifications', async () => {
    markAccredited();
    await expect(webhook()).resolves.toEqual({ received: true });
    await expect(webhook()).resolves.toEqual({ received: true });
    expect(local).toMatchObject({
      status: 'processed',
      accredited_amount: '1000.00',
    });
    expect(local.accredited_at?.toISOString()).toBe('2026-11-26T13:01:00.000Z');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('uses the provider update time when date_approved is absent and preserves it on retries', async () => {
    markAccredited();
    delete remote.transactions.payments[0].date_approved;
    local.mercado_pago_order_id = remote.id;
    await service.getOrder(id, user);
    expect(local.accredited_at?.toISOString()).toBe('2026-11-26T13:01:00.000Z');
    remote.last_updated_date = '2026-11-26T13:02:00.000Z';
    await webhook();
    expect(local.accredited_at?.toISOString()).toBe('2026-11-26T13:01:00.000Z');
  });

  it('fills a previously accredited order with a null timestamp when it is synchronized again', async () => {
    markAccredited();
    delete remote.transactions.payments[0].date_approved;
    Object.assign(local, {
      mercado_pago_order_id: remote.id,
      mercado_pago_payment_id: remote.transactions.payments[0].id,
      status: 'processed',
      status_detail: 'accredited',
      accredited_at: null,
      provider_updated_at: new Date(remote.last_updated_date),
    });
    await service.getOrder(id, user);
    expect(local.accredited_at?.toISOString()).toBe('2026-11-26T13:01:00.000Z');
  });

  it('logs receipt and the committed API status without exposing credentials or the signature', async () => {
    markAccredited();
    await webhook();
    expect(Logger.prototype.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'mercadopago_webhook_received' }),
    );
    expect(Logger.prototype.log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: 'mercadopago_webhook_processed',
        order_id: remote.id,
        status: 'processed',
        status_detail: 'accredited',
      }),
    );
    const output = JSON.stringify(jest.mocked(Logger.prototype.log).mock.calls);
    expect(output).not.toContain('test-secret');
    expect(output).not.toContain('test-token');
    expect(output).not.toContain(signed().signature);
  });

  it('logs incoming notifications even when their signature is rejected', async () => {
    await expect(
      service.handleWebhook({ type: 'order' }, remote.id, undefined, undefined),
    ).rejects.toThrow('Invalid webhook signature');
    expect(Logger.prototype.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'mercadopago_webhook_received' }),
    );
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'missing_or_invalid_fields',
        has_signature: false,
      }),
    );
    expect(Logger.prototype.log).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'mercadopago_webhook_processed' }),
    );
  });

  it.each([
    'seller',
    'currency',
    'reference',
    'amount',
    'paid',
    'transaction',
    'pos',
  ])('does not accredit a mismatched %s', async (field) => {
    markAccredited();
    if (field === 'seller') remote.user_id = '999';
    if (field === 'currency') remote.currency = 'USD';
    if (field === 'reference') remote.external_reference = 'another-operation';
    if (field === 'amount') remote.total_amount = '999.00';
    if (field === 'paid')
      remote.transactions.payments[0].paid_amount = '999.00';
    if (field === 'transaction')
      remote.transactions.payments[0].status = 'created';
    if (field === 'pos') remote.config!.qr!.external_pos_id = 'OTHERPOS';
    await expect(webhook()).rejects.toThrow();
    expect(repository.updateSnapshot).not.toHaveBeenCalled();
    expect(local.accredited_amount).toBe('0.00');
  });

  it('does not regress an accredited order when the API returns an older snapshot', async () => {
    markAccredited();
    await webhook();
    remote.status = 'created';
    remote.status_detail = 'created';
    remote.last_updated_date = '2026-11-26T13:00:00.000Z';
    await webhook();
    expect(local.status).toBe('processed');
    expect(repository.updateSnapshot).toHaveBeenCalledTimes(1);
  });

  it('keeps the original expiration after the configured duration changes', async () => {
    local.mercado_pago_order_id = remote.id;
    await service.getOrder(id, user);
    const initialExpiration = local.expires_at;
    const getConfig = config.get.bind(config);
    jest
      .spyOn(config, 'get')
      .mockImplementation((name: string) =>
        name === 'MERCADO_PAGO_EXPIRATION_TIME' ? 'PT10M' : getConfig(name),
      );
    remote.expiration_time = 'PT10M';
    await service.getOrder(id, user);
    expect(local.expires_at).toEqual(initialExpiration);
    expect(local.expires_at?.toISOString()).toBe('2026-11-26T13:05:00.000Z');
  });

  it('rejects a missing provider duration rather than calculating expiration from mutable configuration', async () => {
    local.mercado_pago_order_id = remote.id;
    remote.expiration_time = '';
    await expect(service.getOrder(id, user)).rejects.toThrow(
      'Invalid provider expiration_time',
    );
    expect(repository.updateSnapshot).not.toHaveBeenCalled();
  });

  it('validates the paid transaction even when the API omits the aggregate total_paid_amount', async () => {
    markAccredited();
    delete remote.total_paid_amount;
    await webhook();
    expect(local.accredited_amount).toBe('1000.00');
  });

  it('rejects an aggregate paid amount that differs from the requested amount', async () => {
    markAccredited();
    remote.total_paid_amount = '999.00';
    await expect(webhook()).rejects.toThrow(
      'Accredited payment does not match',
    );
    expect(repository.updateSnapshot).not.toHaveBeenCalled();
  });

  it('does not acknowledge a webhook when commit fails after processing', async () => {
    repository.withLockedOrder.mockImplementationOnce(
      async (_business, _id, work) => {
        await work({ ...local }, {});
        throw new Error('commit failed');
      },
    );
    await expect(webhook()).rejects.toThrow('commit failed');
  });

  it('does not acknowledge a webhook if persistence fails', async () => {
    repository.updateSnapshot.mockRejectedValueOnce(
      new Error('database unavailable'),
    );
    await expect(webhook()).rejects.toThrow('database unavailable');
  });

  it('does not acknowledge an unknown local order', async () => {
    repository.findByReference.mockResolvedValueOnce(null);
    await expect(webhook()).rejects.toThrow('not found');
    expect(repository.updateSnapshot).not.toHaveBeenCalled();
  });

  it('cancels pending orders with a stable separate key and refreshes their state', async () => {
    local.mercado_pago_order_id = remote.id;
    const cancelled = {
      ...remote,
      status: 'canceled',
      status_detail: 'canceled',
      version: 2,
    };
    fetchMock
      .mockResolvedValueOnce(reply(remote))
      .mockResolvedValueOnce(reply(cancelled))
      .mockResolvedValueOnce(reply(cancelled));
    const result = await service.cancelOrder(id, user);
    expect(result.status).toBe('canceled');
    expect(fetchMock.mock.calls[1][0]).toBe(
      `https://api.mercadopago.com/v1/orders/${remote.id}/cancel`,
    );
    expect(fetchMock.mock.calls[1][1].headers['X-Idempotency-Key']).toBe(
      local.cancel_idempotency_key,
    );
    expect(local.cancel_idempotency_key).not.toBe(local.idempotency_key);
  });

  it('does not cancel an accredited order', async () => {
    local.mercado_pago_order_id = remote.id;
    markAccredited();
    await expect(service.cancelOrder(id, user)).rejects.toThrow('Only pending');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reuses the cancellation key after a failed remote cancellation', async () => {
    local.mercado_pago_order_id = remote.id;
    const cancelled = {
      ...remote,
      status: 'canceled',
      status_detail: 'canceled',
    };
    fetchMock
      .mockResolvedValueOnce(reply(remote))
      .mockRejectedValueOnce(new Error('connection reset'));
    await expect(service.cancelOrder(id, user)).rejects.toThrow(
      'Could not communicate',
    );
    const savedKey = local.cancel_idempotency_key;
    expect(savedKey).not.toBeNull();
    fetchMock
      .mockResolvedValueOnce(reply(remote))
      .mockResolvedValueOnce(reply(cancelled))
      .mockResolvedValueOnce(reply(cancelled));
    await service.cancelOrder(id, user);
    expect(fetchMock.mock.calls[1][1].headers['X-Idempotency-Key']).toBe(
      savedKey,
    );
    expect(fetchMock.mock.calls[3][1].headers['X-Idempotency-Key']).toBe(
      savedKey,
    );
  });

  it('accepts repeated cancellation without sending another cancel request', async () => {
    local.mercado_pago_order_id = remote.id;
    remote.status = 'canceled';
    remote.status_detail = 'canceled';
    await expect(service.cancelOrder(id, user)).resolves.toMatchObject({
      status: 'canceled',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports timeout without losing the local operation', async () => {
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    fetchMock.mockRejectedValueOnce(new Error('aborted'));
    await expect(
      service.createOrder(
        { amount: '1000.00', description: 'Compra TAP' },
        user,
        key,
      ),
    ).rejects.toThrow('timed out');
    expect(local.status).toBe('pending_creation');
    expect(local.idempotency_key).toBe(key);
  });

  it('does not expose remote error bodies or credentials', async () => {
    fetchMock.mockResolvedValueOnce(
      reply({ secret: 'sensitive provider data' }, 400),
    );
    await expect(
      service.createOrder(
        { amount: '1000.00', description: 'Compra TAP' },
        user,
        key,
      ),
    ).rejects.toThrow('Mercado Pago rejected the request (HTTP 400)');
  });

  it('prepares a pending RFID sale before creating the order and returns QR content without a PNG', async () => {
    sales.validateRfidCheckoutBranch.mockResolvedValue(2);
    sales.quoteRfidCheckout.mockResolvedValue({
      sale: { branch_id: 2, items: [] },
      amount: '1000.00',
      userId: 7,
    });
    const checkout = {
      branch_id: 2,
      created_by: 7,
      sale_id: 10,
      payment_id: 11,
      amount: '1000.00',
      sale_status: 'OPEN',
      payment_status: 'PENDING',
      items: [
        {
          product_id: 9,
          quantity: 1,
          unit_price: 1000,
          subtotal: 1000,
          rfid_epcs: ['CAFE00000001000000000001'],
          product: { id: 9, name: 'Café', sale_price: 1000 },
        },
      ],
    };
    payments.getRfidCheckout.mockResolvedValue(checkout);
    payments.prepareRfidCheckout.mockResolvedValue(undefined);
    const scan = jest
      .fn()
      .mockResolvedValue({ products: [], total: 1, door: 'open' });
    const result = await service.createRfidCheckout(user, 2, key, scan);
    expect(result.payment_order.qr_data).toBe(remote.type_response!.qr_data);
    expect(result.payment_order.qr_image).toBeNull();
    expect(result.payment_order.checkout).toMatchObject({
      status: 'pending',
      success: false,
      sale_id: 10,
    });
    expect(result.products[0].product.sale_price).toBe(1000);
    expect(
      payments.prepareRfidCheckout.mock.invocationCallOrder[0],
    ).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
  });

  it('recovers a pending RFID checkout with the same key without running hardware again', async () => {
    repository.findByKey.mockResolvedValue(local);
    sales.validateRfidCheckoutBranch.mockResolvedValue(2);
    payments.getRfidCheckout.mockResolvedValue({
      branch_id: 2,
      created_by: 7,
      sale_id: 10,
      payment_id: 11,
      amount: '1000.00',
      sale_status: 'OPEN',
      payment_status: 'PENDING',
      items: [],
    });
    const scan = jest.fn();
    await service.createRfidCheckout(user, 2, key, scan);
    expect(scan).not.toHaveBeenCalled();
    expect(payments.prepareRfidCheckout).not.toHaveBeenCalled();
  });

  it('validates checkout ownership before moving the hardware', async () => {
    sales.validateRfidCheckoutBranch.mockRejectedValue(
      new Error('Branch does not belong to business'),
    );
    const scan = jest.fn();
    await expect(
      service.createRfidCheckout(user, 999, key, scan),
    ).rejects.toThrow('Branch does not belong');
    expect(scan).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not reuse a manual checkout key for an RFID purchase', async () => {
    repository.findByKey.mockResolvedValue(local);
    sales.validateRfidCheckoutBranch.mockResolvedValue(2);
    payments.getRfidCheckout.mockResolvedValue({
      branch_id: 2,
      created_by: 7,
      items: [{ product_id: 12, quantity: 1, rfid_epcs: [] }],
    });
    const scan = jest.fn();
    await expect(
      service.createRfidCheckout(user, 2, key, scan),
    ).rejects.toMatchObject({ status: 409 });
    expect(scan).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not acknowledge accreditation when recording the linked sale fails', async () => {
    markAccredited();
    payments.reconcileMercadoPago.mockRejectedValueOnce(
      new Error('stock unavailable'),
    );
    await expect(webhook()).rejects.toThrow('stock unavailable');
    expect(Logger.prototype.log).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'mercadopago_webhook_processed' }),
    );
  });

  it('only reports checkout success when both sale and payment are completed', async () => {
    markAccredited();
    local.mercado_pago_order_id = remote.id;
    payments.getRfidCheckout.mockResolvedValue({
      sale_status: 'OPEN',
      payment_status: 'PENDING',
      items: [],
    });
    await expect(service.getOrder(id, user)).resolves.toMatchObject({
      checkout: { success: false },
    });
    payments.getRfidCheckout.mockResolvedValue({
      sale_status: 'COMPLETED',
      payment_status: 'COMPLETED',
      items: [],
    });
    await expect(service.getOrder(id, user)).resolves.toMatchObject({
      checkout: { success: true, status: 'completed' },
    });
  });

  describe('payment SSE', () => {
    it('sends the initial state and only emits changes from committed local state', async () => {
      jest.useFakeTimers();
      const events: MessageEvent[] = [];
      const stream = await service.observeOrder(id, user);
      const subscription = stream.subscribe((event) => events.push(event));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'payment',
        data: {
          id,
          status: 'created',
          checkout: { status: 'pending', success: false },
        },
      });
      await jest.advanceTimersByTimeAsync(1000);
      expect(events).toHaveLength(1);
      Object.assign(streamStatus, {
        status: 'processed',
        status_detail: 'accredited',
        accredited_amount: '1000.00',
        sale_status: 'COMPLETED',
        payment_status: 'COMPLETED',
        cart_detected_at: new Date('2026-12-16T15:30:00.000Z'),
        accredited_at: new Date('2026-12-16T15:30:42.500Z'),
        duration_seconds: 42.5,
      });
      await jest.advanceTimersByTimeAsync(1000);
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        type: 'payment',
        data: {
          cart_detected_at: new Date('2026-12-16T15:30:00.000Z'),
          accredited_at: new Date('2026-12-16T15:30:42.500Z'),
          duration_seconds: 42.5,
          checkout: { status: 'completed', success: true },
        },
      });
      await jest.advanceTimersByTimeAsync(1000);
      expect(events).toHaveLength(2);
      expect(fetchMock).not.toHaveBeenCalled();
      subscription.unsubscribe();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('sends heartbeats and restores the current state on reconnection', async () => {
      jest.useFakeTimers();
      const events: MessageEvent[] = [];
      const first = (await service.observeOrder(id, user)).subscribe((event) =>
        events.push(event),
      );
      await jest.advanceTimersByTimeAsync(15000);
      expect(events.filter((event) => event.type === 'payment')).toHaveLength(
        1,
      );
      expect(events.at(-1)).toEqual({ type: 'heartbeat', data: {} });
      first.unsubscribe();
      streamStatus.status = 'expired';
      streamStatus.payment_status = 'CANCELLED';
      streamStatus.sale_status = 'CANCELLED';
      const reconnected: MessageEvent[] = [];
      const second = (await service.observeOrder(id, user)).subscribe((event) =>
        reconnected.push(event),
      );
      expect(reconnected[0]).toMatchObject({
        type: 'payment',
        data: {
          status: 'expired',
          checkout: { success: false, status: 'cancelled' },
        },
      });
      second.unsubscribe();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('rejects unauthorized businesses and missing orders before opening a stream', async () => {
      const other = {
        authorization: { ...user.authorization!, businessId: 2 },
      } as User;
      await expect(service.observeOrder(id, other)).rejects.toThrow(
        'not configured for this business',
      );
      expect(repository.findPaymentStatus).not.toHaveBeenCalled();
      repository.findPaymentStatus.mockResolvedValueOnce(null);
      await expect(service.observeOrder(id, user)).rejects.toThrow(
        'order not found',
      );
      expect(repository.findPaymentStatus).toHaveBeenCalledWith(1, id);
    });

    it('closes with a sanitized error event and releases all timers on database failure', async () => {
      jest.useFakeTimers();
      repository.findPaymentStatus
        .mockResolvedValueOnce(streamStatus)
        .mockRejectedValueOnce(new Error('sensitive database error'));
      const events: MessageEvent[] = [];
      const subscription = (await service.observeOrder(id, user)).subscribe(
        (event) => events.push(event),
      );
      await jest.advanceTimersByTimeAsync(1000);
      expect(events.at(-1)).toMatchObject({ type: 'paymentError' });
      expect(JSON.stringify(events)).not.toContain('sensitive database error');
      expect(subscription.closed).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('does not overlap reads or emit a pending read after disconnection', async () => {
      jest.useFakeTimers();
      let resolve!: (row: OrderPaymentStatus) => void;
      const pending = new Promise<OrderPaymentStatus>((done) => {
        resolve = done;
      });
      repository.findPaymentStatus
        .mockResolvedValueOnce(streamStatus)
        .mockReturnValueOnce(pending);
      const events: MessageEvent[] = [];
      const subscription = (await service.observeOrder(id, user)).subscribe(
        (event) => events.push(event),
      );
      await jest.advanceTimersByTimeAsync(3500);
      expect(repository.findPaymentStatus).toHaveBeenCalledTimes(2);
      subscription.unsubscribe();
      resolve({ ...streamStatus, status: 'processed' });
      await jest.advanceTimersByTimeAsync(0);
      expect(events).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});
