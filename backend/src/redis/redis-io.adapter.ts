import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { createClient } from 'redis';
import { atMost } from '../common/at-most';
import { redisOptions } from './redis.service';

/**
 * The Socket.IO adapter doesn't wait for these, and an unhandled error would stop
 * the server. Without Redis, people on this server still get their messages.
 */
function logFailures(client: any) {
  for (const command of ['publish', 'subscribe', 'pSubscribe', 'unsubscribe', 'pUnsubscribe']) {
    const run = client[command].bind(client);
    client[command] = (...args: unknown[]) =>
      run(...args).catch((error: Error) => console.error(`Live messages: ${command} failed:`, error.message));
  }
}

/**
 * Live messages and disconnects reach people on every server, not only on the
 * one where something happened. During a deploy there are always two.
 */
export class RedisIoAdapter extends IoAdapter {
  private readonly publisher: ReturnType<typeof createClient>;
  private readonly subscriber: ReturnType<typeof createClient>;

  constructor(app: INestApplication) {
    super(app);
    const connect = () => {
      const client = createClient(redisOptions(app.get(ConfigService)));
      client.on('error', (error) => console.error('Live message Redis error:', error.message));
      logFailures(client);
      client.connect().catch((error) => console.error('Live messages have no Redis:', error.message));
      return client;
    };
    this.publisher = connect();
    this.subscriber = connect();
  }

  createIOServer(port: number, options?: any) {
    const server = super.createIOServer(port, options);
    server.adapter(createAdapter(this.publisher, this.subscriber));
    return server;
  }

  async dispose() {
    // A dead connection never gives the answer this waits for
    await atMost(2000, Promise.all([this.publisher, this.subscriber].map((client) => client.quit().catch(() => undefined))));
  }
}
