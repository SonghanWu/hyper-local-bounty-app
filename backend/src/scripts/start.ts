import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { RedisService } from '../redis/redis.service';

/** Redis is retried for ever, and whoever typed the command would wait as long. */
const START_WAIT_MS = 30_000;

/** The server without its port. With its live messages, so open screens and logins on the running servers change too. */
export async function startForScript() {
  const giveUp = setTimeout(() => {
    console.error('Could not start: is Redis or the database unreachable? Nothing was changed.');
    process.exit(1);
  }, START_WAIT_MS);
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn'] });
  configureApp(app);
  await app.init();
  await app.get(RedisService).connected;
  clearTimeout(giveUp);
  return app;
}
