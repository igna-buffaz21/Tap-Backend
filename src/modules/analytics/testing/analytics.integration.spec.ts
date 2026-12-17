import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseService } from '../../../database/database.service';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { LuggoClubService } from '../../luggo-club/luggo-club.service';
import { SaleItemsRepository } from '../../sale-items/sale-items.repository';
import { SalesRepository } from '../../sales/sales.repository';
import { SalesService } from '../../sales/sales.service';
import { StockMovementsRepository } from '../../stock-movements/stock-movements.repository';
import type { User } from '../../users/entities/user.entity';
import { AnalyticsService } from '../analytics.service';

// Explicit opt-in to a disposable cluster; never read the application's DB_*.
const socket = process.env.ANALYTICS_TEST_PG_SOCKET;
const integration = socket ? describe : describe.skip;

integration('Analytics PostgreSQL aggregates', () => {
  let database: DatabaseService;
  let analytics: AnalyticsService;
  let sales: SalesService;
  const user = {
    authorization: { userId: 1, businessId: 1, branchIds: [1], roles: [] },
  } as unknown as User;
  const day = { period: 'day', date: '2026-12-16' };

  beforeAll(async () => {
    if (!socket?.startsWith('/tmp/tap-analytics-pg.'))
      throw new Error('Disposable PostgreSQL cluster required');
    const settings = {
      DB_HOST: socket,
      DB_PORT: 55443,
      DB_USER: userInfo().username,
      DB_PASSWORD: '',
      DB_NAME: 'postgres',
      DB_SSL: 'false',
    };
    const name = `analytics_${randomUUID().replaceAll('-', '')}`;
    const admin = new DatabaseService(new ConfigService(settings));
    try {
      await admin.query(`CREATE DATABASE ${name}`);
    } finally {
      await admin.onApplicationShutdown();
    }
    database = new DatabaseService(
      new ConfigService({ ...settings, DB_NAME: name }),
    );
    for (const migration of [
      '001_create_bd.sql',
      '006_create_mercadopago_orders.sql',
      '007_link_rfid_checkout_payments.sql',
      '009_add_sale_cart_detected_at.sql',
    ]) {
      await database.query(
        readFileSync(join(process.cwd(), 'migrations', migration), 'utf8'),
      );
    }
    sales = new SalesService(
      new SalesRepository(
        database,
        new SaleItemsRepository(),
        new StockMovementsRepository(database),
      ),
      new AuthorizationScopeService(),
      {} as LuggoClubService,
    );
    analytics = new AnalyticsService(
      sales,
      new AuthorizationScopeService(),
      new ConfigService({ TZ: 'America/Argentina/Cordoba' }),
    );
    await database.query(
      "INSERT INTO business (id, name) VALUES (1, 'One'), (2, 'Two')",
    );
    await database.query(
      "INSERT INTO branch (id, business_id, name) VALUES (1, 1, 'One'), (2, 1, 'Restricted'), (3, 2, 'Foreign')",
    );
    await database.query(
      "INSERT INTO product (id, business_id, name, cost_price, sale_price) VALUES (1, 1, 'Same name', 9000, 99999), (2, 1, 'Same name', 8000, 88888), (3, 2, 'Foreign', 100, 100)",
    );
  });
  afterAll(async () => {
    await database?.onApplicationShutdown();
  });
  beforeEach(async () => {
    await database.query(
      'TRUNCATE sale_item, payment, sale, mercadopago_orders RESTART IDENTITY CASCADE',
    );
  });

  async function addSale(
    options: {
      business?: number;
      branch?: number;
      status?: string;
      paymentStatus?: string;
      orderStatus?: string;
      accreditedAt?: string | null;
      detectedAt?: string | null;
      total?: string;
      subtotal?: string;
      items?: Array<{ product: number; quantity: string; subtotal: string }>;
    } = {},
  ) {
    const business = options.business ?? 1;
    const total = options.total ?? '100.00';
    const result = await database.query<{ id: string }>(
      `INSERT INTO sale (business_id, branch_id, status, subtotal, total_amount, discount_amount, cart_detected_at)
       VALUES ($1, $2, $3, $4, $5, $4::numeric - $5::numeric, $6) RETURNING id`,
      [
        business,
        options.branch ?? 1,
        options.status ?? 'COMPLETED',
        options.subtotal ?? total,
        total,
        options.detectedAt === undefined
          ? '2026-12-16T14:59:50Z'
          : options.detectedAt,
      ],
    );
    const id = result.rows[0].id;
    for (const item of options.items ?? [
      { product: business === 1 ? 1 : 3, quantity: '1', subtotal: total },
    ]) {
      await database.query(
        'INSERT INTO sale_item (sale_id, product_id, quantity, unit_price, subtotal) VALUES ($1, $2, $3, $4::numeric / $3::numeric, $4)',
        [id, item.product, item.quantity, item.subtotal],
      );
    }
    const order = randomUUID();
    const orderStatus = options.orderStatus ?? 'processed';
    await database.query(
      `INSERT INTO mercadopago_orders (id, business_id, external_reference, idempotency_key,
      requested_amount, accredited_amount, status, status_detail, accredited_at)
      VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8)`,
      [
        order,
        business,
        randomUUID(),
        randomUUID(),
        total,
        orderStatus,
        orderStatus === 'processed' ? 'accredited' : orderStatus,
        options.accreditedAt === undefined
          ? '2026-12-16T15:00:00Z'
          : options.accreditedAt,
      ],
    );
    await database.query(
      'INSERT INTO payment (sale_id, amount, status, mercadopago_order_id) VALUES ($1, $2, $3, $4)',
      [id, total, options.paymentStatus ?? 'COMPLETED', order],
    );
    return { id, order };
  }

  it('returns zeros and null statistics with complete empty series', async () => {
    await expect(analytics.overview(user, day)).resolves.toEqual({
      total_revenue: '0.00',
      total_sales: 0,
      average_ticket: null,
      total_products_sold: 0,
      average_checkout_seconds: null,
      gross_profit: '0.00',
    });
    const revenue = (await analytics.revenue(user, day)) as any;
    expect(revenue.granularity).toBe('hour');
    expect(revenue.data).toHaveLength(24);
    expect(revenue.data.every((row: any) => row.revenue === '0.00')).toBe(true);
    await expect(analytics.topProducts(user, day)).resolves.toEqual({
      data: [],
    });
    const hours = (await analytics.salesByHour(user, day)) as any;
    expect(hours.data).toEqual(
      Array.from({ length: 24 }, (_, hour) => ({ hour, total_sales: 0 })),
    );
    const checkout = (await analytics.checkoutTime(user, day)) as any;
    expect(checkout).toMatchObject({
      average_seconds: null,
      median_seconds: null,
      min_seconds: null,
      max_seconds: null,
      p90_seconds: null,
      sample_size: 0,
    });
    expect(checkout.evolution).toHaveLength(24);
    expect(
      checkout.evolution.every(
        (row: any) => row.average_seconds === null && row.sample_size === 0,
      ),
    ).toBe(true);
  });

  it('keeps revenue, product quantities, discounts, hours and checkout metrics consistent', async () => {
    await addSale();
    await addSale({
      total: '180.00',
      subtotal: '200.00',
      detectedAt: '2026-12-16T14:59:30Z',
      items: [
        { product: 1, quantity: '1', subtotal: '100.00' },
        { product: 2, quantity: '1', subtotal: '100.00' },
      ],
    });
    await expect(analytics.overview(user, day)).resolves.toEqual({
      total_revenue: '280.00',
      total_sales: 2,
      average_ticket: '140.00',
      total_products_sold: 3,
      average_checkout_seconds: 20,
      gross_profit: null,
    });
    const revenue = (await analytics.revenue(user, day)) as any;
    expect(revenue.data.filter((row: any) => row.revenue !== '0.00')).toEqual([
      { date: '2026-12-16T15:00:00Z', revenue: '280.00' },
    ]);
    await expect(analytics.topProducts(user, day)).resolves.toEqual({
      data: [
        {
          product_id: '1',
          product_name: 'Same name',
          quantity_sold: 2,
          total_revenue: '190.00',
        },
        {
          product_id: '2',
          product_name: 'Same name',
          quantity_sold: 1,
          total_revenue: '90.00',
        },
      ],
    });
    const hours = (await analytics.salesByHour(user, day)) as any;
    expect(hours.data[12]).toEqual({ hour: 12, total_sales: 2 });
    const checkout = (await analytics.checkoutTime(user, day)) as any;
    expect(checkout).toMatchObject({
      average_seconds: 20,
      median_seconds: 20,
      min_seconds: 10,
      max_seconds: 30,
      p90_seconds: 28,
      sample_size: 2,
    });
    expect(
      checkout.evolution.find(
        (row: any) => row.date === '2026-12-16T15:00:00Z',
      ),
    ).toMatchObject({ average_seconds: 20, sample_size: 2 });
  });

  it('isolates businesses and assigned branches, including empty branch assignments', async () => {
    await addSale();
    await addSale({ branch: 2, total: '200.00' });
    await addSale({ business: 2, branch: 3, total: '300.00' });
    expect(await analytics.overview(user, day)).toMatchObject({
      total_sales: 1,
      total_revenue: '100.00',
    });
    const foreign = {
      authorization: { ...user.authorization!, businessId: 2, branchIds: [3] },
    } as User;
    expect(await analytics.overview(foreign, day)).toMatchObject({
      total_sales: 1,
      total_revenue: '300.00',
    });
    const unassigned = {
      authorization: { ...user.authorization!, branchIds: [] },
    } as User;
    expect(await analytics.overview(unassigned, day)).toMatchObject({
      total_sales: 0,
    });
    const allAssigned = {
      authorization: { ...user.authorization!, branchIds: [1, 2] },
    } as User;
    expect(await analytics.overview(allAssigned, day)).toMatchObject({
      total_sales: 2,
      total_revenue: '300.00',
    });
  });

  it('uses inclusive local start and exclusive next midnight, not sale.created_at', async () => {
    await addSale({ accreditedAt: '2026-12-16T03:00:00Z' });
    await addSale({ accreditedAt: '2026-12-17T02:59:59.999Z' });
    await addSale({ accreditedAt: '2026-12-16T02:59:59.999Z' });
    await addSale({ accreditedAt: '2026-12-17T03:00:00Z' });
    await database.query("UPDATE sale SET created_at = '2000-01-01T00:00:00Z'");
    expect(await analytics.overview(user, day)).toMatchObject({
      total_sales: 2,
    });
    expect(
      await analytics.overview(user, {
        period: 'custom',
        from: '2026-12-16',
        to: '2026-12-16',
      }),
    ).toMatchObject({ total_sales: 2 });
  });

  it.each([
    { status: 'OPEN' },
    { status: 'CANCELLED' },
    { paymentStatus: 'PENDING' },
    { paymentStatus: 'FAILED' },
    { paymentStatus: 'CANCELLED' },
    { paymentStatus: 'REFUNDED' },
    { orderStatus: 'created' },
    { orderStatus: 'refunded' },
    { accreditedAt: null },
  ])('excludes ineligible sales %j from every endpoint', async (options) => {
    await addSale(options);
    expect(await analytics.overview(user, day)).toMatchObject({
      total_sales: 0,
      total_revenue: '0.00',
      total_products_sold: 0,
    });
    expect(await analytics.topProducts(user, day)).toEqual({ data: [] });
    const hours = (await analytics.salesByHour(user, day)) as any;
    expect(
      hours.data.reduce((sum: number, row: any) => sum + row.total_sales, 0),
    ).toBe(0);
    const revenue = (await analytics.revenue(user, day)) as any;
    expect(revenue.data.every((row: any) => row.revenue === '0.00')).toBe(true);
    expect(await analytics.checkoutTime(user, day)).toMatchObject({
      sample_size: 0,
    });
  });

  it.each(['partial', 'foreign-order', 'mismatched-amount'])(
    'rejects %s payment coverage',
    async (scenario) => {
      const sale = await addSale();
      if (scenario === 'partial') {
        await database.query(
          'UPDATE payment SET amount = 50 WHERE sale_id = $1',
          [sale.id],
        );
        await database.query(
          'UPDATE mercadopago_orders SET requested_amount = 50, accredited_amount = 50 WHERE id = $1',
          [sale.order],
        );
      } else if (scenario === 'foreign-order') {
        await database.query(
          'UPDATE mercadopago_orders SET business_id = 2 WHERE id = $1',
          [sale.order],
        );
      } else {
        await database.query(
          'UPDATE mercadopago_orders SET accredited_amount = 50 WHERE id = $1',
          [sale.order],
        );
      }
      expect(await analytics.overview(user, day)).toMatchObject({
        total_sales: 0,
        total_revenue: '0.00',
      });
    },
  );

  it('does not multiply sales or revenue when there are multiple items and completed payments', async () => {
    const { id } = await addSale({
      total: '200.00',
      items: [
        { product: 1, quantity: '2', subtotal: '100.00' },
        { product: 2, quantity: '3', subtotal: '100.00' },
      ],
    });
    const other = await addSale();
    await database.query('UPDATE payment SET sale_id = $1 WHERE sale_id = $2', [
      id,
      other.id,
    ]);
    await database.query('DELETE FROM sale_item WHERE sale_id = $1', [
      other.id,
    ]);
    await database.query('DELETE FROM sale WHERE id = $1', [other.id]);
    expect(await analytics.overview(user, day)).toMatchObject({
      total_sales: 1,
      total_revenue: '200.00',
      total_products_sold: 5,
    });
    expect(await analytics.checkoutTime(user, day)).toMatchObject({
      sample_size: 1,
    });
  });

  it('includes only finite nonnegative checkout samples while retaining revenue for other paid sales', async () => {
    for (const seconds of [0, 10, 20, 30])
      await addSale({
        detectedAt: new Date(
          Date.parse('2026-12-16T15:00:00Z') - seconds * 1000,
        ).toISOString(),
      });
    await addSale({ detectedAt: null });
    await addSale({ detectedAt: '2026-12-16T15:00:01Z' });
    await addSale({ detectedAt: '-infinity' });
    expect(await analytics.overview(user, day)).toMatchObject({
      total_sales: 7,
      average_checkout_seconds: 15,
    });
    expect(await analytics.checkoutTime(user, day)).toMatchObject({
      average_seconds: 15,
      median_seconds: 15,
      min_seconds: 0,
      max_seconds: 30,
      p90_seconds: 27,
      sample_size: 4,
    });
  });

  it('never substitutes current catalog costs or prices for missing historic costs', async () => {
    await addSale();
    const before = await analytics.overview(user, day);
    await database.query('UPDATE product SET cost_price = 0, sale_price = 1');
    expect(await analytics.overview(user, day)).toEqual(before);
    expect(before).toMatchObject({
      total_revenue: '100.00',
      gross_profit: null,
    });
    expect(await analytics.topProducts(user, day)).toMatchObject({
      data: [{ total_revenue: '100.00' }],
    });
  });

  it('allocates fractional discounts to cents deterministically without losing revenue', async () => {
    await addSale({
      total: '0.01',
      subtotal: '3.00',
      items: [
        { product: 1, quantity: '1', subtotal: '1.00' },
        { product: 2, quantity: '1', subtotal: '1.00' },
        { product: 2, quantity: '1', subtotal: '1.00' },
      ],
    });
    expect(await analytics.overview(user, day)).toMatchObject({
      total_revenue: '0.01',
    });
    expect(await analytics.topProducts(user, day)).toEqual({
      data: [
        {
          product_id: '2',
          product_name: 'Same name',
          quantity_sold: 2,
          total_revenue: '0.00',
        },
        {
          product_id: '1',
          product_name: 'Same name',
          quantity_sold: 1,
          total_revenue: '0.01',
        },
      ],
    });
  });

  it.each([
    [
      { period: 'week', date: '2026-12-16' },
      7,
      'day',
      '2026-12-14',
      '2026-12-20',
    ],
    [
      { period: 'month', date: '2024-02-29' },
      29,
      'day',
      '2024-02-01',
      '2024-02-29',
    ],
    [
      { period: 'custom', from: '2026-01-15', to: '2026-05-01' },
      5,
      'month',
      '2026-01',
      '2026-05',
    ],
  ])(
    'fills and orders calendar series %j',
    async (query, count, granularity, first, last) => {
      const result = (await analytics.revenue(user, query as any)) as any;
      expect(result.granularity).toBe(granularity);
      expect(result.data).toHaveLength(count as number);
      expect(result.data[0].date).toBe(first);
      expect(result.data.at(-1).date).toBe(last);
    },
  );

  it.each([
    ['2026-03-08', 23],
    ['2026-11-01', 25],
  ])('produces real hourly instants across DST on %s', async (date, count) => {
    const local = new AnalyticsService(
      sales,
      new AuthorizationScopeService(),
      new ConfigService({ TZ: 'America/New_York' }),
    );
    const result = (await local.revenue(user, {
      period: 'day',
      date: date as string,
    })) as any;
    expect(result.data).toHaveLength(count as number);
    expect(new Set(result.data.map((row: any) => row.date)).size).toBe(count);
  });

  it('supports all metrics with the legacy Cordoba alias in the backend configuration', async () => {
    await addSale();
    const local = new AnalyticsService(
      sales,
      new AuthorizationScopeService(),
      new ConfigService({ TZ: 'America/Cordoba' }),
    );
    const [overview, revenue, products, hours, checkout] = (await Promise.all([
      local.overview(user, day),
      local.revenue(user, day),
      local.topProducts(user, day),
      local.salesByHour(user, day),
      local.checkoutTime(user, day),
    ])) as any[];
    expect(overview).toMatchObject({ total_sales: 1, total_revenue: '100.00' });
    expect(revenue.data).toHaveLength(24);
    expect(products.data).toHaveLength(1);
    expect(hours.data[12]).toEqual({ hour: 12, total_sales: 1 });
    expect(checkout).toMatchObject({ sample_size: 1, average_seconds: 10 });
  });

  it('aligns hourly buckets in timezones with a half-hour offset', async () => {
    await addSale({ accreditedAt: '2026-12-16T00:00:00Z' });
    const local = new AnalyticsService(
      sales,
      new AuthorizationScopeService(),
      new ConfigService({ TZ: 'Asia/Kolkata' }),
    );
    const result = (await local.revenue(user, day)) as any;
    expect(result.data).toHaveLength(24);
    expect(result.data.find((row: any) => row.revenue === '100.00').date).toBe(
      '2026-12-15T23:30:00Z',
    );
  });
});
