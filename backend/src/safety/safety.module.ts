import { RedisModule } from '../redis/redis.module';
import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Report } from './report.entity';
import { UserBlock } from './user-block.entity';
import { SafetyService } from './safety.service';
import { SafetyController } from './safety.controller';

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([Report, UserBlock]), RedisModule],
  controllers: [SafetyController],
  providers: [SafetyService],
  exports: [SafetyService],
})
export class SafetyModule {}
