import type { SalesListQuery } from './types/sales.types';
import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { User } from '../users/entities/user.entity';
import { CreateSaleDto } from './dto/create-sale.dto';
import { SalesService } from './sales.service';
import { MercadoPagoService } from '../mercadopago/mercadopago.service';
import { TestCheckoutDto } from './types/dto/test-checkout.dto';

@ApiTags('sales')
@ApiBearerAuth()
@ApiQuery({
  name: 'businessId',
  required: false,
  description:
    'Opcional. Debe coincidir con el negocio del usuario autenticado.',
})
@Controller('sales')
export class SalesController {
  constructor(
    private readonly salesService: SalesService,
    private readonly mercadoPago: MercadoPagoService,
  ) {}

  @Post('test')
  @ApiOperation({
    summary: 'Simular una compra sin ESP32 ni RFID',
    description:
      'Obtiene precios de la base de datos, guarda la venta OPEN y el pago PENDING y crea una orden QR real de Mercado Pago. No ejecuta acciones de hardware.',
  })
  @ApiBody({ type: TestCheckoutDto })
  @ApiHeader({
    name: 'X-Idempotency-Key',
    required: true,
    description: 'UUID estable para reintentar la misma compra sin duplicarla.',
  })
  testCheckout(
    @Body() dto: TestCheckoutDto,
    @CurrentUser() currentUser: User,
    @Headers('x-idempotency-key') key: unknown,
  ) {
    return this.mercadoPago.createTestCheckout(currentUser, dto, key);
  }

  @Post()
  @ApiOperation({
    summary: 'Crear venta',
    description:
      'Registra la venta como COMPLETED y calcula los importes desde sus líneas. Con payment registra el cobro total y su ingreso de caja en la misma transacción.',
  })
  @ApiBody({ type: CreateSaleDto })
  create(
    @Body() createSaleDto: CreateSaleDto,
    @CurrentUser() currentUser: User,
    @Query('businessId') businessId?: string,
  ) {
    return this.salesService.createForBusiness(
      createSaleDto,
      currentUser,
      businessId,
    );
  }

  @Get()
  @ApiOperation({
    summary: 'Listar ventas',
    description:
      'Devuelve { data, pagination: { page, limit, total, totalPages } } con las cabeceras de venta. Orden predeterminado: más recientes primero. Filtros combinables; fechas sobre created_at con la misma zona horaria y períodos de estadísticas (semana de lunes a domingo). Cada venta incluye created_by (ID del usuario) y created_by_user_name (nombre, o null si no hay un usuario asociado dentro del alcance permitido).',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    example: 1,
    description: 'Página (por defecto 1).',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    example: 10,
    description: 'Ventas por página (por defecto 10, máximo 100).',
  })
  @ApiQuery({
    name: 'period',
    required: false,
    enum: ['day', 'week', 'month', 'custom'],
    description:
      'Opcional. Sin fechas se conserva todo el historial; con date y sin period se usa month.',
  })
  @ApiQuery({
    name: 'date',
    required: false,
    description: 'Fecha local YYYY-MM-DD; por defecto hoy.',
  })
  @ApiQuery({
    name: 'from',
    required: false,
    description: 'Inicio inclusivo YYYY-MM-DD; requiere period=custom.',
  })
  @ApiQuery({
    name: 'to',
    required: false,
    description: 'Fin inclusivo YYYY-MM-DD; requiere period=custom.',
  })
  @ApiQuery({
    name: 'minAmount',
    required: false,
    type: Number,
    description: 'Monto total mínimo inclusivo.',
  })
  @ApiQuery({
    name: 'maxAmount',
    required: false,
    type: Number,
    description: 'Monto total máximo inclusivo.',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['OPEN', 'COMPLETED', 'CANCELLED'],
  })
  @ApiQuery({
    name: 'branchId',
    required: false,
    type: Number,
    description: 'Sucursal perteneciente al negocio autenticado.',
  })
  @ApiQuery({
    name: 'sortBy',
    required: false,
    enum: ['created_at', 'total_amount'],
    description: 'Por defecto created_at.',
  })
  @ApiQuery({
    name: 'order',
    required: false,
    enum: ['asc', 'desc'],
    description: 'Por defecto desc.',
  })
  findAll(
    @CurrentUser() currentUser: User,
    @Query('businessId') businessId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query() filters: SalesListQuery = {},
  ) {
    return this.salesService.findAllForBusiness(
      currentUser,
      businessId,
      page,
      limit,
      filters,
    );
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Obtener venta por id',
    description:
      'Devuelve la venta con sus items (product_id y product_name), customer_id y customer_name (null cuando no hay cliente o nombre disponible). Incluye cart_detected_at, accredited_at y duration_seconds: diferencia en segundos entre acreditación y detección del carrito; null si falta alguna fecha o el intervalo es negativo.',
  })
  @ApiParam({ name: 'id', example: 1 })
  findOne(
    @Param('id') id: string,
    @CurrentUser() currentUser: User,
    @Query('businessId') businessId?: string,
  ) {
    return this.salesService.findOneForBusiness(+id, currentUser, businessId);
  }

  @Post(':id/cancel')
  @ApiOperation({ summary: 'Anular venta' })
  @ApiParam({ name: 'id', example: 1 })
  cancel(
    @Param('id') id: string,
    @CurrentUser() currentUser: User,
    @Query('businessId') businessId?: string,
  ) {
    return this.salesService.cancelForBusiness(+id, currentUser, businessId);
  }

  @Get(':saleId/loyalty')
  @ApiOperation({
    summary: 'Consultar el estado de fidelización de una venta pagada',
    description:
      'Consulta Luggo Club por external_reference usando el ID de la venta. No crea solicitudes ni modifica ventas, pagos o clientes.',
  })
  @ApiParam({ name: 'saleId', example: 1 })
  getLoyalty(
    @Param('saleId') saleId: string,
    @CurrentUser() currentUser: User,
    @Query('businessId') businessId?: string,
  ) {
    return this.salesService.getLoyaltyForBusiness(
      saleId,
      currentUser,
      businessId,
    );
  }

  @Post(':saleId/loyalty/sync')
  @ApiOperation({
    summary: 'Sincronizar el cliente de una acreditación completada',
    description:
      'Vuelve a consultar Luggo Club y sincroniza el cliente y su vínculo con la venta pagada en una transacción. Rechaza ventas vinculadas a otro cliente.',
  })
  @ApiParam({ name: 'saleId', example: 1 })
  syncLoyalty(
    @Param('saleId') saleId: string,
    @CurrentUser() currentUser: User,
    @Query('businessId') businessId?: string,
  ) {
    return this.salesService.syncLoyaltyForBusiness(
      saleId,
      currentUser,
      businessId,
    );
  }

  @Post(':saleId/loyalty')
  @ApiOperation({
    summary: 'Solicitar QR de fidelización para una venta pagada',
    description:
      'Consulta el importe en la base de datos y solicita el QR a Luggo Club. No admite datos en el body ni modifica la venta o sus pagos.',
  })
  @ApiParam({ name: 'saleId', example: 1 })
  requestLoyalty(
    @Param('saleId') saleId: string,
    @CurrentUser() currentUser: User,
    @Body() body: unknown,
    @Query('businessId') businessId?: string,
  ) {
    return this.salesService.requestLoyaltyForBusiness(
      saleId,
      currentUser,
      businessId,
      body,
    );
  }
}
