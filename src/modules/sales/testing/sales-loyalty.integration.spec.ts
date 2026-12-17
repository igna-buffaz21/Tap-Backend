import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseService } from '../../../database/database.service';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { LuggoClubService } from '../../luggo-club/luggo-club.service';
import { SaleItemsRepository } from '../../sale-items/sale-items.repository';
import { StockMovementsRepository } from '../../stock-movements/stock-movements.repository';
import type { User } from '../../users/entities/user.entity';
import { SalesRepository } from '../sales.repository';
import { SalesService } from '../sales.service';

// Only run against a disposable local cluster; never use application DB_*.
const socket = process.env.LOYALTY_TEST_PG_SOCKET;
const integration = socket ? describe : describe.skip;

integration('Loyalty synchronization PostgreSQL transactions', () => {
  let database: DatabaseService;
  let service: SalesService;
  const user = {
    authorization: { userId: 1, businessId: 1, branchIds: [1], roles: [] },
  } as unknown as User;
  const club = { getClaimStatus: jest.fn() };

  beforeAll(async () => {
    if (!socket?.startsWith('/tmp/tap-loyalty-pg.')) {
      throw new Error('A dedicated temporary PostgreSQL socket is required');
    }
    const settings = {
      DB_HOST: socket,
      DB_PORT: 55441,
      DB_USER: userInfo().username,
      DB_PASSWORD: '',
      DB_NAME: 'postgres',
      DB_SSL: 'false',
    };
    const admin = new DatabaseService(new ConfigService(settings));
    const name = `tap_loyalty_${randomUUID().replaceAll('-', '')}`;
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
      '008_add_customer_external_reference.sql',
      '009_add_sale_cart_detected_at.sql',
    ]) {
      await database.query(
        readFileSync(join(process.cwd(), 'migrations', migration), 'utf8'),
      );
    }
    const repository = new SalesRepository(
      database,
      {} as SaleItemsRepository,
      {} as StockMovementsRepository,
    );
    service = new SalesService(
      repository,
      new AuthorizationScopeService(),
      club as unknown as LuggoClubService,
    );
    await database.query(
      "INSERT INTO business (id, name) VALUES (1, 'One'), (2, 'Two')",
    );
    await database.query(
      "INSERT INTO branch (id, business_id, name) VALUES (1, 1, 'One'), (2, 2, 'Two')",
    );
  });

  afterAll(async () => {
    await database?.onApplicationShutdown();
  });

  beforeEach(async () => {
    await database.query(
      'TRUNCATE payment, sale_item, sale, customer RESTART IDENTITY CASCADE',
    );
    await database.query(`INSERT INTO sale (id, business_id, branch_id, status, subtotal, total_amount)
      VALUES (10, 1, 1, 'COMPLETED', 100, 100), (11, 1, 1, 'COMPLETED', 100, 100),
             (12, 2, 2, 'COMPLETED', 100, 100)`);
    await database.query(
      "INSERT INTO payment (sale_id, amount, status) VALUES (10, 100, 'COMPLETED'), (11, 100, 'COMPLETED'), (12, 100, 'COMPLETED')",
    );
    club.getClaimStatus.mockImplementation(async (reference: string) => ({
      id: '2',
      external_reference: reference,
      status: 'COMPLETED',
      points_earned: 155,
      customer: {
        id: '158',
        name: 'Juan Pérez',
        phone: '5493531234567',
        email: 'whatsapp-5493531234567@local.invalid',
      },
      completed_at: '2026-12-11T19:11:28.575Z',
    }));
  });

  it('handles repeated and simultaneous requests for the same and different sales', async () => {
    const results = await Promise.all(
      ['10', '10', '11', '11'].map((id) =>
        service.syncLoyaltyForBusiness(id, user),
      ),
    );
    await service.syncLoyaltyForBusiness('10', user);
    expect(new Set(results.map((result) => result.customer_id)).size).toBe(1);
    const customers = await database.query('SELECT * FROM customer');
    expect(customers.rows).toHaveLength(1);
    expect(customers.rows[0]).toMatchObject({
      business_id: '1',
      external_reference: '158',
      name: 'Juan Pérez',
      phone: '5493531234567',
      email: null,
    });
    const sales = await database.query(
      'SELECT customer_id FROM sale WHERE business_id = 1',
    );
    expect(
      sales.rows.every((sale) => sale.customer_id === results[0].customer_id),
    ).toBe(true);
  });

  it('updates an existing customer without matching by phone or a foreign business', async () => {
    await database.query(`INSERT INTO customer (business_id, external_reference, name, phone, email)
      VALUES (2, '158', 'Foreign', NULL, NULL), (1, NULL, 'Local', '5493531234567', NULL),
             (1, '158', 'Old', 'old', 'old@example.com')`);
    const result = await service.syncLoyaltyForBusiness('10', user);
    const customers = await database.query(
      'SELECT * FROM customer ORDER BY id',
    );
    expect(customers.rows).toHaveLength(3);
    expect(customers.rows[0].name).toBe('Foreign');
    expect(customers.rows[1].name).toBe('Local');
    expect(customers.rows[2]).toMatchObject({
      id: result.customer_id,
      name: 'Juan Pérez',
      email: null,
    });
  });

  it.each([false, true])(
    'rolls back customer writes when a sale already has a different customer (existing external customer: %s)',
    async (existing) => {
      await database.query(
        "INSERT INTO customer (id, business_id, name) VALUES (50, 1, 'Original')",
      );
      await database.query('UPDATE sale SET customer_id = 50 WHERE id = 10');
      if (existing)
        await database.query(
          "INSERT INTO customer (business_id, external_reference, name) VALUES (1, '158', 'Unchanged')",
        );
      await expect(service.syncLoyaltyForBusiness('10', user)).rejects.toThrow(
        ConflictException,
      );
      const customers = await database.query(
        'SELECT name FROM customer ORDER BY id',
      );
      expect(customers.rows.map((row) => row.name).sort()).toEqual(
        existing ? ['Original', 'Unchanged'] : ['Original'],
      );
      const sale = await database.query(
        'SELECT customer_id FROM sale WHERE id = 10',
      );
      expect(sale.rows[0].customer_id).toBe('50');
    },
  );

  it('allows simultaneous different claims to associate only one customer with a sale', async () => {
    let calls = 0;
    club.getClaimStatus.mockImplementation(async () => ({
      external_reference: '10',
      status: 'COMPLETED',
      points_earned: 10,
      customer: {
        id: String(++calls),
        name: 'Customer',
        phone: null,
        email: null,
      },
    }));
    const results = await Promise.allSettled([
      service.syncLoyaltyForBusiness('10', user),
      service.syncLoyaltyForBusiness('10', user),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejected = results.find(
      (result) => result.status === 'rejected',
    ) as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictException);
    expect((await database.query('SELECT * FROM customer')).rows).toHaveLength(
      1,
    );
  });

  it('enforces the unique business/reference constraint while allowing legacy NULL references', async () => {
    await database.query(
      "INSERT INTO customer (business_id, external_reference) VALUES (1, NULL), (1, NULL), (1, '158'), (2, '158')",
    );
    await expect(
      database.query(
        "INSERT INTO customer (business_id, external_reference) VALUES (1, '158')",
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
