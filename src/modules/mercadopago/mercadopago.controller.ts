import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Sse,
  Header,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiTags,
  ApiOkResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { User } from '../users/entities/user.entity';
import { MercadoPagoService } from './mercadopago.service';
import { CreateMercadoPagoOrderDto } from './types/dto/create-mercadopago-order.dto';

@ApiTags('mercadopago')
@Controller('mercadopago')
export class MercadoPagoController {
  constructor(private readonly service: MercadoPagoService) {}

  @Post('orders')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Crear una orden QR independiente' })
  @ApiHeader({
    name: 'X-Idempotency-Key',
    required: true,
    description:
      'UUID estable para todos los reintentos de una misma operación.',
  })
  create(
    @Body() dto: CreateMercadoPagoOrderDto,
    @CurrentUser() user: User,
    @Headers('x-idempotency-key') key: unknown,
  ) {
    return this.service.createOrder(dto, user, key);
  }

  @Get('orders/:id')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Consultar y sincronizar una orden por su UUID local',
  })
  get(@Param('id') id: string, @CurrentUser() user: User) {
    return this.service.getOrder(id, user);
  }

  @Sse('orders/:id/events')
  @Header('Cache-Control', 'no-cache, no-transform')
  @Header('X-Accel-Buffering', 'no')
  @ApiBearerAuth()
  @ApiOkResponse({
    description: 'Stream de eventos payment, heartbeat y paymentError.',
    content: { 'text/event-stream': { schema: { type: 'string' } } },
  })
  @ApiOperation({
    summary: 'Recibir los estados de pago por SSE',
    description:
      'Requiere Bearer y UUID local. Emite payment al conectar y cuando cambia el estado confirmado en BD, heartbeat cada 15 segundos y paymentError antes de cerrar si falla la lectura. La reconexión devuelve el estado actual, sin reproducir eventos anteriores. No consulta Mercado Pago; refleja los commits del webhook, GET o cancelación. Cerrar el stream desde el frontend al terminar la compra.',
  })
  events(@Param('id') id: string, @CurrentUser() user: User) {
    return this.service.observeOrder(id, user);
  }

  @Post('orders/:id/cancel')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cancelar una orden pendiente por su UUID local' })
  cancel(@Param('id') id: string, @CurrentUser() user: User) {
    return this.service.cancelOrder(id, user);
  }

  @Public()
  @Post('webhook')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Recibir notificaciones Order con firma HMAC válida',
  })
  webhook(
    @Body() body: unknown,
    @Query('data.id') dataId: unknown,
    @Headers('x-signature') signature: unknown,
    @Headers('x-request-id') requestId: unknown,
  ) {
    return this.service.handleWebhook(body, dataId, signature, requestId);
  }
}
