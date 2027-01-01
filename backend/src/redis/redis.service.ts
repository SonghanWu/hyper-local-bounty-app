import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { atMost } from '../common/at-most';
import { createClient, RedisClientOptions, RedisClientType } from 'redis';

export const redisOptions = (config: ConfigService): RedisClientOptions => ({
  socket: {
    host: config.get<string>('REDIS_HOST', 'localhost'),
    port: config.get<number>('REDIS_PORT', 6379),
    tls: config.get<string>('NODE_ENV') === 'production',
  } as RedisClientOptions['socket'],
});

/** Gigs, logins and payments work without Redis, so a server that starts during an outage must serve them. */
const START_WAIT_MS = 5000;

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  private client: RedisClientType;
  /** Retried until it is there. */
  connected: Promise<unknown>;

  constructor(private configService: ConfigService) {}

  async onModuleInit() {
    this.client = createClient({
      ...redisOptions(this.configService),
      // While Redis is away, fail at once instead of leaving people waiting
      disableOfflineQueue: true,
    }) as RedisClientType;

    this.client.on('error', (err) => console.error('Redis Client Error', err));
    this.connected = this.client
      .connect()
      // Everyone's position used to be kept here as well, and nothing read it
      .then(() => this.client.del('users:locations'))
      .then(() => console.log('✅ Redis connected'));
    const notYet = (error: Error) => console.error('Redis is not ready:', error.message);
    await atMost(START_WAIT_MS, this.connected, notYet).catch(notYet);
  }

  // Not before: requests still being answered and last messages need it
  async onApplicationShutdown() {
    // It waits for an answer, which a dead connection never gives
    await atMost(2000, this.client.quit());
  }

  getClient(): RedisClientType {
    return this.client;
  }
}
