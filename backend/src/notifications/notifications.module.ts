import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RedisModule } from '../redis/redis.module';
import { PushReceiptsService } from './push-receipts.service';
import { NotificationsService } from './notifications.service';
import { User } from '../users/user.entity';

@Module({
  imports: [TypeOrmModule.forFeature([User]), RedisModule],
  providers: [NotificationsService, PushReceiptsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
