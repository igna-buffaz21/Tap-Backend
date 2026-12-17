import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { SalesService } from '../../sales/sales.service';
import type { User } from '../../users/entities/user.entity';
import { AnalyticsService } from '../analytics.service';
import type { AnalyticsQueryDto } from '../types/dto/analytics-query.dto';

describe('Analytics shared filters', () => {
  const user = {
    authorization: { userId: 7, businessId: 1, branchIds: [2], roles: [] },
  } as unknown as User;
  const sales = { getAnalytics: jest.fn() };
  let service: AnalyticsService;
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-16T01:00:00Z'));
    sales.getAnalytics.mockReset().mockResolvedValue({});
    service = new AnalyticsService(
      sales as unknown as SalesService,
      new AuthorizationScopeService(),
      new ConfigService({ TZ: 'America/Argentina/Cordoba' }),
    );
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each(['configured', 'system'])(
    'normalizes the Cordoba alias from %s before passing it to SQL',
    (source) => {
      const config = new ConfigService();
      jest
        .spyOn(config, 'get')
        .mockReturnValue(
          source === 'configured' ? 'America/Cordoba' : undefined,
        );
      const resolved = Intl.DateTimeFormat().resolvedOptions();
      jest
        .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
        .mockReturnValue({ ...resolved, timeZone: 'America/Cordoba' });
      service = new AnalyticsService(
        sales as unknown as SalesService,
        new AuthorizationScopeService(),
        config,
      );
      service.overview(user, { period: 'day', date: '2026-12-16' });
      expect(sales.getAnalytics).toHaveBeenCalledWith(
        'overview',
        expect.objectContaining({
          timeZone: 'America/Argentina/Cordoba',
          from: new Date('2026-12-16T03:00:00Z'),
          to: new Date('2026-12-17T03:00:00Z'),
        }),
      );
    },
  );

  it.each([
    [
      { period: 'day', date: '2026-12-16' },
      '2026-12-16T03:00:00.000Z',
      '2026-12-17T03:00:00.000Z',
      'hour',
    ],
    [
      { period: 'week', date: '2026-12-16' },
      '2026-12-14T03:00:00.000Z',
      '2026-12-21T03:00:00.000Z',
      'day',
    ],
    [
      { period: 'week', date: '2026-12-20' },
      '2026-12-14T03:00:00.000Z',
      '2026-12-21T03:00:00.000Z',
      'day',
    ],
    [
      { period: 'month', date: '2024-02-29' },
      '2024-02-01T03:00:00.000Z',
      '2024-03-01T03:00:00.000Z',
      'day',
    ],
    [
      { period: 'month', date: '2026-02-28' },
      '2026-02-01T03:00:00.000Z',
      '2026-03-01T03:00:00.000Z',
      'day',
    ],
    [
      { period: 'month', date: '2026-12-16' },
      '2026-12-01T03:00:00.000Z',
      '2027-01-01T03:00:00.000Z',
      'day',
    ],
    [
      { period: 'week', date: '2026-01-01' },
      '2025-12-29T03:00:00.000Z',
      '2026-01-05T03:00:00.000Z',
      'day',
    ],
    [
      { period: 'custom', from: '2026-12-01', to: '2026-12-16' },
      '2026-12-01T03:00:00.000Z',
      '2026-12-17T03:00:00.000Z',
      'day',
    ],
    [
      { period: 'custom', from: '2026-12-16', to: '2026-12-16' },
      '2026-12-16T03:00:00.000Z',
      '2026-12-17T03:00:00.000Z',
      'hour',
    ],
    [
      { period: 'custom', from: '2026-01-01', to: '2026-04-03' },
      '2026-01-01T03:00:00.000Z',
      '2026-04-04T03:00:00.000Z',
      'month',
    ],
  ])('resolves calendar filter %j', (query, from, to, granularity) => {
    service.overview(user, query as AnalyticsQueryDto);
    expect(sales.getAnalytics).toHaveBeenCalledWith('overview', {
      businessId: 1,
      allowedBranchIds: [2],
      timeZone: 'America/Argentina/Cordoba',
      from: new Date(from as string),
      to: new Date(to as string),
      granularity,
    });
  });

  it.each([
    ['2026-03-08', '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'],
    ['2026-11-01', '2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z'],
  ])('uses local midnights through DST on %s', (date, from, to) => {
    service = new AnalyticsService(
      sales as unknown as SalesService,
      new AuthorizationScopeService(),
      new ConfigService({ TZ: 'America/New_York' }),
    );
    service.revenue(user, { period: 'day', date });
    expect(sales.getAnalytics.mock.calls[0][1]).toMatchObject({
      from: new Date(from),
      to: new Date(to),
    });
  });

  it('defaults to the current local month and local reference day', () => {
    service.overview(user, {});
    expect(sales.getAnalytics.mock.calls[0][1]).toMatchObject({
      from: new Date('2026-12-01T03:00:00Z'),
      to: new Date('2027-01-01T03:00:00Z'),
    });
    service.overview(user, { period: 'day' });
    expect(sales.getAnalytics.mock.calls[1][1].from).toEqual(
      new Date('2026-12-15T03:00:00Z'),
    );
  });

  it('passes identical eligibility filters to all five metrics', () => {
    const query = { period: 'week', date: '2026-12-16' };
    service.overview(user, query);
    service.revenue(user, query);
    service.topProducts(user, query);
    service.salesByHour(user, query);
    service.checkoutTime(user, query);
    expect(sales.getAnalytics.mock.calls.map(([metric]) => metric)).toEqual([
      'overview',
      'revenue',
      'top-products',
      'sales-by-hour',
      'checkout-time',
    ]);
    expect(
      sales.getAnalytics.mock.calls.every(
        (call) =>
          JSON.stringify(call[1]) ===
          JSON.stringify(sales.getAnalytics.mock.calls[0][1]),
      ),
    ).toBe(true);
  });

  it.each([
    { period: 'year' },
    { period: '' },
    { period: ['day', 'month'] },
    { date: '2026-02-29' },
    { date: '2026-13-01' },
    { date: '2026-12-32' },
    { date: '2026-12-16T00:00:00Z' },
    { date: ['2026-12-16'] },
    { date: '' },
    { period: 'custom' },
    { period: 'custom', from: '2026-12-01' },
    { period: 'custom', from: '2026-12-02', to: '2026-12-01' },
    {
      period: 'custom',
      from: '2026-12-01',
      to: '2026-12-02',
      date: '2026-12-01',
    },
    { period: 'day', from: '2026-12-01' },
    { period: 'week', to: '2026-12-01' },
    { businessId: '2' },
    { branchId: '3' },
    { limit: '10' },
  ])('rejects invalid filter combinations %j before querying', (query) => {
    expect(() => service.overview(user, query as AnalyticsQueryDto)).toThrow(
      BadRequestException,
    );
    expect(sales.getAnalytics).not.toHaveBeenCalled();
  });

  it.each(['0', '101', '-1', '1.5', '1e2', '', ['1', '2']])(
    'rejects invalid top limit %j',
    (limit) => {
      expect(() =>
        service.topProducts(user, { limit: limit as string }),
      ).toThrow(BadRequestException);
      expect(sales.getAnalytics).not.toHaveBeenCalled();
    },
  );

  it('uses default and maximum product limits', () => {
    service.topProducts(user, {});
    service.topProducts(user, { limit: '100' });
    expect(sales.getAnalytics.mock.calls.map((call) => call[2])).toEqual([
      10, 100,
    ]);
  });

  it.each([
    { authorization: undefined },
    { authorization: { ...user.authorization!, businessId: null } },
  ])('rejects missing authorization or business', (invalid) => {
    expect(() => service.overview(invalid as User, {})).toThrow(
      ForbiddenException,
    );
    expect(sales.getAnalytics).not.toHaveBeenCalled();
  });

  it('rejects invalid configured timezones', () => {
    service = new AnalyticsService(
      sales as unknown as SalesService,
      new AuthorizationScopeService(),
      new ConfigService({ TZ: 'invalid/zone' }),
    );
    expect(() => service.overview(user, {})).toThrow(
      ServiceUnavailableException,
    );
    expect(sales.getAnalytics).not.toHaveBeenCalled();
  });
});
