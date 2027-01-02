import { BadRequestException } from '@nestjs/common';
import { surely } from './surely';

/** A database whose connection breaks as it commits, and what it says afterwards about that transaction. */
function breaking(...statuses: Array<string | null | Error>) {
  const asked: unknown[] = [];
  const manager = { query: async () => [{ id: '42' }] };
  return {
    asked,
    transaction: async (run: (m: any) => Promise<unknown>) => {
      await run(manager);
      throw new Error('Connection terminated');
    },
    query: async (_: string, [id]: unknown[]) => {
      asked.push(id);
      const status = statuses.shift() ?? null;
      if (status instanceof Error) throw status;
      return [{ status }];
    },
  } as any;
}

describe('surely', () => {
  it('saved before the connection broke: that is an answer, not an error', async () => {
    const database = breaking('committed');
    await expect(surely(database, async () => 'paid')).resolves.toBe('paid');
    expect(database.asked).toEqual(['42']);
  });

  it('asks again while the database is away or still busy with it', async () => {
    const database = breaking(new Error('ECONNREFUSED'), 'in progress', 'committed');
    await expect(surely(database, async () => 'paid')).resolves.toBe('paid');
  });

  it('not saved: fails at once, so that it is tried again', async () => {
    const database = breaking('aborted', 'committed');
    await expect(surely(database, async () => 'paid')).rejects.toThrow('Connection terminated');
    expect(database.asked).toHaveLength(1);
  });

  it('nobody knows: fails, rather than claim that it worked', async () => {
    await expect(surely(breaking(null, null, null), async () => 'paid')).rejects.toThrow('Connection terminated');
  });

  it('a refusal from the work itself is passed on without asking', async () => {
    const database = breaking('committed');
    await expect(surely(database, async () => { throw new BadRequestException('Already paid'); })).rejects.toThrow('Already paid');
    expect(database.asked).toEqual([]);
  });
});
