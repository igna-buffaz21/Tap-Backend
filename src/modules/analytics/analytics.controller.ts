import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { User } from '../users/entities/user.entity';
import { AnalyticsService } from './analytics.service';
import {
  AnalyticsQueryDto,
  AnalyticsTopProductsQueryDto,
} from './types/dto/analytics-query.dto';

@ApiTags('analytics')
@ApiBearerAuth()
@Controller('analytics')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get('overview')
  @ApiOperation({
    summary:
      'KPIs de ventas acreditadas; gross_profit es null sin costos históricos',
  })
  overview(@CurrentUser() user: User, @Query() query: AnalyticsQueryDto) {
    return this.analytics.overview(user, query);
  }

  @Get('revenue')
  @ApiOperation({
    summary: 'Evolución de facturación, con intervalos vacíos en cero',
  })
  revenue(@CurrentUser() user: User, @Query() query: AnalyticsQueryDto) {
    return this.analytics.revenue(user, query);
  }

  @Get('top-products')
  @ApiOperation({
    summary: 'Productos más vendidos, con ingresos después de descuentos',
  })
  topProducts(
    @CurrentUser() user: User,
    @Query() query: AnalyticsTopProductsQueryDto,
  ) {
    return this.analytics.topProducts(user, query);
  }

  @Get('sales-by-hour')
  @ApiOperation({
    summary:
      'Cantidad de ventas según hora local de acreditación; siempre 24 horas',
  })
  salesByHour(@CurrentUser() user: User, @Query() query: AnalyticsQueryDto) {
    return this.analytics.salesByHour(user, query);
  }

  @Get('checkout-time')
  @ApiOperation({
    summary:
      'Estadísticas y evolución del tiempo desde detección hasta acreditación',
  })
  checkoutTime(@CurrentUser() user: User, @Query() query: AnalyticsQueryDto) {
    return this.analytics.checkoutTime(user, query);
  }
}
