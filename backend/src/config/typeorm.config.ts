import { DataSource, DataSourceOptions } from 'typeorm';

export const typeOrmConfig: DataSourceOptions = {
  type: 'postgres',
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT, 10) || 5432,
  username: process.env.DB_USERNAME || 'bounty_user',
  password: process.env.DB_PASSWORD || 'bounty_password',
  database: process.env.DB_DATABASE || 'bounty_db',
  entities: [__dirname + '/../**/*.entity{.ts,.js}'],
  migrations: [__dirname + '/../migrations/*{.ts,.js}'],
  synchronize: false,
  // While a migration waits for a table, everyone else waits behind it: better to fail the deploy, which can run again
  extra: { options: '-c TimeZone=UTC -c lock_timeout=15000' },
  logging: process.env.NODE_ENV === 'development',
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
};

const dataSource = new DataSource(typeOrmConfig);
export default dataSource;
