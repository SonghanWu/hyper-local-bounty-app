import { Client } from 'pg';
import { E2E_DATABASE } from './env';

/** Recreates the test database and builds it with the real migrations. */
export default async function globalSetup() {
  const host = process.env.DB_HOST || 'localhost';
  if (!['localhost', '127.0.0.1', 'postgres'].includes(host)) {
    throw new Error(`Refusing to recreate a test database on ${host}`);
  }
  const client = new Client({
    host,
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USERNAME || 'bounty_user',
    password: process.env.DB_PASSWORD || 'bounty_password',
    database: 'postgres',
  });
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS "${E2E_DATABASE}" WITH (FORCE)`);
  await client.query(`CREATE DATABASE "${E2E_DATABASE}"`);
  await client.end();

  const { default: dataSource } = await import('../src/config/typeorm.config');
  await dataSource.initialize();
  await dataSource.runMigrations();
  await dataSource.destroy();
}
