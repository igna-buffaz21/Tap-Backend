import { ApiProperty } from '@nestjs/swagger';

export class CreateMercadoPagoOrderDto {
  @ApiProperty({
    example: '1000.00',
    description: 'Importe en ARS como string decimal, con hasta dos decimales.',
  })
  amount!: string;

  @ApiProperty({ example: 'Compra de prueba TAP', maxLength: 150 })
  description!: string;
}
