import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../../../database/database.service';
import { AnalyticsService } from '../../analytics/analytics.service';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { LuggoClubService } from '../../luggo-club/luggo-club.service';
import { SaleItemsRepository } from '../../sale-items/sale-items.repository';
import { StockMovementsRepository } from '../../stock-movements/stock-movements.repository';
import { User } from '../../users/entities/user.entity';
import { SalesRepository } from '../sales.repository';
import { SalesService } from '../sales.service';
import { SalesListQuery } from '../types/sales.types';

describe('Sales list filters', () => {
  const user = {
    authorization: { userId: 7, businessId: 1, branchIds: [2], roles: [] },
  } as User;
  const repository = {
    findAllForBusiness: jest.fn(),
    branchBelongsToBusinessAndAccess: jest.fn(),
    getAnalytics: jest.fn(),
  };
  const authorization = new AuthorizationScopeService();
  const config = new ConfigService({ TZ: 'America/Argentina/Cordoba' });
  const service = new SalesService(
    repository as unknown as SalesRepository,
    authorization,
    {} as LuggoClubService,
    config,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    repository.findAllForBusiness.mockResolvedValue({ sales: [], total: 12 });
    repository.branchBelongsToBusinessAndAccess.mockResolvedValue(true);
  });

  it.each([
    { period: 'day', date: '2026-12-16' },
    { period: 'week', date: '2026-12-20' },
    { period: 'month', date: '2024-02-29' },
    { date: '2026-12-16' },
    { period: 'custom', from: '2026-12-01', to: '2026-12-16' },
    { period: 'custom', from: '2026-12-16', to: '2026-12-16' },
  ])('uses exactly the analytics boundaries for %j', async (query) => {
    const analytics = new AnalyticsService(service, authorization, config);
    analytics.overview(user, query);
    const analyticsFilter = repository.getAnalytics.mock.calls[0][1];
    await service.findAllForBusiness(user, undefined, '2', '5', query);
    expect(repository.findAllForBusiness).toHaveBeenCalledWith(
      1,
      undefined,
      { limit: 5, offset: 5 },
      { from: analyticsFilter.from, to: analyticsFilter.to },
    );
  });

  it('combines inclusive amount bounds, status, branch, sorting and pagination', async () => {
    const result = await service.findAllForBusiness(user, undefined, '2', '5', {
      minAmount: '0',
      maxAmount: '1500.50',
      status: 'COMPLETED',
      branchId: '2',
      sortBy: 'total_amount',
      order: 'asc',
    });
    expect(repository.branchBelongsToBusinessAndAccess).toHaveBeenCalledWith(
      2,
      1,
      undefined,
    );
    expect(repository.findAllForBusiness).toHaveBeenCalledWith(
      1,
      undefined,
      { limit: 5, offset: 5 },
      {
        minAmount: 0,
        maxAmount: 1500.5,
        status: 'COMPLETED',
        branchId: 2,
        sortBy: 'total_amount',
        order: 'asc',
      },
    );
    expect(result.pagination).toEqual({
      page: 2,
      limit: 5,
      total: 12,
      totalPages: 3,
    });
  });

  it('does not restrict dates when only amount sorting is requested', async () => {
    await service.findAllForBusiness(user, undefined, undefined, undefined, {
      sortBy: 'total_amount',
    });
    expect(repository.findAllForBusiness.mock.calls[0][3]).toEqual({
      sortBy: 'total_amount',
    });
  });

  it.each([
    { period: 'year' },
    { period: '' },
    { period: 'custom' },
    { period: 'custom', from: '2026-12-02', to: '2026-12-01' },
    {
      period: 'custom',
      from: '2026-12-01',
      to: '2026-12-02',
      date: '2026-12-01',
    },
    { period: 'day', from: '2026-12-01' },
    { date: '2026-02-30' },
    { date: ['2026-12-01'] },
    { minAmount: ['1'] },
    { minAmount: '-1' },
    { minAmount: '' },
    { minAmount: '1.001' },
    { minAmount: 'Infinity' },
    { maxAmount: '1000000000000' },
    { minAmount: '100', maxAmount: '99' },
    { status: 'PAID' },
    { status: ['OPEN'] },
    { branchId: '0' },
    { branchId: ['2'] },
    { branchId: '9007199254740992' },
    { sortBy: 'total_amount; DROP TABLE sale' },
    { order: 'desc; SELECT 1' },
  ])('rejects invalid filters %j before listing', async (query) => {
    await expect(
      service.findAllForBusiness(
        user,
        undefined,
        undefined,
        undefined,
        query as SalesListQuery,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repository.findAllForBusiness).not.toHaveBeenCalled();
  });

  it('rejects a branch outside the business', async () => {
    repository.branchBelongsToBusinessAndAccess.mockResolvedValue(false);
    await expect(
      service.findAllForBusiness(user, undefined, undefined, undefined, {
        branchId: '99',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(repository.findAllForBusiness).not.toHaveBeenCalled();
  });

  it('rejects another tenant even when valid filters are provided', async () => {
    await expect(
      service.findAllForBusiness(user, '2', undefined, undefined, {
        status: 'OPEN',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(repository.findAllForBusiness).not.toHaveBeenCalled();
  });
});

describe('Sales list filtered queries', () => {
  const database = { query: jest.fn() };
  const repository = new SalesRepository(
    database as unknown as DatabaseService,
    {} as SaleItemsRepository,
    {} as StockMovementsRepository,
  );
  beforeEach(() => {
    database.query
      .mockReset()
      .mockResolvedValueOnce({ rows: [{ total: '7' }] })
      .mockResolvedValueOnce({ rows: [] });
  });

  it.each(['asc', 'desc'] as const)(
    'uses identical filters for count and data with %s amount order',
    async (order) => {
      const from = new Date('2026-12-16T03:00:00Z');
      const to = new Date('2026-12-17T03:00:00Z');
      const result = await repository.findAllForBusiness(
        1,
        { allowedBranchIds: [2], createdByUserId: 7 },
        { limit: 5, offset: 10 },
        {
          from,
          to,
          minAmount: 100,
          maxAmount: 200,
          status: 'COMPLETED',
          branchId: 2,
          sortBy: 'total_amount',
          order,
        },
      );
      expect(result).toEqual({ sales: [], total: 7 });
      const [countSql, countValues] = database.query.mock.calls[0];
      const [pageSql, pageValues] = database.query.mock.calls[1];
      for (const sql of [countSql, pageSql]) {
        for (const condition of [
          's.business_id = $1',
          'branch_id = ANY($2::bigint[])',
          'created_by = $3',
          's.created_at >= $4',
          's.created_at < $5',
          's.total_amount >= $6',
          's.total_amount <= $7',
          's.status = $8',
          's.branch_id = $9',
        ])
          expect(sql).toContain(condition);
      }
      expect(countValues).toEqual([
        1,
        [2],
        7,
        from,
        to,
        100,
        200,
        'COMPLETED',
        2,
      ]);
      expect(pageValues).toEqual([...countValues, 5, 10]);
      expect(pageSql).toContain(
        `ORDER BY s.total_amount ${order.toUpperCase()}, s.id ${order.toUpperCase()}`,
      );
      expect(pageSql).toContain('LIMIT $10');
      expect(pageSql).toContain('OFFSET $11');
    },
  );

  it('keeps the default stable newest-first order without filters', async () => {
    await repository.findAllForBusiness(1);
    expect(database.query.mock.calls[1][0]).toContain(
      'ORDER BY s.created_at DESC, s.id DESC',
    );
    expect(database.query.mock.calls[0][1]).toEqual([1]);
  });
});
