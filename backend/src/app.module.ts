import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './config/database.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { RedisModule } from './redis/redis.module';
import { LocationModule } from './location/location.module';
import { OrdersModule } from './orders/orders.module';
import { WalletModule } from './wallet/wallet.module';
import { ChatModule } from './chat/chat.module';
import { ModerationModule } from './moderation/moderation.module';
import { SafetyModule } from './safety/safety.module';
import { MailModule } from './mail/mail.module';
import { AgentsModule } from './agents/agents.module';
import { PaymentsModule } from './payments/payments.module';

// Times are stored without a zone, so every server has to mean the same one
process.env.TZ = 'UTC';

@Module({
  imports: [
    // Load environment variables
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    // Database connection
    DatabaseModule,
    // Redis connection
    RedisModule,
    // Auth & Users
    AuthModule,
    UsersModule,
    // Location services
    LocationModule,
    // Orders
    OrdersModule,
    // Wallet
    WalletModule,
    // Chat
    ChatModule,
    // Trust & safety (content filter, reports, blocks)
    ModerationModule,
    MailModule,
    PaymentsModule,
    SafetyModule,
    // AI agents that draft gigs for their owner (off unless AGENT_API=on)
    AgentsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
