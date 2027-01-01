import type { Order } from '../orders/order.entity';

/** What a stamp needs to know about a finished gig, oldest first. */
export type FinishedGig = Pick<Order, 'id' | 'requesterId' | 'helperId' | 'createdAt' | 'paidAt' | 'acceptedAt'> & {
  finishedAt: Date;
};

const DAY = 24 * 60 * 60 * 1000;
export const QUICK_MS = 10 * 60 * 1000;
export const ROLL_MS = 7 * DAY;

/**
 * Small rewards for finished gigs. They are worth nothing, only their owner
 * sees them, and nothing is stored: they follow from the gigs themselves.
 *
 * `have` counts towards `need` after a number of gigs. It may only ever grow,
 * or a stamp could disappear again.
 */
const STAMPS: Array<{
  id: string;
  name: string;
  how: string;
  need: number;
  have: (gigs: FinishedGig[], me: string) => number;
}> = [
  {
    id: 'first-favor',
    name: 'First favor',
    how: 'Finish a gig for someone else.',
    need: 1,
    have: (gigs, me) => helped(gigs, me).length,
  },
  {
    id: 'first-ask',
    name: 'First ask',
    how: 'Get one of your own gigs done.',
    need: 1,
    have: (gigs, me) => asked(gigs, me).length,
  },
  {
    id: 'quick-start',
    name: 'Quick start',
    how: 'Accept a gig within 10 minutes of it being posted, and finish it.',
    need: 1,
    have: (gigs, me) =>
      // Nobody could see it before it was paid
      helped(gigs, me).filter((g) => g.acceptedAt && g.acceptedAt.getTime() - (g.paidAt ?? g.createdAt).getTime() <= QUICK_MS).length,
  },
  {
    id: 'both-sides',
    name: 'Both sides',
    how: 'Finish a gig for someone, and get one of yours done.',
    need: 2,
    have: (gigs, me) => Number(helped(gigs, me).length > 0) + Number(asked(gigs, me).length > 0),
  },
  {
    id: 'on-a-roll',
    name: 'On a roll',
    how: 'Finish 3 gigs for others within 7 days.',
    need: 3,
    have: (gigs, me) => {
      const times = helped(gigs, me).map((g) => g.finishedAt.getTime());
      return Math.max(0, ...times.map((end) => times.filter((t) => t <= end && t > end - ROLL_MS).length));
    },
  },
  {
    id: 'high-five',
    name: 'High five',
    how: 'Finish 5 gigs for others.',
    need: 5,
    have: (gigs, me) => helped(gigs, me).length,
  },
  {
    id: 'new-faces',
    name: 'New faces',
    how: 'Finish gigs with 5 different people.',
    need: 5,
    have: (gigs, me) => new Set(gigs.map((g) => (g.helperId === me ? g.requesterId : g.helperId))).size,
  },
  {
    id: 'local-legend',
    name: 'Local legend',
    how: 'Finish 25 gigs for others.',
    need: 25,
    have: (gigs, me) => helped(gigs, me).length,
  },
];

const helped = (gigs: FinishedGig[], me: string) => gigs.filter((g) => g.helperId === me);
const asked = (gigs: FinishedGig[], me: string) => gigs.filter((g) => g.requesterId === me);

/** The gig that completed the stamp: the first one after which there were enough. */
function earnedWith(gigs: FinishedGig[], enough: (gigs: FinishedGig[]) => boolean): FinishedGig | null {
  if (!enough(gigs)) return null;
  // Counts only grow, so look for the turning point by halves
  let [low, high] = [1, gigs.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (enough(gigs.slice(0, middle))) high = middle;
    else low = middle + 1;
  }
  return gigs[low - 1];
}

export function stampsFor(gigs: FinishedGig[], me: string) {
  return STAMPS.map(({ id, name, how, need, have }) => {
    const gig = earnedWith(gigs, (some) => have(some, me) >= need);
    return { id, name, how, need, have: Math.min(need, have(gigs, me)), earnedAt: gig?.finishedAt ?? null, orderId: gig?.id ?? null };
  });
}
