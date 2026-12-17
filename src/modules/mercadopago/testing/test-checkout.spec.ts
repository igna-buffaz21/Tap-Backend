import { ConfigService } from '@nestjs/config';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { PaymentsService } from '../../payments/payments.service';
import type { RfidCheckout } from '../../payments/types/rfid-checkout.types';
import { SalesService } from '../../sales/sales.service';
import type { User } from '../../users/entities/user.entity';
import { MercadoPagoRepository } from '../mercadopago.repository';
import { MercadoPagoService } from '../mercadopago.service';

describe('Mercado Pago test checkout', () => {
  const key = '22222222-2222-4222-8222-222222222222';
  const orderId = '11111111-1111-4111-8111-111111111111';
  const user = {
    authorization: { userId: 7, businessId: 1, branchIds: [2], roles: [] },
  } as unknown as User;
  const dto = { branch_id: 2, items: [{ product_id: 12, quantity: 2 }] };
  const draft = { ...dto, customer_id: null, discount_amount: 0, notes: null };
  const quote = {
    sale: {
      ...draft,
      items: [{ ...dto.items[0], unit_price: 120.25, subtotal: 240.5 }],
    },
    userId: 7,
    amount: '240.50',
  };
  const local = { id: orderId, requested_amount: '240.50' };
  const repository = {
    findByKey: jest.fn(),
    withCheckoutReservation: jest.fn(),
  };
  const sales = {
    validateTestCheckout: jest.fn(),
    quoteTestCheckout: jest.fn(),
  };
  const payments = {
    getRfidCheckout: jest.fn(),
    prepareRfidCheckout: jest.fn(),
  };
  const service = new MercadoPagoService(
    repository as unknown as MercadoPagoRepository,
    new ConfigService({ MERCADO_PAGO_BUSINESS_ID: '1' }),
    new AuthorizationScopeService(),
    sales as unknown as SalesService,
    payments as unknown as PaymentsService,
  );
  let checkout: RfidCheckout;
  let createOrder: jest.SpyInstance;
  let getOrder: jest.SpyInstance;
  const paymentOrder = {
    id: orderId,
    qr_data: 'mercadopago-qr',
    amount: '240.50',
  };

  beforeEach(() => {
    jest.resetAllMocks();
    checkout = {
      cart_detected_at: null,
      accredited_at: null,
      duration_seconds: null,
      sale_id: 10,
      payment_id: 20,
      branch_id: 2,
      created_by: 7,
      sale_status: 'OPEN',
      payment_status: 'PENDING',
      amount: '240.50',
      items: [{ ...quote.sale.items[0], rfid_epcs: [], product: {} as never }],
    };
    sales.validateTestCheckout.mockResolvedValue(draft);
    sales.quoteTestCheckout.mockResolvedValue(quote);
    repository.findByKey.mockResolvedValue(null);
    repository.withCheckoutReservation.mockImplementation(
      async (_input, work) => work(local, true, 'transaction'),
    );
    payments.getRfidCheckout.mockResolvedValue(checkout);
    payments.prepareRfidCheckout.mockResolvedValue(undefined);
    createOrder = jest
      .spyOn(service, 'createOrder')
      .mockResolvedValue(paymentOrder as never);
    getOrder = jest
      .spyOn(service, 'getOrder')
      .mockResolvedValue(paymentOrder as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it('persists the server-priced sale and pending payment before creating the QR', async () => {
    await expect(service.createTestCheckout(user, dto, key)).resolves.toEqual({
      sale_id: 10,
      items: quote.sale.items,
      total_amount: '240.50',
      payment_order: paymentOrder,
    });
    expect(repository.findByKey).toHaveBeenCalledWith(1, key);
    expect(repository.withCheckoutReservation).toHaveBeenCalledWith(
      { businessId: 1, idempotencyKey: key, amount: '240.50' },
      expect.any(Function),
    );
    expect(payments.prepareRfidCheckout).toHaveBeenCalledWith(
      'transaction',
      local,
      quote.sale,
      7,
      true,
    );
    expect(createOrder).toHaveBeenCalledWith(
      { amount: '240.50', description: 'Compra de prueba sin RFID' },
      user,
      key,
    );
    expect(
      payments.prepareRfidCheckout.mock.invocationCallOrder[0],
    ).toBeLessThan(createOrder.mock.invocationCallOrder[0]);
  });

  it('replays a pending cart at its saved price without creating another sale', async () => {
    repository.findByKey.mockResolvedValue(local);
    sales.quoteTestCheckout.mockRejectedValue(new Error('Price changed'));
    const result = await service.createTestCheckout(user, dto, key);
    expect(result.sale_id).toBe(10);
    expect(result.total_amount).toBe('240.50');
    expect(sales.quoteTestCheckout).not.toHaveBeenCalled();
    expect(repository.withCheckoutReservation).not.toHaveBeenCalled();
    expect(payments.prepareRfidCheckout).not.toHaveBeenCalled();
  });

  it('returns an already paid checkout without creating another payment order', async () => {
    repository.findByKey.mockResolvedValue(local);
    checkout.payment_status = 'COMPLETED';
    checkout.sale_status = 'COMPLETED';
    await service.createTestCheckout(user, dto, key);
    expect(createOrder).not.toHaveBeenCalled();
    expect(getOrder).toHaveBeenCalledWith(orderId, user);
  });

  it.each(['branch', 'user', 'quantity', 'product', 'rfid'])(
    'rejects a key already used by another %s checkout',
    async (difference) => {
      repository.findByKey.mockResolvedValue(local);
      if (difference === 'branch') checkout.branch_id = 3;
      if (difference === 'user') checkout.created_by = 8;
      if (difference === 'quantity') checkout.items[0].quantity = 3;
      if (difference === 'product') checkout.items[0].product_id = 13;
      if (difference === 'rfid')
        checkout.items[0].rfid_epcs = ['CAFE00000001000000000001'];
      await expect(
        service.createTestCheckout(user, dto, key),
      ).rejects.toMatchObject({
        status: 409,
      });
      expect(createOrder).not.toHaveBeenCalled();
      expect(repository.withCheckoutReservation).not.toHaveBeenCalled();
    },
  );

  it('rejects a standalone payment order key', async () => {
    repository.findByKey.mockResolvedValue(local);
    payments.getRfidCheckout.mockResolvedValue(null);
    await expect(
      service.createTestCheckout(user, dto, key),
    ).rejects.toMatchObject({
      status: 409,
    });
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('rejects a conflicting amount found during a concurrent reservation', async () => {
    repository.withCheckoutReservation.mockImplementation(
      async (_input, work) =>
        work({ ...local, requested_amount: '999.00' }, false, 'transaction'),
    );
    await expect(
      service.createTestCheckout(user, dto, key),
    ).rejects.toMatchObject({
      status: 409,
    });
    expect(payments.prepareRfidCheckout).not.toHaveBeenCalled();
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('does not create a Mercado Pago order when stock or sale preparation fails', async () => {
    payments.prepareRfidCheckout.mockRejectedValue(
      new Error('Insufficient stock'),
    );
    await expect(service.createTestCheckout(user, dto, key)).rejects.toThrow(
      'Insufficient stock',
    );
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('propagates provider failures without canceling or recreating the saved checkout', async () => {
    createOrder.mockRejectedValue(new Error('Provider timeout'));
    await expect(service.createTestCheckout(user, dto, key)).rejects.toThrow(
      'Provider timeout',
    );
    expect(checkout.sale_status).toBe('OPEN');
    expect(checkout.payment_status).toBe('PENDING');
    expect(payments.prepareRfidCheckout).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'invalid-key'])(
    'rejects a missing or invalid idempotency key before doing work',
    async (invalidKey) => {
      await expect(
        service.createTestCheckout(user, dto, invalidKey),
      ).rejects.toMatchObject({
        status: 400,
      });
      expect(sales.validateTestCheckout).not.toHaveBeenCalled();
      expect(repository.withCheckoutReservation).not.toHaveBeenCalled();
    },
  );

  it('rejects a business that cannot use the configured Mercado Pago account', async () => {
    const foreignUser = {
      ...user,
      authorization: { ...user.authorization!, businessId: 2 },
    };
    await expect(
      service.createTestCheckout(foreignUser, dto, key),
    ).rejects.toMatchObject({
      status: 403,
    });
    expect(sales.validateTestCheckout).not.toHaveBeenCalled();
    expect(repository.withCheckoutReservation).not.toHaveBeenCalled();
  });
});
