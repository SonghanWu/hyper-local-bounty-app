import { BadRequestException } from '@nestjs/common';
import { EntityManager, MoreThan } from 'typeorm';
import { Order } from './order.entity';

const HOUR_MS = 60 * 60 * 1000;

/** A paid gig that nobody took for this long is cancelled and refunded. */
export const UNTAKEN_DAYS = 30;
/** Gigs one person can have to do at the same time. */
export const MAX_GIGS_TO_DO = 5;
/** Paid gigs one person can cancel in 24 hours and still post. */
export const MAX_PAID_CANCELS = 3;

/** Whoever paid and cancelled this often waits until the first of those is a day old. */
export async function assertMayPost(manager: EntityManager, userId: string, now = Date.now()): Promise<void> {
  const cancels = await manager.find(Order, {
    select: ['id', 'paidCancelAt'],
    where: { requesterId: userId, paidCancelAt: MoreThan(new Date(now - 24 * HOUR_MS)) },
    order: { paidCancelAt: 'DESC' },
    take: MAX_PAID_CANCELS,
  });
  if (cancels.length < MAX_PAID_CANCELS) return;
  const wait = cancels[MAX_PAID_CANCELS - 1].paidCancelAt.getTime() + 24 * HOUR_MS - now;
  const hours = Math.max(1, Math.ceil(wait / HOUR_MS));
  throw new BadRequestException(
    `You cancelled ${MAX_PAID_CANCELS} paid gigs within a day. You can post again in ${hours === 1 ? 'an hour' : `${hours} hours`}.`,
  );
}
