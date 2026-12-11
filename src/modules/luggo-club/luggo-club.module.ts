import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LuggoClubService } from './luggo-club.service';

@Module({
  imports: [ConfigModule],
  providers: [LuggoClubService],
  exports: [LuggoClubService],
})
export class LuggoClubModule {}
