import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatModule } from '../chat/chat.module';
import { Order } from '../orders/order.entity';
import { OrdersModule } from '../orders/orders.module';
import { RedisModule } from '../redis/redis.module';
import { UsersModule } from '../users/users.module';
import { AgentKey } from './agent-key.entity';
import { AgentGigsController, AgentKeysController } from './agents.controller';
import { AgentsService } from './agents.service';
import { McpController } from './mcp.controller';

@Module({
  imports: [TypeOrmModule.forFeature([AgentKey, Order]), ChatModule, OrdersModule, UsersModule, RedisModule],
  controllers: [AgentKeysController, AgentGigsController, McpController],
  providers: [AgentsService],
})
export class AgentsModule {}
