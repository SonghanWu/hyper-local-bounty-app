import { atMost } from './at-most';

const inMs = <T>(ms: number, act: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => {
  try { resolve(act()); } catch (error) { reject(error); }
}, ms));
const broken = () => { throw new Error('mail is down'); };

describe('atMost', () => {
  it('waits for quick work', async () => {
    let done = false;
    await atMost(1_000, inMs(10, () => { done = true; }));
    expect(done).toBe(true);
  });

  it('tells the caller about work that fails in time, and nobody else', async () => {
    const late = jest.fn();
    await expect(atMost(1_000, inMs(10, broken), late)).rejects.toThrow('mail is down');
    expect(late).not.toHaveBeenCalled();
  });

  it('stops waiting for slow work, which goes on', async () => {
    let done = false;
    const work = inMs(100, () => { done = true; });
    await atMost(10, work);
    expect(done).toBe(false);
    await work;
    expect(done).toBe(true);
  });

  it('reports work that fails after nobody waits any more', async () => {
    const late = jest.fn();
    const work = inMs(60, broken);
    await atMost(10, work, late);
    expect(late).not.toHaveBeenCalled();
    await work.catch(() => undefined);
    await inMs(5, () => undefined);
    expect(late).toHaveBeenCalledWith(expect.objectContaining({ message: 'mail is down' }));
  });
});
