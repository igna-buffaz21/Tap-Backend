import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DatabaseModule } from '../../../database/database.module';
import { DatabaseService } from '../../../database/database.service';
import { AuthModule } from '../../auth/auth.module';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { LuggoClubService } from '../../luggo-club/luggo-club.service';
import { MercadoPagoService } from '../../mercadopago/mercadopago.service';
import type { User } from '../../users/entities/user.entity';
import { SalesController } from '../sales.controller';
import { SalesModule } from '../sales.module';
import { SalesRepository } from '../sales.repository';
import { SalesService } from '../sales.service';
import type { TestCheckoutDto } from '../types/dto/test-checkout.dto';

describe('Sales test checkout validation and prices', () => {
  const repository = {
    branchBelongsToBusinessAndAccess: jest.fn(),
    findProductsForSale: jest.fn(),
  };
  const service = new SalesService(
    repository as unknown as SalesRepository,
    new AuthorizationScopeService(),
    {} as LuggoClubService,
  );
  const user = {
    authorization: { userId: 7, businessId: 1, branchIds: [2], roles: [] },
  } as unknown as User;
  const dto: TestCheckoutDto = {
    branch_id: 2,
    items: [{ product_id: 12, quantity: 2 }],
  };

  beforeEach(() => {
    jest.resetAllMocks();
    repository.branchBelongsToBusinessAndAccess.mockResolvedValue(true);
    repository.findProductsForSale.mockResolvedValue([
      { id: 12, sale_price: 120.25 },
    ]);
  });

  it('uses active products from the authorized business and prices from the database', async () => {
    const sale = await service.validateTestCheckout(dto, user);
    const quote = await service.quoteTestCheckout(sale, user);
    expect(repository.branchBelongsToBusinessAndAccess).toHaveBeenCalledWith(
      2,
      1,
      undefined,
    );
    expect(repository.findProductsForSale).toHaveBeenCalledWith([12], 1, true);
    expect(quote).toMatchObject({
      amount: '240.50',
      userId: 7,
      sale: {
        branch_id: 2,
        items: [
          { product_id: 12, quantity: 2, unit_price: 120.25, subtotal: 240.5 },
        ],
      },
    });
    expect(quote.sale.items[0].rfid_epcs).toBeUndefined();
  });

  it.each([
    undefined,
    {},
    { ...dto, amount: 1 },
    { ...dto, discount_amount: 1 },
    { ...dto, items: [] },
    { ...dto, items: [{ product_id: 12, quantity: 0 }] },
    { ...dto, items: [{ product_id: 12, quantity: -1 }] },
    { ...dto, items: [{ product_id: 12, quantity: '2' }] },
    { ...dto, items: [{ product_id: 12, quantity: 1, unit_price: 1 }] },
    {
      ...dto,
      items: [
        { product_id: 12, quantity: 1 },
        { product_id: 12, quantity: 2 },
      ],
    },
    { ...dto, items: [{ product_id: 9007199254740992, quantity: 1 }] },
    { ...dto, items: [{ product_id: -1, quantity: 1 }] },
  ])(
    'rejects invalid or client-priced carts before accessing the database',
    async (input) => {
      await expect(
        service.validateTestCheckout(input as TestCheckoutDto, user),
      ).rejects.toMatchObject({ status: 400 });
      expect(
        repository.branchBelongsToBusinessAndAccess,
      ).not.toHaveBeenCalled();
      expect(repository.findProductsForSale).not.toHaveBeenCalled();
    },
  );

  it('rejects an unassigned branch', async () => {
    await expect(
      service.validateTestCheckout({ ...dto, branch_id: 3 }, user),
    ).rejects.toMatchObject({ status: 403 });
    expect(repository.branchBelongsToBusinessAndAccess).not.toHaveBeenCalled();
  });

  it('rejects a branch that does not belong to the business', async () => {
    repository.branchBelongsToBusinessAndAccess.mockResolvedValue(false);
    await expect(service.validateTestCheckout(dto, user)).rejects.toMatchObject(
      {
        status: 403,
      },
    );
  });

  it('rejects missing, inactive or foreign products', async () => {
    repository.findProductsForSale.mockResolvedValue([]);
    const sale = await service.validateTestCheckout(dto, user);
    await expect(service.quoteTestCheckout(sale, user)).rejects.toMatchObject({
      status: 403,
    });
  });

  it.each([null, 0, 99999999999])(
    'rejects an unusable price %s',
    async (price) => {
      repository.findProductsForSale.mockResolvedValue([
        { id: 12, sale_price: price },
      ]);
      const sale = await service.validateTestCheckout(dto, user);
      await expect(service.quoteTestCheckout(sale, user)).rejects.toMatchObject(
        {
          status: 400,
        },
      );
    },
  );
});

describe('Sales test endpoint dependencies', () => {
  it('resolves the real sales, payments and Mercado Pago modules without ESP32', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        DatabaseModule,
        AuthModule,
        SalesModule,
      ],
    })
      .overrideProvider(DatabaseService)
      .useValue({ query: jest.fn() })
      .compile();
    try {
      await module.init();
      const mercadoPago = module.get(MercadoPagoService);
      const create = jest.spyOn(mercadoPago, 'createTestCheckout');
      create.mockResolvedValue({ sale_id: 10 } as never);
      const dto = { branch_id: 2, items: [{ product_id: 12, quantity: 2 }] };
      const user = {} as User;
      await expect(
        module.get(SalesController).testCheckout(dto, user, 'test-key'),
      ).resolves.toEqual({ sale_id: 10 });
      expect(create).toHaveBeenCalledWith(user, dto, 'test-key');
    } finally {
      await module.close();
      jest.restoreAllMocks();
    }
  });
});
