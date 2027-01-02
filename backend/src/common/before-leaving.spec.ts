import { allTold, beforeLeaving } from './before-leaving';

const after = (ms: number, act: () => void) => new Promise<void>((resolve) => setTimeout(() => { act(); resolve(); }, ms));

describe('What must get out before the server leaves', () => {
  it('is waited for, with what it starts meanwhile, and also if a part fails', async () => {
    const out: string[] = [];
    void beforeLeaving(after(20, () => {
      out.push('mail');
      void beforeLeaving(after(20, () => void out.push('push')));
    }));
    beforeLeaving(after(5, () => undefined).then(() => { throw new Error('no such address'); })).catch(() => undefined);
    await allTold(2_000);
    expect(out).toEqual(['mail', 'push']);
  });

  it('is not waited for longer than there is time', async () => {
    let end = () => {};
    const stuck = beforeLeaving(new Promise<void>((resolve) => { end = resolve; }));
    const start = Date.now();
    await allTold(50);
    expect(Date.now() - start).toBeLessThan(1_000);
    end();
    await stuck;
  });

  it('is nothing when all is said: leaves at once', async () => {
    const start = Date.now();
    await allTold(5_000);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('gives the work back with its answer or its error', async () => {
    await expect(beforeLeaving(Promise.resolve(7))).resolves.toBe(7);
    await expect(beforeLeaving(Promise.reject(new Error('no')))).rejects.toThrow('no');
  });
});
