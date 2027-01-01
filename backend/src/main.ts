import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';

/** ECS kills the server after 30 seconds. */
const STOP_WAIT_MS = 25_000;

async function ensureDatabaseExists() {
  const client = new Client({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '5432'),
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: 'postgres',
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  });

  await client.connect();
  const result = await client.query(
    `SELECT 1 FROM pg_database WHERE datname = $1`,
    [process.env.DB_DATABASE],
  );
  if (result.rows.length === 0) {
    await client.query(`CREATE DATABASE "${process.env.DB_DATABASE}"`);
    console.log(`Database "${process.env.DB_DATABASE}" created.`);
  }
  await client.end();
}

async function bootstrap() {
  await ensureDatabaseExists();
  // rawBody: Stripe webhook signatures are computed over the exact bytes
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });

  // Get config service
  const configService = app.get(ConfigService);
  const port = configService.get<number>('PORT', 3000);

  configureApp(app);

  // A deploy stops this server: finish what is being paid, then leave. Node does
  // nothing by itself here, because it runs as process 1 in its container.
  process.once('SIGTERM', () => {
    setTimeout(() => process.exit(1), STOP_WAIT_MS).unref();
    // A request under way keeps its connection open after the answer, and with it the process
    const server = app.getHttpServer();
    setInterval(() => server.listening || server.closeIdleConnections(), 250).unref();
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });

  await app.listen(port);
  // Longer than the load balancer keeps an idle connection (60 s), or it sends a
  // request into one that is just being closed here, and the phone gets a 502
  const server = app.getHttpServer();
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  console.log(`🚀 Server is running on: http://localhost:${port}`);
  console.log(`📊 Environment: ${configService.get<string>('NODE_ENV')}`);
}

bootstrap();
