import { HttpException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

/**
 * A transaction that only fails if nothing was saved. The connection can break
 * after the database has committed, before it says so. Then nobody would be
 * told of the money that moved, as a second try finds it done.
 */
export async function surely<T>(
  dataSource: DataSource,
  work: (manager: EntityManager) => Promise<T>,
  transaction = (run: (manager: EntityManager) => Promise<T>): Promise<T> => dataSource.transaction(run),
): Promise<T> {
  let done: { id: string; result: T } | undefined;
  try {
    return await transaction(async (manager) => {
      const result = await work(manager);
      const [{ id }] = await manager.query('SELECT txid_current() AS id');
      done = { id, result };
      return result;
    });
  } catch (error) {
    if (!done || error instanceof HttpException) throw error;
    // The other connections of the pool usually broke with it
    for (let i = 0; i < 3; i++) {
      const status = await dataSource
        .query('SELECT txid_status($1) AS status', [done.id])
        .then(([row]) => row.status)
        .catch(() => null);
      if (status === 'committed') return done.result;
      if (status === 'aborted') break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw error;
  }
}
