import { DatabaseService } from '../../../database/database.service';
import { SaleItemsRepository } from '../../sale-items/sale-items.repository';
import { StockMovementsRepository } from '../../stock-movements/stock-movements.repository';
import { SalesRepository } from '../sales.repository';

describe('Sale detail', () => {
  const database = { query: jest.fn() };
  const repository = new SalesRepository(
    database as unknown as DatabaseService,
    {} as SaleItemsRepository,
    {} as StockMovementsRepository,
  );
  const detectedAt = new Date('2026-12-17T15:00:00Z');
  const accreditedAt = new Date('2026-12-17T15:02:05.500Z');
  const sale = {
    id: 15,
    business_id: 1,
    branch_id: 2,
    customer_id: 9,
    customer_name: 'Ana Pérez',
    subtotal: '1000.00',
    discount_amount: '0.00',
    total_amount: '1000.00',
    cart_detected_at: detectedAt,
    accredited_at: accreditedAt,
  };

  beforeEach(() => database.query.mockReset());

  it('returns duration in seconds, customer ID and name, and existing item details', async () => {
    database.query
      .mockResolvedValueOnce({ rows: [sale] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 20,
            product_id: 3,
            product_name: 'Agua',
            quantity: '1',
            unit_price: '1000.00',
            subtotal: '1000.00',
          },
        ],
      });

    const result = await repository.findByIdForBusiness(15, 1, {
      allowedBranchIds: [2],
      createdByUserId: 7,
    });

    expect(result).toEqual(
      expect.objectContaining({
        customer_id: 9,
        customer_name: 'Ana Pérez',
        cart_detected_at: detectedAt,
        accredited_at: accreditedAt,
        duration_seconds: 125.5,
        items: [
          {
            id: 20,
            product_id: 3,
            product_name: 'Agua',
            quantity: 1,
            unit_price: 1000,
            subtotal: 1000,
          },
        ],
      }),
    );
    const [sql, values] = database.query.mock.calls[0];
    expect(sql).toContain('LEFT JOIN customer c');
    expect(sql).toContain(
      'c.id = s.customer_id AND c.business_id = s.business_id',
    );
    expect(sql).toContain('s.id = $1');
    expect(sql).toContain('s.business_id = $2');
    expect(sql).toContain('o.business_id = s.business_id');
    expect(sql).toContain('branch_id = ANY($3::bigint[])');
    expect(sql).toContain('created_by = $4');
    expect(values).toEqual([15, 1, [2], 7]);
    expect(database.query.mock.calls[1][1]).toEqual([15, 1]);
  });

  it.each([
    [null, null],
    [9, null],
  ])(
    'preserves customer ID %s when the name is %s',
    async (customerId, customerName) => {
      database.query
        .mockResolvedValueOnce({
          rows: [
            { ...sale, customer_id: customerId, customer_name: customerName },
          ],
        })
        .mockResolvedValueOnce({ rows: [] });
      const result = await repository.findByIdForBusiness(15, 1);
      expect(result?.customer_id).toBe(customerId);
      expect(result?.customer_name).toBeNull();
    },
  );

  it.each([
    [null, accreditedAt, null],
    [detectedAt, null, null],
    [null, null, null],
    [accreditedAt, detectedAt, null],
    [detectedAt, detectedAt, 0],
  ])(
    'handles timestamps %s and %s with duration %s',
    async (detected, accredited, duration) => {
      database.query
        .mockResolvedValueOnce({
          rows: [
            { ...sale, cart_detected_at: detected, accredited_at: accredited },
          ],
        })
        .mockResolvedValueOnce({ rows: [] });
      const result = await repository.findByIdForBusiness(15, 1);
      expect(result?.duration_seconds).toBe(duration);
    },
  );

  it('does not load items or customer data when no sale exists in the business', async () => {
    database.query.mockResolvedValueOnce({ rows: [] });
    await expect(repository.findByIdForBusiness(15, 99)).resolves.toBeNull();
    expect(database.query).toHaveBeenCalledTimes(1);
    expect(database.query.mock.calls[0][1]).toEqual([15, 99]);
  });
});
