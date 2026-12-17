import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { resolveCalendarRange } from '../../common/utils/timezone';
import { AuthorizationScopeService } from '../auth/authorization-scope.service';
import { SalesService } from '../sales/sales.service';
import type { SalesAnalyticsFilter } from '../sales/types/sales.types';
import type { User } from '../users/entities/user.entity';
import type {
  AnalyticsQueryDto,
  AnalyticsTopProductsQueryDto,
} from './types/dto/analytics-query.dto';

@Injectable()
export class AnalyticsService {
  constructor(
    private readonly sales: SalesService,
    private readonly authorization: AuthorizationScopeService,
    private readonly config: ConfigService,
  ) {}

  overview(user: User, query: AnalyticsQueryDto) {
    return this.sales.getAnalytics('overview', this.resolveFilter(user, query));
  }

  revenue(user: User, query: AnalyticsQueryDto) {
    return this.sales.getAnalytics('revenue', this.resolveFilter(user, query));
  }

  topProducts(user: User, query: AnalyticsTopProductsQueryDto) {
    const filter = this.resolveFilter(user, query, true);
    const limit = query.limit === undefined ? 10 : Number(query.limit);
    if (
      (query.limit !== undefined &&
        (typeof query.limit !== 'string' || !/^\d+$/.test(query.limit))) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      throw new BadRequestException(
        'limit must be an integer between 1 and 100',
      );
    }
    return this.sales.getAnalytics('top-products', filter, limit);
  }

  salesByHour(user: User, query: AnalyticsQueryDto) {
    return this.sales.getAnalytics(
      'sales-by-hour',
      this.resolveFilter(user, query),
    );
  }

  checkoutTime(user: User, query: AnalyticsQueryDto) {
    return this.sales.getAnalytics(
      'checkout-time',
      this.resolveFilter(user, query),
    );
  }

  // Calendar arithmetic is independent of UTC offsets. Convert each boundary
  // separately using the existing timezone helpers, including DST transitions.
  private resolveFilter(
    user: User,
    query: AnalyticsQueryDto,
    allowLimit = false,
  ): SalesAnalyticsFilter {
    const businessId = this.authorization.resolveBusinessId(user);
    const context = this.authorization.requireAuthorization(user);
    const allowed = [
      'period',
      'date',
      'from',
      'to',
      ...(allowLimit ? ['limit'] : []),
    ];
    if (Object.keys(query).some((key) => !allowed.includes(key))) {
      throw new BadRequestException('Unsupported analytics query parameter');
    }
    return {
      businessId,
      allowedBranchIds: context.branchIds,
      ...resolveCalendarRange(
        query,
        this.config.get<string>('TZ') ||
          Intl.DateTimeFormat().resolvedOptions().timeZone,
      ),
    };
  }
}
