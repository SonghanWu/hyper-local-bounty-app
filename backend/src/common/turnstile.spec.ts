import { Turnstile } from './turnstile';

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** Work that lasts until it is told to end. */
function shift(turnstile: Turnstile) {
  const at = { started: false, end: () => undefined as void, fail: () => undefined as void };
  const over = turnstile.run(() => new Promise<void>((resolve, reject) => {
    at.started = true;
    at.end = resolve;
    at.fail = () => reject(new Error('Stripe is down'));
  }));
  return Object.assign(at, { over });
}

describe('Turnstile', () => {
  it('lets so many in at once, and the next one in order when one is done', async () => {
    const turnstile = new Turnstile(2);
    const [a, b, c, d] = Array.from({ length: 4 }, () => shift(turnstile));
    await turn();
    expect([a, b, c, d].map((s) => s.started)).toEqual([true, true, false, false]);
    b.end();
    await b.over;
    await turn();
    expect([c, d].map((s) => s.started)).toEqual([true, false]);
    [a, c].forEach((s) => s.end());
    await turn();
    expect(d.started).toBe(true);
    d.end();
    await Promise.all([a, c, d].map((s) => s.over));
  });

  it('work that fails makes room too', async () => {
    const turnstile = new Turnstile(1);
    const first = shift(turnstile);
    const second = shift(turnstile);
    await turn();
    first.fail();
    await expect(first.over).rejects.toThrow('Stripe is down');
    await turn();
    expect(second.started).toBe(true);
    second.end();
    await second.over;
  });

  it('whoever waits too long is sent away, without taking the place of the one behind', async () => {
    const turnstile = new Turnstile(1, 40);
    const first = shift(turnstile);
    const impatient = shift(turnstile);
    await expect(impatient.over).rejects.toThrow('PinGig is busy right now. Try again in a minute.');
    const late = shift(turnstile);
    first.end();
    await first.over;
    await turn();
    expect(impatient.started).toBe(false);
    expect(late.started).toBe(true);
    late.end();
    await late.over;
    // The place is free again, once
    const [again, tooMany] = [shift(turnstile), shift(turnstile)];
    await turn();
    expect([again.started, tooMany.started]).toEqual([true, false]);
    again.end();
    await turn();
    tooMany.end();
    await Promise.all([again.over, tooMany.over]);
  });
});
