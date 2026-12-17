import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseService } from '../../../database/database.service';
import { MercadoPagoRepository } from '../mercadopago.repository';
import { MercadoPagoService } from '../mercadopago.service';
import { SalesRepository } from '../../sales/sales.repository';
import { SalesService } from '../../sales/sales.service';
import { LuggoClubService } from '../../luggo-club/luggo-club.service';
import { SaleItemsRepository } from '../../sale-items/sale-items.repository';
import { StockMovementsRepository } from '../../stock-movements/stock-movements.repository';
import { PaymentsRepository } from '../../payments/payments.repository';
import { PaymentsService } from '../../payments/payments.service';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { Logger } from '@nestjs/common';
import type { User } from '../../users/entities/user.entity';
import type { Product } from '../../products/entities/product.entity';
import type { OrderSnapshot, ProviderOrder } from '../types/mercadopago.types';
import { createHmac } from 'node:crypto';

// Opt-in, disposable PostgreSQL cluster only. Never read the application's DB_*.
const socket = process.env.MERCADO_PAGO_TEST_PG_SOCKET;
const integration = socket ? describe : describe.skip;

integration('MercadoPagoRepository PostgreSQL integration', () => {
  let database: DatabaseService;
  let repository: MercadoPagoRepository;
  const input = () => ({
    businessId: 1,
    idempotencyKey: randomUUID(),
    amount: '1000.01',
  });
  const snapshot = (): OrderSnapshot => ({
    mercado_pago_order_id: `ORD${randomUUID().replaceAll('-', '')}`,
    mercado_pago_payment_id: `PAY${randomUUID().replaceAll('-', '')}`,
    accredited_amount: '1000.01',
    status: 'processed',
    status_detail: 'accredited',
    payment_method: 'account_money',
    qr_data: 'test-qr-content',
    expires_at: new Date('2026-11-26T13:05:00Z'),
    accredited_at: new Date('2026-11-26T13:01:00Z'),
    provider_updated_at: new Date('2026-11-26T13:01:00Z'),
  });

  beforeAll(async () => {
    if (!socket?.startsWith('/tmp/tap-mercadopago-pg.')) {
      throw new Error(
        'Integration tests require a dedicated temporary PostgreSQL socket',
      );
    }
    const settings = {
      DB_HOST: socket,
      DB_PORT: 55439,
      DB_USER: userInfo().username,
      DB_PASSWORD: '',
      DB_NAME: 'postgres',
      DB_SSL: 'false',
    };
    const admin = new DatabaseService(new ConfigService(settings));
    const databaseName = `tap_mp_${randomUUID().replaceAll('-', '')}`;
    try {
      await admin.query(`CREATE DATABASE ${databaseName}`);
    } finally {
      await admin.onApplicationShutdown();
    }
    database = new DatabaseService(
      new ConfigService({ ...settings, DB_NAME: databaseName }),
    );
    repository = new MercadoPagoRepository(database);
    // Both migrations run only against the disposable test cluster.
    await database.query(
      readFileSync(join(process.cwd(), 'migrations/001_create_bd.sql'), 'utf8'),
    );
    await database.query(
      readFileSync(
        join(process.cwd(), 'migrations/006_create_mercadopago_orders.sql'),
        'utf8',
      ),
    );
    await database.query(
      readFileSync(
        join(
          process.cwd(),
          'migrations/005_add_branch_sales_stock_enabled.sql',
        ),
        'utf8',
      ),
    );
    await database.query(
      readFileSync(
        join(process.cwd(), 'migrations/007_link_rfid_checkout_payments.sql'),
        'utf8',
      ),
    );
    await database.query(
      readFileSync(
        join(process.cwd(), 'migrations/009_add_sale_cart_detected_at.sql'),
        'utf8',
      ),
    );
    await database.query(
      "INSERT INTO business (id, name) VALUES (1, 'Test one'), (2, 'Test two')",
    );
  });

  afterAll(async () => {
    if (database) await database.onApplicationShutdown();
  });

  it('reserves one order and stable keys for concurrent requests with the same operation key', async () => {
    const request = input();
    const [first, second] = await Promise.all([
      repository.reserve(request),
      repository.reserve(request),
    ]);
    expect(second!.id).toBe(first!.id);
    expect(second!.idempotency_key).toBe(first!.idempotency_key);
    expect(second!.cancel_idempotency_key).toBe(first!.cancel_idempotency_key);
    expect(second!.external_reference).toBe(first!.external_reference);
    expect(first!.requested_amount).toBe('1000.01');
    await expect(
      repository.findPaymentStatus(1, first!.id),
    ).resolves.toMatchObject({
      id: first!.id,
      requested_amount: '1000.01',
      status: 'pending_creation',
      internal_payment_id: null,
    });
    await expect(
      repository.findPaymentStatus(2, first!.id),
    ).resolves.toBeNull();
    const other = await repository.reserve({ ...request, businessId: 2 });
    expect(other).toBeNull();
  });

  it('persists exact amounts and QR content without storing the generated image', async () => {
    const reserved = (await repository.reserve(input()))!;
    const saved = await repository.withLockedOrder(
      1,
      reserved.id,
      async (order, client) =>
        repository.updateSnapshot(client, order!, snapshot()),
    );
    expect(saved.requested_amount).toBe('1000.01');
    expect(saved.accredited_amount).toBe('1000.01');
    expect(saved.qr_data).toBe('test-qr-content');
    expect(saved).not.toHaveProperty('qr_image');
    expect(saved.accredited_at?.toISOString()).toBe('2026-11-26T13:01:00.000Z');
  });

  it('commits a stable cancellation key even if later processing rolls back', async () => {
    const reserved = (await repository.reserve(input()))!;
    expect(reserved.cancel_idempotency_key).toBeNull();
    await Promise.all([
      repository.ensureCancelKey(1, reserved.id),
      repository.ensureCancelKey(1, reserved.id),
    ]);
    const before = await repository.findByReference(
      1,
      reserved.external_reference,
    );
    expect(before?.cancel_idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
    await expect(
      repository.withLockedOrder(1, reserved.id, async () => {
        throw new Error('remote timeout');
      }),
    ).rejects.toThrow('remote timeout');
    await repository.ensureCancelKey(1, reserved.id);
    const after = await repository.findByReference(
      1,
      reserved.external_reference,
    );
    expect(after?.cancel_idempotency_key).toBe(before?.cancel_idempotency_key);
  });

  it('rolls back failed processing while preserving the separately committed reservation', async () => {
    const reserved = (await repository.reserve(input()))!;
    await expect(
      repository.withLockedOrder(1, reserved.id, async (order, client) => {
        await repository.updateSnapshot(client, order!, snapshot());
        throw new Error('processing failed');
      }),
    ).rejects.toThrow('processing failed');
    const row = await repository.findByReference(
      1,
      reserved.external_reference,
    );
    expect(row?.status).toBe('pending_creation');
    expect(row?.mercado_pago_order_id).toBeNull();
    expect(row?.idempotency_key).toBe(reserved.idempotency_key);
  });

  it('serializes concurrent updates and reads the state committed by the previous callback', async () => {
    const reserved = (await repository.reserve(input()))!;
    let release!: () => void;
    let signalStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const first = repository.withLockedOrder(
      1,
      reserved.id,
      async (order, client) => {
        signalStarted();
        await gate;
        return repository.updateSnapshot(client, order!, snapshot());
      },
    );
    await started;
    const second = repository.withLockedOrder(
      1,
      reserved.id,
      async (order) => order?.status,
    );
    release();
    await first;
    await expect(second).resolves.toBe('processed');
  });

  it('keeps lookups and locked operations inside the business', async () => {
    const reserved = (await repository.reserve(input()))!;
    await expect(
      repository.findByReference(2, reserved.external_reference),
    ).resolves.toBeNull();
    await expect(
      repository.withLockedOrder(2, reserved.id, async (order) => order),
    ).resolves.toBeNull();
    await repository.ensureCancelKey(2, reserved.id);
    expect(
      (await repository.findByReference(1, reserved.external_reference))
        ?.cancel_idempotency_key,
    ).toBeNull();
  });

  it('rejects assigning one provider order to two local operations', async () => {
    const first = (await repository.reserve(input()))!;
    const second = (await repository.reserve(input()))!;
    const state = snapshot();
    await repository.withLockedOrder(1, first.id, async (order, client) =>
      repository.updateSnapshot(client, order!, state),
    );
    await expect(
      repository.withLockedOrder(1, second.id, async (order, client) =>
        repository.updateSnapshot(client, order!, state),
      ),
    ).rejects.toMatchObject({ code: '23505' });
    expect(
      (await repository.findByReference(1, second!.external_reference))
        ?.mercado_pago_order_id,
    ).toBeNull();
  });

  describe('RFID checkout with real persistence and simulated Mercado Pago', () => {
    let service: MercadoPagoService;
    let provider: ProviderOrder;
    let fetchMock: jest.SpyInstance;
    const user = {
      authorization: { userId: 7, businessId: 1, branchIds: [2], roles: [] },
    } as User;
    const scan = () =>
      Promise.resolve({
        products: ['CAFE00000001000000000001', 'CAFE00000001000000000002'].map(
          (epc) => ({ epc, product: { id: 9, status: 'ACTIVE' } as Product }),
        ),
        total: 2,
        cart_detected_at: new Date('2026-12-16T15:30:00.000Z'),
        door: 'open' as const,
      });

    beforeAll(async () => {
      await database.query(
        "INSERT INTO branch (id,business_id,name,sales_stock_enabled) VALUES (2,1,'Checkout',true),(3,2,'Other tenant',false)",
      );
      await database.query(
        "INSERT INTO app_user (id,business_id,name) VALUES (7,1,'RFID test user')",
      );
      await database.query(
        "INSERT INTO product (id,business_id,name,sale_price) VALUES (9,1,'Café',500)",
      );
      await database.query(
        'INSERT INTO product_stock (business_id,branch_id,product_id,quantity) VALUES (1,2,9,100)',
      );
    });

    beforeEach(async () => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await database.query(
        'UPDATE branch SET sales_stock_enabled=true WHERE id=2',
      );
      await database.query(
        'UPDATE product_stock SET quantity=100 WHERE business_id=1 AND branch_id=2 AND product_id=9',
      );
      await database.query('UPDATE product SET sale_price=500 WHERE id=9');
      const authorization = new AuthorizationScopeService();
      const sales = new SalesService(
        new SalesRepository(
          database,
          new SaleItemsRepository(),
          new StockMovementsRepository(database),
        ),
        authorization,
        {} as LuggoClubService,
      );
      const payments = new PaymentsService(
        new PaymentsRepository(database),
        authorization,
        sales,
      );
      service = new MercadoPagoService(
        repository,
        new ConfigService({
          MERCADO_PAGO_ACCESS_TOKEN: 'test-token',
          MERCADO_PAGO_USER_ID: '123',
          MERCADO_PAGO_EXTERNAL_POS_ID: 'TESTPOS',
          MERCADO_PAGO_BUSINESS_ID: '1',
          MERCADO_PAGO_WEBHOOK_SECRET: 'test-secret',
          MERCADO_PAGO_EXPIRATION_TIME: 'PT5M',
        }),
        authorization,
        sales,
        payments,
      );
      fetchMock = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async (_url, options) => {
          if (options?.method === 'POST') {
            const body = JSON.parse(options.body as string) as {
              external_reference: string;
              total_amount: string;
            };
            provider = {
              id: `ORD${randomUUID().replaceAll('-', '')}`,
              user_id: '123',
              type: 'qr',
              external_reference: body.external_reference,
              total_amount: body.total_amount,
              currency: 'ARS',
              status: 'created',
              status_detail: 'created',
              expiration_time: 'PT5M',
              created_date: new Date().toISOString(),
              last_updated_date: new Date().toISOString(),
              config: { qr: { external_pos_id: 'TESTPOS', mode: 'dynamic' } },
              transactions: {
                payments: [
                  {
                    id: `PAY${randomUUID()}`,
                    amount: body.total_amount,
                    status: 'created',
                    status_detail: 'ready_to_process',
                  },
                ],
              },
              type_response: { qr_data: 'test-qr-data' },
            };
          }
          return new Response(JSON.stringify(provider), { status: 200 });
        });
    });

    afterEach(async () => {
      jest.restoreAllMocks();
    });

    function credit() {
      provider.status = 'processed';
      provider.status_detail = 'accredited';
      provider.last_updated_date = new Date(Date.now() + 1000).toISOString();
      provider.total_paid_amount = provider.total_amount;
      Object.assign(provider.transactions.payments[0], {
        status: 'processed',
        status_detail: 'accredited',
        paid_amount: provider.total_amount,
      });
    }

    function notify() {
      const ts = '123';
      const requestId = randomUUID();
      const hash = createHmac('sha256', 'test-secret')
        .update(`id:${provider.id};request-id:${requestId};ts:${ts};`)
        .digest('hex');
      return service.handleWebhook(
        { type: 'order', data: { id: provider.id } },
        provider.id,
        `ts=${ts},v1=${hash}`,
        requestId,
      );
    }

    it('persists detection, derives duration from provider accreditation and preserves both on retries', async () => {
      const key = randomUUID();
      const scanner = jest.fn().mockImplementation(scan);
      const started = await service.createRfidCheckout(user, 2, key, scanner);
      expect(started.payment_order.cart_detected_at?.toISOString()).toBe(
        '2026-12-16T15:30:00.000Z',
      );
      expect(started.payment_order.duration_seconds).toBeNull();
      credit();
      provider.transactions.payments[0].date_approved =
        '2026-12-16T15:30:42.500Z';
      await Promise.all([notify(), notify()]);
      const result = await service.getOrder(started.payment_order.id, user);
      expect(result.duration_seconds).toBe(42.5);
      expect(result.accredited_at?.toISOString()).toBe(
        '2026-12-16T15:30:42.500Z',
      );
      expect(result.checkout).toMatchObject({
        duration_seconds: 42.5,
        success: true,
      });
      const saleId = result.checkout!.sale_id;
      const sales = new SalesRepository(
        database,
        new SaleItemsRepository(),
        new StockMovementsRepository(database),
      );
      await expect(sales.findByIdForBusiness(saleId, 1)).resolves.toMatchObject(
        {
          duration_seconds: 42.5,
          cart_detected_at: new Date('2026-12-16T15:30:00.000Z'),
          accredited_at: new Date('2026-12-16T15:30:42.500Z'),
        },
      );
      const page = await sales.findAllForBusiness(1);
      expect(
        page.sales.find((sale) => Number(sale.id) === Number(saleId))
          ?.duration_seconds,
      ).toBe(42.5);
      await expect(sales.findByIdForBusiness(saleId, 2)).resolves.toBeNull();
      await expect(
        repository.findPaymentStatus(1, started.payment_order.id),
      ).resolves.toMatchObject({ duration_seconds: 42.5 });
      provider.transactions.payments[0].date_approved =
        '2026-12-16T15:31:00.000Z';
      provider.last_updated_date = new Date(Date.now() + 2000).toISOString();
      await notify();
      const retried = await service.createRfidCheckout(user, 2, key, scanner);
      expect(retried.payment_order.duration_seconds).toBe(42.5);
      expect(retried.payment_order.cart_detected_at?.toISOString()).toBe(
        '2026-12-16T15:30:00.000Z',
      );
      expect(scanner).toHaveBeenCalledTimes(1);
    });

    it('persists the provider update time when an accredited payment omits date_approved', async () => {
      const started = await service.createRfidCheckout(
        user,
        2,
        randomUUID(),
        scan,
      );
      credit();
      provider.last_updated_date = '2026-12-16T15:30:42.500Z';
      await notify();
      const result = await service.getOrder(started.payment_order.id, user);
      expect(result.checkout?.success).toBe(true);
      expect(result.accredited_at?.toISOString()).toBe(
        '2026-12-16T15:30:42.500Z',
      );
      expect(result.duration_seconds).toBe(42.5);
      const persisted = await database.query(
        'SELECT accredited_at FROM mercadopago_orders WHERE id = $1',
        [result.id],
      );
      expect(persisted.rows[0].accredited_at.toISOString()).toBe(
        '2026-12-16T15:30:42.500Z',
      );
      provider.last_updated_date = '2026-12-16T15:31:00.000Z';
      await notify();
      const retried = await service.getOrder(started.payment_order.id, user);
      expect(retried.duration_seconds).toBe(42.5);
    });

    it.each([undefined, new Date('2026-12-16T15:31:00.000Z')])(
      'returns null duration for absent detection or an accreditation earlier than detection (%s)',
      async (cartDetectedAt) => {
        const started = await service.createRfidCheckout(
          user,
          2,
          randomUUID(),
          async () => ({ ...(await scan()), cart_detected_at: cartDetectedAt }),
        );
        credit();
        provider.transactions.payments[0].date_approved =
          '2026-12-16T15:30:42.500Z';
        await notify();
        const result = await service.getOrder(started.payment_order.id, user);
        expect(result.duration_seconds).toBeNull();
        expect(result.checkout?.duration_seconds).toBeNull();
        const sales = new SalesRepository(
          database,
          new SaleItemsRepository(),
          new StockMovementsRepository(database),
        );
        await expect(
          sales.findByIdForBusiness(result.checkout!.sale_id, 1),
        ).resolves.toMatchObject({ duration_seconds: null });
      },
    );

    it('creates the quoted cart, completes once on concurrent webhooks and preserves its prices on retries', async () => {
      const key = randomUUID();
      const scanner = jest.fn().mockImplementation(scan);
      const started = await service.createRfidCheckout(user, 2, key, scanner);
      expect(started.payment_order.checkout).toMatchObject({
        sale_status: 'OPEN',
        payment_status: 'PENDING',
        success: false,
      });
      expect(started.payment_order.qr_image).toBeNull();
      expect(started.payment_order.amount).toBe('1000.00');
      expect(started.products).toHaveLength(2);
      const saleId = started.payment_order.checkout!.sale_id;
      await database.query('UPDATE product SET sale_price=9999 WHERE id=9');
      credit();
      await Promise.all([notify(), notify()]);
      const result = await service.getOrder(started.payment_order.id, user);
      expect(result.checkout).toMatchObject({
        sale_status: 'COMPLETED',
        payment_status: 'COMPLETED',
        status: 'completed',
        success: true,
      });
      expect(result.checkout!.items[0].unit_price).toBe(500);
      expect(result.checkout!.items[0].rfid_epcs).toHaveLength(2);
      await expect(
        repository.findPaymentStatus(1, started.payment_order.id),
      ).resolves.toMatchObject({
        status: 'processed',
        status_detail: 'accredited',
        sale_status: 'COMPLETED',
        payment_status: 'COMPLETED',
      });
      await expect(
        repository.findPaymentStatus(2, started.payment_order.id),
      ).resolves.toBeNull();
      const stock = await database.query(
        'SELECT quantity FROM product_stock WHERE branch_id=2 AND product_id=9',
      );
      expect(Number(stock.rows[0].quantity)).toBe(98);
      const movements = await database.query(
        "SELECT count(*) FROM stock_movement WHERE reason='SALE' AND notes=$1",
        [`Venta #${saleId}`],
      );
      expect(Number(movements.rows[0].count)).toBe(1);
      await service.createRfidCheckout(user, 2, key, scanner);
      expect(scanner).toHaveBeenCalledTimes(1);
      expect(
        fetchMock.mock.calls.filter(([, options]) => options.method === 'POST'),
      ).toHaveLength(1);
    });

    it('expires the pending sale and payment without changing stock', async () => {
      const started = await service.createRfidCheckout(
        user,
        2,
        randomUUID(),
        scan,
      );
      provider.status = 'expired';
      provider.status_detail = 'expired';
      provider.last_updated_date = new Date(Date.now() + 1000).toISOString();
      await notify();
      const result = await service.getOrder(started.payment_order.id, user);
      expect(result.checkout).toMatchObject({
        sale_status: 'CANCELLED',
        payment_status: 'CANCELLED',
        success: false,
      });
      const stock = await database.query(
        'SELECT quantity FROM product_stock WHERE branch_id=2 AND product_id=9',
      );
      expect(Number(stock.rows[0].quantity)).toBe(100);
    });

    it('records credited money and cancels the sale when stock disappears', async () => {
      const started = await service.createRfidCheckout(
        user,
        2,
        randomUUID(),
        scan,
      );
      await database.query(
        'UPDATE product_stock SET quantity=0 WHERE branch_id=2 AND product_id=9',
      );
      credit();
      await notify();
      const state = await database.query(
        'SELECT p.status AS payment_status, s.status AS sale_status, o.status AS order_status FROM payment p JOIN sale s ON s.id=p.sale_id JOIN mercadopago_orders o ON o.id=p.mercadopago_order_id WHERE o.id=$1',
        [started.payment_order.id],
      );
      expect(state.rows[0]).toMatchObject({
        payment_status: 'COMPLETED',
        sale_status: 'CANCELLED',
        order_status: 'processed',
      });
      await database.query(
        'UPDATE product_stock SET quantity=100 WHERE branch_id=2 AND product_id=9',
      );
      await notify();
      await expect(
        service.getOrder(started.payment_order.id, user),
      ).resolves.toMatchObject({
        checkout: { success: false, status: 'error' },
      });
    });

    it('rejects another tenant branch and unidentified tags before creating a remote order', async () => {
      const scanner = jest.fn().mockImplementation(scan);
      await expect(
        service.createRfidCheckout(user, 3, randomUUID(), scanner),
      ).rejects.toThrow('Branch does not belong');
      expect(scanner).not.toHaveBeenCalled();
      await expect(
        service.createRfidCheckout(user, 2, randomUUID(), async () => ({
          products: [{ epc: 'CAFE00000001000000000001', product: null }],
          total: 1,
          door: 'open',
        })),
      ).rejects.toThrow('No hay ningún producto');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('completes a paid checkout without stock movements when branch stock control is disabled', async () => {
      await database.query(
        'UPDATE branch SET sales_stock_enabled=false WHERE id=2',
      );
      const started = await service.createRfidCheckout(
        user,
        2,
        randomUUID(),
        scan,
      );
      credit();
      await notify();
      const result = await service.getOrder(started.payment_order.id, user);
      expect(result.checkout?.success).toBe(true);
      const stock = await database.query(
        'SELECT quantity FROM product_stock WHERE branch_id=2 AND product_id=9',
      );
      expect(Number(stock.rows[0].quantity)).toBe(100);
      const movements = await database.query(
        "SELECT count(*) FROM stock_movement WHERE reason='SALE' AND notes=$1",
        [`Venta #${result.checkout!.sale_id}`],
      );
      expect(Number(movements.rows[0].count)).toBe(0);
    });
  });
});
