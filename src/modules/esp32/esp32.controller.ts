import {
  Controller,
  Body,
  Headers,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Sse,
  ValidationPipe,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import type { Observable } from 'rxjs';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiHeader,
  ApiBody,
  ApiBadRequestResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { User } from '../users/entities/user.entity';
import { ProductIdentificationsService } from '../product-identifications/product-identifications.service';
import { Cm2000Service } from './services/cm2000.service';
import { MercadoPagoService } from '../mercadopago/mercadopago.service';
import { RunRfidCheckoutDto } from './types/dto/run-rfid-checkout.dto';
import { SetDoorStateDto } from './types/dto/set-door-state.dto';
import type { SensorStatus, SingleTagReadResult } from './types/esp32.types';

@ApiTags('esp32')
@ApiBearerAuth()
@Controller('esp32')
export class Esp32Controller {
  constructor(
    private readonly reader: Cm2000Service,
    private readonly productIdentifications: ProductIdentificationsService,
    private readonly mercadoPago: MercadoPagoService,
  ) {}

  @Post('door')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Abrir o cerrar manualmente la puerta',
    description:
      'Usa el único ESP32 conectado por USB, sin IDs de negocio, sucursal o dispositivo. Requiere autenticación, espera el ACK del ESP32 y rechaza operaciones durante lecturas o compras en curso. El ACK confirma la orden, no la posición física de la puerta.',
  })
  @ApiBody({ type: SetDoorStateDto })
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: ['door'],
      properties: { door: { type: 'string', enum: ['open', 'closed'] } },
    },
  })
  @ApiBadRequestResponse({ description: 'state debe ser open o closed.' })
  @ApiConflictResponse({
    description: 'El dispositivo está ocupado o hay una compra en curso.',
  })
  @ApiServiceUnavailableResponse({
    description:
      'No se pudo conectar al dispositivo o no se recibió su confirmación.',
  })
  setDoorState(
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
    dto: SetDoorStateDto,
  ) {
    return this.reader.setDoorState(dto.state);
  }

  @Get('sensor')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Consultar el sensor para iniciar el flujo automáticamente',
    description:
      'Consulta puntual del sensor. Para recibir cambios en tiempo real usar GET /esp32/sensor/events. confirmed indica una detección continua de al menos 1 segundo. ready indica que hay una detección confirmada sin procesar y el lector está libre. No mueve la puerta.',
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: ['detected', 'confirmed', 'ready', 'busy'],
      properties: {
        detected: { type: 'boolean', nullable: true },
        confirmed: { type: 'boolean' },
        ready: { type: 'boolean' },
        busy: { type: 'boolean' },
      },
    },
  })
  @ApiServiceUnavailableResponse({
    description: 'No se pudo conectar con el ESP32.',
  })
  getSensorStatus(): Promise<SensorStatus> {
    return this.reader.getSensorStatus();
  }

  @Sse('sensor/events')
  @Header('Cache-Control', 'no-cache, no-transform')
  @Header('X-Accel-Buffering', 'no')
  @ApiOperation({
    summary: 'Recibir el sensor y el progreso del flujo por SSE',
    description:
      'Requiere Bearer token. Emite sensor con el estado actual al conectar y al cambiar, incluida la confirmación de 1 segundo; flow con stage; heartbeat cada 15 segundos; hardwareError y cierre del stream si falla el hardware. Iniciar POST /esp32/run-flow cuando sensor.ready sea true. Reconectar ante un cierre; la reconexión entrega el estado actual, sin reproducir eventos anteriores. Cerrar el stream no cancela un flujo iniciado por POST.',
  })
  @ApiOkResponse({
    description:
      'Stream SSE con eventos sensor, flow, heartbeat y hardwareError.',
    content: { 'text/event-stream': { schema: { type: 'string' } } },
  })
  sensorEvents(): Observable<MessageEvent> {
    return this.reader.observeSensor();
  }

  @Post('run-flow')
  @ApiBody({ type: RunRfidCheckoutDto })
  @ApiHeader({
    name: 'X-Idempotency-Key',
    required: true,
    description: 'UUID estable por compra RFID. Reutilizar al reintentar.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Ejecutar el flujo de puerta y lectura RFID',
    description:
      'Requiere branch_id y X-Idempotency-Key. Ejecuta la lectura RFID y valida todos los productos del negocio. Guarda una venta OPEN y pago PENDING, crea la orden QR y devuelve payment_order.qr_data para renderizar en el frontend. La puerta queda cerrada al terminar la lectura; la acreditación completa venta, pago y stock de forma transaccional y luego abre la puerta. Ante error se cancela el flujo, se intenta abrir y se informa por SSE sensor/events. Repetir la misma clave recupera el checkout existente sin volver a mover la puerta.',
  })
  @ApiOkResponse({
    description: 'Flujo finalizado y apertura final confirmada por ACK.',
    schema: {
      type: 'object',
      required: ['products', 'total', 'door', 'payment_order'],
      properties: {
        products: {
          type: 'array',
          items: {
            type: 'object',
            required: ['epc', 'product'],
            properties: {
              epc: { type: 'string', example: 'CAFE00000001000000000002' },
              product: {
                type: 'object',
                nullable: true,
                additionalProperties: true,
                description:
                  'Información completa del producto asociado a RFID_UHF 00000001 en el negocio autenticado.',
              },
            },
          },
        },
        total: { type: 'integer', example: 1 },
        door: { type: 'string', enum: ['open', 'closed'] },
        payment_order: {
          type: 'object',
          additionalProperties: true,
          description:
            'Orden local de Mercado Pago con qr_data y checkout.success. Consultar GET /mercadopago/orders/:id hasta confirmar el resultado.',
        },
      },
    },
  })
  @ApiConflictResponse({
    description: 'El lector está ocupado o no hay una nueva detección estable.',
  })
  @ApiServiceUnavailableResponse({
    description:
      'No se pudo completar el flujo o confirmar una operación del hardware.',
  })
  runFlow(
    @CurrentUser() currentUser: User,
    @Body() dto?: RunRfidCheckoutDto,
    @Headers('x-idempotency-key') key?: unknown,
  ) {
    return this.reader.runCheckout(currentUser, key, () =>
      this.mercadoPago.createRfidCheckout(
        currentUser,
        dto?.branch_id,
        key,
        () =>
          this.productIdentifications.resolveRfidFlowForBusiness(
            currentUser,
            () =>
              this.reader.runFlow(undefined, {
                sensorTriggered: true,
                checkoutKey:
                  typeof key === 'string' ? key.toLowerCase() : undefined,
              }),
          ),
      ),
    );
  }

  @Post('read-tag')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Leer una única etiqueta RFID durante 5 segundos' })
  @ApiOkResponse({
    description:
      'Devuelve la etiqueta si se detectó exactamente un EPC distinto; con cero o varios, found es false y tag es null.',
    schema: {
      type: 'object',
      required: ['found', 'tag'],
      properties: {
        found: { type: 'boolean' },
        tag: {
          type: 'object',
          nullable: true,
          required: ['epc', 'antenna', 'rssiRaw'],
          properties: {
            epc: { type: 'string', example: 'E2000017221101441890ABCD' },
            antenna: { type: 'integer', example: 4 },
            rssiRaw: { type: 'integer', example: 100 },
          },
        },
      },
    },
  })
  @ApiConflictResponse({ description: 'El lector RFID está ocupado.' })
  @ApiServiceUnavailableResponse({
    description: 'No se pudo conectar, abrir la puerta o completar la lectura.',
  })
  readTag(): Promise<SingleTagReadResult> {
    return this.reader.readSingleTag();
  }
}
