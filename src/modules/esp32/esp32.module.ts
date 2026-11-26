import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { ProductIdentificationsModule } from '../product-identifications/product-identifications.module';
import { Esp32Controller } from './esp32.controller';
import { Cm2000Service } from './services/cm2000.service';
import { DoorService } from './services/door.service';
import { SerialService } from './services/serial.service';
import { SensorService } from './services/sensor.service';
import { MercadoPagoModule } from '../mercadopago/mercadopago.module';

@Module({
  providers: [Cm2000Service, DoorService, SerialService, SensorService],
  exports: [Cm2000Service, DoorService, SerialService, SensorService],
})
export class Esp32Module {
  // Console scripts use the hardware module without HTTP or database dependencies.
  static forApi(): DynamicModule {
    return {
      module: Esp32Module,
      imports: [ProductIdentificationsModule, MercadoPagoModule],
      controllers: [Esp32Controller],
    };
  }
}
