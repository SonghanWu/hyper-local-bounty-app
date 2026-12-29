import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, RedisClientOptions, RedisClientType } from 'redis';

export const redisOptions = (config: ConfigService): RedisClientOptions => ({
  socket: {
    host: config.get<string>('REDIS_HOST', 'localhost'),
    port: config.get<number>('REDIS_PORT', 6379),
    tls: config.get<string>('NODE_ENV') === 'production',
  } as RedisClientOptions['socket'],
});

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private client: RedisClientType;

  constructor(private configService: ConfigService) {}

  async onModuleInit() {
    this.client = createClient({
      ...redisOptions(this.configService),
      // While Redis is away, fail at once instead of leaving people waiting
      disableOfflineQueue: true,
    }) as RedisClientType;

    this.client.on('error', (err) => console.error('Redis Client Error', err));
    await this.client.connect();
    console.log('✅ Redis connected');
  }

  async onModuleDestroy() {
    await this.client.quit();
  }

  getClient(): RedisClientType {
    return this.client;
  }

  /**
   * Update user's location in Redis using GEOADD
   * @param userId User ID
   * @param longitude Longitude
   * @param latitude Latitude
   */
  async updateUserLocation(
    userId: string,
    longitude: number,
    latitude: number,
  ): Promise<void> {
    const key = 'users:locations';
    await this.client.geoAdd(key, {
      longitude,
      latitude,
      member: userId,
    });

    // Set TTL marker - expires in 5 minutes (300 seconds)
    // If user doesn't update location for 5 minutes, they're considered offline
    const ttlKey = `user:${userId}:location_active`;
    await this.client.setEx(ttlKey, 300, '1');
  }

  /**
   * Remove user's location from Redis
   * @param userId User ID
   */
  async removeUserLocation(userId: string): Promise<void> {
    const key = 'users:locations';
    await this.client.zRem(key, userId);

    // Also remove TTL marker
    const ttlKey = `user:${userId}:location_active`;
    await this.client.del(ttlKey);
  }
}
