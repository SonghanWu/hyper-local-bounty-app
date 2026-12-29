/** The money, checked against what Stripe was asked to do. */
import fs from 'fs';
import { net } from './world';

const log = () => fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cents = (n: unknown) => Math.round(Number(n) * 100);

/** How many mails told the team that this dispute needs a person. */
export const needsPersonMails = (orderId: string) =>
  log()
    .split('[MAIL:log] ')
    .filter((mail) => mail.includes('Dispute needs a person') && mail.includes(orderId)).length;

/** The monthly payouts sent to this user's bank so far, in cents. */
export const bankPayouts = (userId: string) =>
  [...log().matchAll(new RegExp(`Monthly payout of \\$([\\d.]+) to helper ${userId}`, 'g'))].map((m) => cents(m[1]));

/** Every cent taken is held, paid to a helper, kept as the fee or given back. */
export async function checkBooks(
orders: Array<Record<string, any>>,
charges: Map<string, number>,
/** Payments the sheet took that Stripe has not told the server about. */
unheard: Set<string>,
) {
  const payouts = () => [...log().matchAll(/Stripe payout for order (\S+): \$([\d.]+) to helper/g)];
  let paidOrders = orders.filter((o) => o.paymentStatus === 'PAID_OUT');
  // The log can be a moment behind the answer
  for (let i = 0; i < 40 && paidOrders.some((o) => !payouts().some((p) => p[1] === o.id)); i++) await sleep(50);
  const sent = payouts();
  const total = { taken: 0, held: 0, out: 0, fee: 0, back: 0 };
  for (const [payment, times] of charges) {
    expect([payment, times]).toEqual([payment, 1]);
  }
  for (const o of orders) {
    const charged = charges.has(o.paymentIntentId) && !unheard.has(o.paymentIntentId);
    const taken = ['PAID', 'PAID_OUT', 'REFUNDED'].includes(o.paymentStatus);
    expect([o.title, o.paymentStatus, charged]).toEqual([o.title, o.paymentStatus, taken]);
    const mine = sent.filter((p) => p[1] === o.id);
    expect([o.title, 'payouts', mine.length]).toEqual([o.title, 'payouts', o.paymentStatus === 'PAID_OUT' ? 1 : 0]);
    if (!taken) continue;
    total.taken += cents(o.rewardAmount);
    if (o.paymentStatus === 'PAID') total.held += cents(o.rewardAmount);
    if (o.paymentStatus === 'REFUNDED') total.back += cents(o.rewardAmount);
    if (o.paymentStatus === 'PAID_OUT') {
      total.out += cents(mine[0][2]);
      total.fee += cents(o.rewardAmount) - cents(mine[0][2]);
      expect(cents(mine[0][2])).toBe(cents(net(Number(o.rewardAmount))));
    }
  }
  expect(total.taken).toBe(total.held + total.out + total.fee + total.back);
  // No money was taken that no gig accounts for
  for (const payment of charges.keys()) {
    expect(orders.map((o) => o.paymentIntentId)).toContain(payment);
  }
}
