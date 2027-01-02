import { BadRequestException } from '@nestjs/common';
import { EntityManager, MoreThan } from 'typeorm';
import { Order } from './order.entity';

const HOUR_MS = 60 * 60 * 1000;

/** A paid gig that nobody took for this long is cancelled and refunded. */
export const UNTAKEN_DAYS = 30;
export const LIMITS = {
  /** Gigs one person can have to do at the same time. */
  gigsToDo: 5,
  /** After this many paid gigs cancelled in 24 hours, they can't post. */
  paidCancels: 3,
};

/** Whoever paid and cancelled this often waits until the first of those is a day old. */
export async function assertMayPost(manager: EntityManager, userId: string, now = Date.now()): Promise<void> {
  const cancels = await manager.find(Order, {
    select: ['id', 'paidCancelAt'],
    where: { requesterId: userId, paidCancelAt: MoreThan(new Date(now - 24 * HOUR_MS)) },
    order: { paidCancelAt: 'DESC' },
    take: LIMITS.paidCancels,
  });
  if (cancels.length < LIMITS.paidCancels) return;
  const wait = cancels[LIMITS.paidCancels - 1].paidCancelAt.getTime() + 24 * HOUR_MS - now;
  const hours = Math.max(1, Math.ceil(wait / HOUR_MS));
  throw new BadRequestException(
    `You cancelled ${LIMITS.paidCancels} paid gigs within a day. You can post again in ${hours === 1 ? 'an hour' : `${hours} hours`}.`,
  );
}
