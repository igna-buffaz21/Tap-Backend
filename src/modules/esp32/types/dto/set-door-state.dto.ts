import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

export class SetDoorStateDto {
  @ApiProperty({ enum: ['open', 'closed'], example: 'open' })
  @IsIn(['open', 'closed'])
  state!: 'open' | 'closed';
}
