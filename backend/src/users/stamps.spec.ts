import { FinishedGig, QUICK_MS, ROLL_MS, stampsFor } from './stamps';

const START = Date.UTC(2027, 0, 1);
const HOUR = 60 * 60 * 1000;
let n = 0;

/** A gig finished `at` ms after the start. */
const gig = (requesterId: string, helperId: string, at = n * HOUR, tookMs = QUICK_MS + 1): FinishedGig => ({
  id: `g${++n}`,
  requesterId,
  helperId,
  createdAt: new Date(START + at - HOUR),
  acceptedAt: new Date(START + at - HOUR + tookMs),
  finishedAt: new Date(START + at),
});
const stamp = (gigs: FinishedGig[], id: string, me = 'me') => stampsFor(gigs, me).find((s) => s.id === id)!;
const earned = (gigs: FinishedGig[], me = 'me') =>
  stampsFor(gigs, me).filter((s) => s.earnedAt).map((s) => s.id);

beforeEach(() => (n = 0));

it('starts with none', () => {
  expect(earned([])).toEqual([]);
  expect(stampsFor([], 'me').every((s) => s.have === 0 && s.orderId === null)).toBe(true);
});

it('gives each side of a gig its own first stamp', () => {
  const gigs = [gig('ann', 'me')];
  expect(earned(gigs)).toEqual(['first-favor']);
  expect(earned(gigs, 'ann')).toEqual(['first-ask']);
});

it('remembers the gig that earned it, not the latest one', () => {
  const gigs = Array.from({ length: 9 }, () => gig('ann', 'me'));
  expect(stamp(gigs, 'first-favor').orderId).toBe('g1');
  expect(stamp(gigs, 'high-five')).toMatchObject({ orderId: 'g5', earnedAt: gigs[4].finishedAt, have: 5 });
  expect(stamp(gigs, 'local-legend')).toMatchObject({ orderId: null, have: 9, need: 25 });
});

it('needs both roles for both sides', () => {
  const gigs = [gig('ann', 'me'), gig('ann', 'me')];
  expect(stamp(gigs, 'both-sides')).toMatchObject({ have: 1, earnedAt: null });
  expect(stamp([...gigs, gig('me', 'ann')], 'both-sides').orderId).toBe('g3');
});

it('means the times it names', () => {
  const how = (id: string) => stamp([], id).how;
  expect([how('quick-start'), QUICK_MS / 60_000]).toEqual([expect.stringContaining('within 10 minutes'), 10]);
  expect([how('on-a-roll'), ROLL_MS / (24 * HOUR)]).toEqual([expect.stringContaining('within 7 days'), 7]);
});

it('counts ten minutes to the millisecond, and only for the helper', () => {
  expect(earned([gig('ann', 'me', 0, QUICK_MS)])).toContain('quick-start');
  expect(earned([gig('ann', 'me', 0, QUICK_MS + 1)])).not.toContain('quick-start');
  expect(earned([gig('me', 'ann', 0, 0)])).not.toContain('quick-start');
  expect(earned([{ ...gig('ann', 'me'), acceptedAt: null as any }])).toEqual(['first-favor']);
});

it('is on a roll with three gigs in any seven days, and keeps the stamp', () => {
  const spread = [0, ROLL_MS / 2, ROLL_MS].map((at) => gig('ann', 'me', at));
  expect(stamp(spread, 'on-a-roll')).toMatchObject({ have: 2, earnedAt: null });
  const close = [0, ROLL_MS / 2, ROLL_MS - 1, 9 * ROLL_MS].map((at) => gig('ann', 'me', at));
  expect(stamp(close, 'on-a-roll')).toMatchObject({ have: 3, orderId: close[2].id });
});

it('counts a person once, whichever side they were on', () => {
  const gigs = [gig('a', 'me'), gig('me', 'a'), gig('b', 'me'), gig('c', 'me'), gig('me', 'd')];
  expect(stamp(gigs, 'new-faces')).toMatchObject({ have: 4, earnedAt: null });
  expect(stamp([...gigs, gig('me', 'e')], 'new-faces').orderId).toBe('g6');
});

it('never takes a stamp away as gigs are added', () => {
  const people = ['me', 'a', 'b', 'c', 'd', 'e'];
  let seed = 7;
  const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  const gigs: FinishedGig[] = [];
  let before: string[] = [];
  let at = 0;
  for (let i = 0; i < 80; i++) {
    const other = people[1 + random(5)];
    at += random(5) * 12 * HOUR;
    gigs.push(random(3) ? gig(other, 'me', at, random(2) * HOUR) : gig('me', other, at));
    const now = earned(gigs);
    expect(now).toEqual(expect.arrayContaining(before));
    before = now;
  }
  expect(before).toHaveLength(8);
});
