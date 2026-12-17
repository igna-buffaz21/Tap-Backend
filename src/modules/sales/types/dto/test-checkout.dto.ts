import { ApiProperty } from '@nestjs/swagger';
import { CreateSaleItemDto } from '../../dto/create-sale.dto';

export class TestCheckoutDto {
  @ApiProperty({ example: 2 })
  branch_id!: number;

  @ApiProperty({ type: [CreateSaleItemDto], minItems: 1 })
  items!: CreateSaleItemDto[];
}
