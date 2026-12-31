import { Client } from 'pg';

/** The app gives up after 15 s (chat after 10 s), and its first query should not take all of that. */
const QUERY_WAIT_MS = 8000;
/** The database itself gives up a little earlier, so that nothing is saved after the phone was told it failed. */
const LOCK_WAIT_MS = 7000;
const STATEMENT_MS = 7500;
/** Far longer than Stripe is given within a transaction; ends one whose server is gone. */
const IDLE_IN_TRANSACTION_MS = 120_000;

/**
 * A database that fails over or a network that drops can leave connections open
 * on which nothing answers any more. pg stops waiting by itself after
 * query_timeout, but keeps the connection for the next request, so it is closed here.
 */
export class ImpatientClient extends Client {
  query(...args: any[]): any {
    const result = (super.query as any)(...args);
    result?.catch?.((error: Error) => {
      if (error?.message === 'Query read timeout') (this as any).connection.stream.destroy();
    });
    return result;
  }
}

/** For the pool of the server. Migrations may take longer and have their own connection. */
export const poolOptions = {
  Client: ImpatientClient,
  // Fail a request that can't get a connection instead of leaving it waiting forever
  connectionTimeoutMillis: 10_000,
  query_timeout: QUERY_WAIT_MS,
  keepAlive: true,
  // Times are kept in UTC, as the columns have no time zone, whatever the database is set to
  options: `-c TimeZone=UTC -c lock_timeout=${LOCK_WAIT_MS} -c statement_timeout=${STATEMENT_MS} -c idle_in_transaction_session_timeout=${IDLE_IN_TRANSACTION_MS}`,
};
