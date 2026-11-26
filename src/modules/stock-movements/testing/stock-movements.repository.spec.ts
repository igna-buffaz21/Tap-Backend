import { DatabaseService } from '../../../database/database.service';
import { StockMovementsRepository } from '../stock-movements.repository';

describe('StockMovementsRepository unit cost persistence', () => {
  it('stores the API unit cost in the existing unit_price column', async () => {
    const transaction = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: 8, quantity: '10.000' }] })
        .mockResolvedValueOnce({
          rows: [
            {
              quantity: '10.000',
              unit_price: '1250.5000',
              previous_quantity: '0.000',
              new_quantity: '10.000',
            },
          ],
        }),
    };
    const database = {
      withTransaction: jest
        .fn()
        .mockImplementation((work) => work(transaction)),
    };
    const repository = new StockMovementsRepository(
      database as unknown as DatabaseService,
    );

    const result = await repository.createAndApply(
      1,
      {
        branch_id: 2,
        product_id: 12,
        type: 'IN',
        quantity: 10,
        unit_cost: 1250.5,
        reason: 'PURCHASE',
      },
      7,
    );

    const [stockSql] = transaction.query.mock.calls[1];
    expect(stockSql).toContain(
      'ON CONFLICT (business_id, branch_id, product_id)',
    );
    const [movementSql, values] = transaction.query.mock.calls[2];
    expect(movementSql).toContain('unit_price');
    expect(movementSql).not.toContain('unit_cost');
    expect(values).toEqual([
      1,
      2,
      12,
      'IN',
      10,
      1250.5,
      0,
      10,
      'PURCHASE',
      null,
      7,
    ]);
    expect(result).toMatchObject({ movement: { unit_cost: 1250.5 } });
  });

  it.each([
    ['1250.5000', 1250.5],
    [null, null],
  ])('returns unit_price %s as API unit_cost %s', async (stored, expected) => {
    const database = {
      query: jest.fn().mockResolvedValue({
        rows: [
          {
            quantity: '10.000',
            unit_price: stored,
            previous_quantity: '0.000',
            new_quantity: '10.000',
          },
        ],
      }),
    };
    const repository = new StockMovementsRepository(
      database as unknown as DatabaseService,
    );

    const movement = await repository.findByIdForBusiness(40, 1);

    expect(movement?.unit_cost).toBe(expected);
    expect(movement).not.toHaveProperty('unit_price');
  });
});
