import { forwardRef, Module } from '@nestjs/common';
import { SaleItemsModule } from '../sale-items/sale-items.module';
import { StockMovementsModule } from '../stock-movements/stock-movements.module';
import { SalesController } from './sales.controller';
import { SalesRepository } from './sales.repository';
import { SalesService } from './sales.service';
import { LuggoClubModule } from '../luggo-club/luggo-club.module';
import { MercadoPagoModule } from '../mercadopago/mercadopago.module';

@Module({
  imports: [
    SaleItemsModule,
    StockMovementsModule,
    LuggoClubModule,
    forwardRef(() => MercadoPagoModule),
  ],
  controllers: [SalesController],
  providers: [SalesService, SalesRepository],
  exports: [SalesService],
})
export class SalesModule {}
