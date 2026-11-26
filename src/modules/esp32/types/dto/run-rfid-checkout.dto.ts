import { ApiProperty } from '@nestjs/swagger';

export class RunRfidCheckoutDto {
  @ApiProperty({
    example: 2,
    description: 'Sucursal de TAP donde se registra la compra.',
  })
  branch_id!: number;
}
