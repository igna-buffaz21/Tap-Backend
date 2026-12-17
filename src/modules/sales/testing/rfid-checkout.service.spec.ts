import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import type { RfidProductFlowResult } from '../../esp32/types/esp32.types';
import { Product } from '../../products/entities/product.entity';
import type { User } from '../../users/entities/user.entity';
import { SalesRepository } from '../sales.repository';
import { SalesService } from '../sales.service';
import { LuggoClubService } from '../../luggo-club/luggo-club.service';

describe('SalesService RFID checkout', () => {
  const repository = { findProductsForSale: jest.fn() };
  const service = new SalesService(
    repository as unknown as SalesRepository,
    new AuthorizationScopeService(),
    {} as LuggoClubService,
  );
  const user = { authorization: { userId: 7, businessId: 1 } } as User;
  const product = Object.assign(new Product(), {
    id: 12,
    business_id: 1,
    status: 'ACTIVE',
  });
  const firstEpc = 'CAFE00000001000000000001';
  const secondEpc = 'CAFE00000001000000000002';

  beforeEach(() => {
    repository.findProductsForSale
      .mockReset()
      .mockResolvedValue([{ id: 12, sale_price: 100 }]);
  });

  it('ignores unidentified tags and charges only identified product units', async () => {
    const detectedAt = new Date('2026-12-16T15:30:00.000Z');
    const result = await service.quoteRfidCheckout(
      2,
      {
        cart_detected_at: detectedAt,
        products: [
          { epc: firstEpc, product },
          { epc: 'CAFEFFFFFFFF000000000001', product: null },
          { epc: secondEpc, product },
        ],
        total: 3,
        door: 'closed',
      },
      user,
    );

    expect(repository.findProductsForSale).toHaveBeenCalledWith([12], 1);
    expect(result.amount).toBe('200.00');
    expect(result.sale.cart_detected_at).toEqual(detectedAt);
    expect(result.sale.items).toEqual([
      {
        product_id: 12,
        quantity: 2,
        unit_price: 100,
        subtotal: 200,
        rfid_epcs: [firstEpc, secondEpc],
      },
    ]);
  });

  it.each<{ products: RfidProductFlowResult['products'] }>([
    { products: [] },
    { products: [{ epc: firstEpc, product: null }] },
  ])(
    'returns a controlled error when no product is identified (%j)',
    async ({ products }) => {
      await expect(
        service.quoteRfidCheckout(
          2,
          { products, total: products.length, door: 'closed' },
          user,
        ),
      ).rejects.toMatchObject({
        status: 400,
        response: { message: 'No hay ningún producto' },
      });
      expect(repository.findProductsForSale).not.toHaveBeenCalled();
    },
  );

  it('continues to reject an identified inactive product', async () => {
    await expect(
      service.quoteRfidCheckout(
        2,
        {
          products: [
            { epc: firstEpc, product: { ...product, status: 'INACTIVE' } },
          ],
          total: 1,
          door: 'closed',
        },
        user,
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(repository.findProductsForSale).not.toHaveBeenCalled();
  });
});
