/**
 * The history in the Wallet for everything that can happen to a payment: every
 * line, its sign and its sum, for both people. It has to add up with what the
 * gig page says.
 */
import { stripeEvent, type Phone } from './support';
import { neighbours } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';

const START = ['open', 'taken', 'done', 'paid out', 'cancelled', 'bounced'] as const;
const reviewed = (status: string, amount?: number) => [
  ['charge.dispute.created', { amount }],
  ['charge.dispute.closed', { amount, status }],
] as const;
const NEWS = {
  nothing: [],
  reviewing: reviewed('lost').slice(0, 1),
  'bank gives it back': reviewed('lost'),
  'bank gives $5 back': reviewed('lost', 500),
  'bank leaves it': reviewed('won'),
  'refunded in Stripe': [['charge.refunded', { amount: 2000, amount_refunded: 2000, refunded: true }]],
  '$5 refunded in Stripe': [['charge.refunded', { amount: 2000, amount_refunded: 500, refunded: false }]],
} as const;

/** "Paid: Job −$20.00" */
function history(phone: Phone) {
  const lines = phone.lines();
  return lines.flatMap((line, i) => (/^[−+]\$/.test(line) ? [`${lines[i - 2]} ${line}`] : []));
}

/** What Ann reads beside the payment, and Ben, for each of the above in turn. */
const GOT_BACK: Record<(typeof START)[number], number[]> = {
  open: [0, 0, 20, 5, 0, 20, 5],
  taken: [0, 0, 20, 5, 0, 20, 5],
  done: [0, 0, 20, 5, 0, 20, 5],
  'paid out': [0, 0, 20, 5, 0, 20, 5],
  cancelled: [20, 20, 20, 20, 20, 20, 20],
  bounced: [0, 0, 20, 5, 0, 20, 5],
};
const TAKEN_FROM_BEN: Partial<Record<keyof typeof NEWS, string>> = {
  reviewing: 'On hold while the bank reviews it',
  'bank gives it back': "Taken back by the requester's bank",
};

test.each(START)('%s: each line, its sign and its sum, whatever happens next', async (start) => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  const forAnn: string[] = [];
  const forBen: string[] = [];
  // All of them first: after three cancelled ones nobody can post
  const ids: string[] = [];
  for (const news of Object.keys(NEWS)) {
    ids.push(await (start === 'paid out' ? finishedGig(ann, ben, news, 20) : paidGig(ann, news)));
  }
  for (const [i, [news, events]] of Object.entries(NEWS).entries()) {
    const id = ids[i];
    const { paymentIntentId } = (await ann.myGigs()).find((gig) => gig.id === id)!;
    const stripe = (type: string, more: object) => stripeEvent(type, { id: `x_${id}`, payment_intent: paymentIntentId, ...more });
    if (start === 'taken' || start === 'done') await ben.call('post', `/orders/${id}/accept`);
    if (start === 'done') await ben.call('post', `/orders/${id}/mark-done`);
    if (start === 'cancelled' || start === 'bounced') await ann.call('post', `/orders/${id}/cancel`);
    if (start === 'bounced') await stripe('refund.failed', { id: `re_${id}` });
    for (const [type, more] of events) await stripe(type, more);
    // Out of the way of the next one: nobody can have more than 5 at a time
    if (start === 'taken' || start === 'done') await ben.call('post', `/orders/${id}/cancel`).catch(() => {});

    const back = GOT_BACK[start][i];
    const paid = start === 'bounced' && back < 20 ? "Paid, refund didn't reach your card" : 'Paid';
    forAnn.push(`${paid}: ${news} −$20.00`, ...(back ? [`Refunded: ${news} +$${back}.00`] : []));
    if (start !== 'paid out') continue;
    forBen.push(`Earned: ${news} +$17.00`);
    const why = TAKEN_FROM_BEN[news as keyof typeof NEWS];
    if (why) forBen.push(`${why}: ${news} −$17.00`);
  }
  for (const [phone, lines] of [[ann, forAnn], [ben, forBen]] as const) {
    await phone.rest();
    await phone.goHome();
    await phone.tap('Wallet');
    await phone.rest();
    if (!lines.length) await phone.sees('No payments yet');
    else expect(history(phone).sort()).toEqual([...lines].sort());
  }
});
