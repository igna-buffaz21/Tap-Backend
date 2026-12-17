import { ApiPropertyOptional } from '@nestjs/swagger';

export class AnalyticsQueryDto {
  @ApiPropertyOptional({
    enum: ['day', 'week', 'month', 'custom'],
    default: 'month',
  })
  period?: string;

  @ApiPropertyOptional({
    example: '2026-12-16',
    description: 'Fecha local YYYY-MM-DD; por defecto, hoy.',
  })
  date?: string;

  @ApiPropertyOptional({
    example: '2026-12-01',
    description: 'Obligatorio con custom; inclusivo.',
  })
  from?: string;

  @ApiPropertyOptional({
    example: '2026-12-16',
    description: 'Obligatorio con custom; inclusivo.',
  })
  to?: string;
}

export class AnalyticsTopProductsQueryDto extends AnalyticsQueryDto {
  @ApiPropertyOptional({ default: 10, minimum: 1, maximum: 100 })
  limit?: string;
}
