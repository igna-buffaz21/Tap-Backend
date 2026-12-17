import { forwardRef, Module } from '@nestjs/common';
import { MercadoPagoController } from './mercadopago.controller';
import { MercadoPagoRepository } from './mercadopago.repository';
import { MercadoPagoService } from './mercadopago.service';
import { SalesModule } from '../sales/sales.module';
import { PaymentsModule } from '../payments/payments.module';

@Module({
  imports: [forwardRef(() => SalesModule), forwardRef(() => PaymentsModule)],
  controllers: [MercadoPagoController],
  providers: [MercadoPagoService, MercadoPagoRepository],
  exports: [MercadoPagoService],
})
export class MercadoPagoModule {}
