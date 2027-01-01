import { plainDigits } from './digits';

/** Dollars typed by hand: "12", "12.5", "12,50" or "$12". Null if it isn't an amount. */
export function parseReward(text: string): number | null {
  const match = plainDigits(text).trim().match(/^\$?\s*(\d+)(?:[.,](\d{1,2})?)?$/);
  const amount = match ? Number(`${match[1]}.${match[2] ?? 0}`) : 0;
  return amount > 0 ? amount : null;
}

/** What the helper gets after PinGig's fee, rounded to the cent like the server does. */
export function helperShare(reward: number, feePercentage: number): number {
  const cents = Math.round(reward * 100);
  return (cents - Math.round((cents * feePercentage) / 100)) / 100;
}

/** What the requester has back of what they paid, in dollars: through their bank, or a refund in Stripe. */
export function cameBack(order: {
  rewardAmount: number | string;
  paymentStatus?: string;
  refundFailedAt?: string | null;
  returnedAt?: string | null;
  bankReturnedCents?: number | null;
  refundedCents?: number | null;
}): number {
  const reward = Number(order.rewardAmount);
  const refunded = (order.paymentStatus === 'REFUNDED' && !order.refundFailedAt) || !!order.returnedAt;
  if (refunded && order.bankReturnedCents == null) return reward;
  // Only a part, if the bank or a refund in Stripe returned less than the reward
  // What a refund that failed took away again is off it already. Not for the oldest ones, where it still reads as all
  const refundedCents = order.refundedCents ?? 0;
  const arrived = order.refundFailedAt && refundedCents >= Math.round(reward * 100) ? 0 : refundedCents;
  return Math.min(reward, ((order.bankReturnedCents ?? 0) + arrived) / 100);
}
