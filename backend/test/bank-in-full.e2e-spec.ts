import { Harness, stripeError } from './harness';

/** Every way a bank can take a payment back, and what the two people and the team read about it. */
jest.setTimeout(120000);

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const STATES = ['untaken', 'working', 'paid out', 'paid out, money gone', 'refunded'] as const;

async function gig(state: (typeof STATES)[number]) {
  const ann = await h.user('Ann');
  const ben = await h.user('Ben');
  if (state === 'untaken' || state === 'refunded') {
    const order = await h.paidOrder(ann);
    if (state === 'refunded') await h.orders.cancelOrder(order.id, ann.id);
    return { ann, ben, order };
  }
  const order = await h.acceptedOrder(ann, ben);
  if (state !== 'working') {
    await h.orders.markDone(order.id, ben.id);
    await h.orders.completeOrder(order.id, ann.id);
  }
  return { ann, ben, order };
}

const READ: Record<string, [opened: string[], closed: string[]]> = {
  'untaken, all, won': [
    [
      'Ann: "Carry boxes" was taken down because your bank is reviewing the payment. Questions: team@pin-gig.com.',
      'team: The bank opened a chargeback. The reward is frozen. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: Your bank finished its review of your payment for "Carry boxes". The gig stays cancelled and PinGig will refund you. Questions: team@pin-gig.com.',
      'team: The chargeback was closed in our favor, but the order is cancelled. Refund the requester in the Stripe dashboard.',
    ],
  ],
  'untaken, all, lost': [
    [
      'Ann: "Carry boxes" was taken down because your bank is reviewing the payment. Questions: team@pin-gig.com.',
      'team: The bank opened a chargeback. The reward is frozen. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: Your payment for "Carry boxes" has been refunded.',
      'team: The chargeback was lost, so the requester has the money back and the order is cancelled.',
    ],
  ],
  'untaken, part, won': [
    [
      'Ann: "Carry boxes" was taken down because your bank is reviewing the payment. Questions: team@pin-gig.com.',
      'team: The bank opened a chargeback. The reward is frozen. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: Your bank finished its review of your payment for "Carry boxes". The gig stays cancelled and PinGig will refund you. Questions: team@pin-gig.com.',
      'team: The chargeback was closed in our favor, but the order is cancelled. Refund the requester in the Stripe dashboard.',
    ],
  ],
  'untaken, part, lost': [
    [
      'Ann: "Carry boxes" was taken down because your bank is reviewing the payment. Questions: team@pin-gig.com.',
      'team: The bank opened a chargeback. The reward is frozen. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: Your bank returned $5.00 of the $20.00 you paid for "Carry boxes" to you. PinGig will settle the rest. Questions: team@pin-gig.com.',
      'team: The chargeback was lost, so the requester has $5.00 of the $20.00 back and the order is cancelled. PinGig still holds the other $15.00: refund it in the Stripe dashboard.',
    ],
  ],
  'working, all, won': [
    [
      'Ann: Your bank is reviewing your payment for "Carry boxes", so the gig is on hold and your helper was asked to pause. Questions: team@pin-gig.com.',
      'Ben: Payment for "Carry boxes" is on hold because the requester\'s bank is reviewing it. Please pause the work. Questions: team@pin-gig.com.',
      'team: The bank opened a chargeback. The reward is frozen. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: Your bank finished its review of your payment for "Carry boxes". Your helper can go on with the work.',
      'Ben: Payment for "Carry boxes" is no longer on hold. You can go on with the work.',
      'team: The chargeback was closed in our favor. The order continues as normal.',
    ],
  ],
  'working, all, lost': [
    [
      'Ann: Your bank is reviewing your payment for "Carry boxes", so the gig is on hold and your helper was asked to pause. Questions: team@pin-gig.com.',
      'Ben: Payment for "Carry boxes" is on hold because the requester\'s bank is reviewing it. Please pause the work. Questions: team@pin-gig.com.',
      'team: The bank opened a chargeback. The reward is frozen. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: "Carry boxes" was cancelled because the bank returned the payment.',
      'Ben: "Carry boxes" was cancelled because the bank returned the payment. If you already did the work, write to team@pin-gig.com.',
      'team: The chargeback was lost, so the requester has the money back and the order is cancelled. Decide whether to pay the helper for work already done.',
    ],
  ],
  'working, part, won': [
    [
      'Ann: Your bank is reviewing your payment for "Carry boxes", so the gig is on hold and your helper was asked to pause. Questions: team@pin-gig.com.',
      'Ben: Payment for "Carry boxes" is on hold because the requester\'s bank is reviewing it. Please pause the work. Questions: team@pin-gig.com.',
      'team: The bank opened a chargeback. The reward is frozen. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: Your bank finished its review of your payment for "Carry boxes". Your helper can go on with the work.',
      'Ben: Payment for "Carry boxes" is no longer on hold. You can go on with the work.',
      'team: The chargeback was closed in our favor. The order continues as normal.',
    ],
  ],
  'working, part, lost': [
    [
      'Ann: Your bank is reviewing your payment for "Carry boxes", so the gig is on hold and your helper was asked to pause. Questions: team@pin-gig.com.',
      'Ben: Payment for "Carry boxes" is on hold because the requester\'s bank is reviewing it. Please pause the work. Questions: team@pin-gig.com.',
      'team: The bank opened a chargeback. The reward is frozen. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: "Carry boxes" was cancelled because the bank returned part of the payment. PinGig will settle the rest. Questions: team@pin-gig.com.',
      'Ben: "Carry boxes" was cancelled because the bank returned part of the payment. If you already did the work, write to team@pin-gig.com.',
      'team: The chargeback was lost, so the requester has $5.00 of the $20.00 back and the order is cancelled. PinGig still holds the other $15.00: refund it in the Stripe dashboard, or decide whether to pay the helper for work already done.',
    ],
  ],
  'paid out, all, won': [
    [
      'Ben: Your payment for "Carry boxes" is on hold because the requester\'s bank is reviewing it. You get it back if the bank decides for us. Questions: team@pin-gig.com.',
      "team: The bank opened a chargeback after the order was completed. The helper's share was taken back from their Stripe balance until the bank decides. Answer it in the Stripe dashboard before its deadline.",
    ],
    [
      'Ben: The bank decided for us: your payment for "Carry boxes" is back in your balance.',
      'team: The chargeback was closed in our favor and the helper was paid again.',
    ],
  ],
  'paid out, all, lost': [
    [
      'Ben: Your payment for "Carry boxes" is on hold because the requester\'s bank is reviewing it. You get it back if the bank decides for us. Questions: team@pin-gig.com.',
      "team: The bank opened a chargeback after the order was completed. The helper's share was taken back from their Stripe balance until the bank decides. Answer it in the Stripe dashboard before its deadline.",
    ],
    [
      'Ann: Your bank returned your payment for "Carry boxes" to you.',
      'Ben: The bank decided for the requester, so your payment for "Carry boxes" was not returned to your balance. Questions: team@pin-gig.com.',
      "team: The chargeback was lost. The helper's share had been taken back, so PinGig loses only its fee and Stripe's dispute fee. Decide whether to pay the helper for work already done.",
    ],
  ],
  'paid out, part, won': [
    [
      'team: The bank opened a chargeback over $5.00 of the $20.00 after the order was completed. The helper keeps their payment. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'team: The chargeback was closed in our favor. Nothing else to do.',
    ],
  ],
  'paid out, part, lost': [
    [
      'team: The bank opened a chargeback over $5.00 of the $20.00 after the order was completed. The helper keeps their payment. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: Your bank returned $5.00 of the $20.00 you paid for "Carry boxes" to you.',
      'team: The chargeback over $5.00 of the $20.00 was lost after the helper was paid. PinGig bears the loss.',
    ],
  ],
  'paid out, money gone, all, won': [
    [
      "team: The bank opened a chargeback after the helper's money had already left Stripe. Answer it in the Stripe dashboard before its deadline.",
    ],
    [
      'team: The chargeback was closed in our favor. Nothing else to do.',
    ],
  ],
  'paid out, money gone, all, lost': [
    [
      "team: The bank opened a chargeback after the helper's money had already left Stripe. Answer it in the Stripe dashboard before its deadline.",
    ],
    [
      'Ann: Your bank returned your payment for "Carry boxes" to you.',
      'team: The chargeback was lost after the helper was paid. PinGig bears the loss.',
    ],
  ],
  'paid out, money gone, part, won': [
    [
      'team: The bank opened a chargeback over $5.00 of the $20.00 after the order was completed. The helper keeps their payment. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'team: The chargeback was closed in our favor. Nothing else to do.',
    ],
  ],
  'paid out, money gone, part, lost': [
    [
      'team: The bank opened a chargeback over $5.00 of the $20.00 after the order was completed. The helper keeps their payment. Answer it in the Stripe dashboard before its deadline.',
    ],
    [
      'Ann: Your bank returned $5.00 of the $20.00 you paid for "Carry boxes" to you.',
      'team: The chargeback over $5.00 of the $20.00 was lost after the helper was paid. PinGig bears the loss.',
    ],
  ],
  'refunded, all, won': [
    [
      'team: The bank opened a chargeback on a payment that is no longer held. If it was refunded, answer it in the Stripe dashboard with the refund as evidence.',
    ],
    [
      'team: The chargeback was closed in our favor. Nothing else to do.',
    ],
  ],
  'refunded, all, lost': [
    [
      'team: The bank opened a chargeback on a payment that is no longer held. If it was refunded, answer it in the Stripe dashboard with the refund as evidence.',
    ],
    [
      'team: The chargeback was lost on a gig that was already cancelled. Nobody was paid. Check in the Stripe dashboard what PinGig still holds.',
    ],
  ],
  'refunded, part, won': [
    [
      'team: The bank opened a chargeback on a payment that is no longer held. If it was refunded, answer it in the Stripe dashboard with the refund as evidence.',
    ],
    [
      'team: The chargeback was closed in our favor. Nothing else to do.',
    ],
  ],
  'refunded, part, lost': [
    [
      'team: The bank opened a chargeback on a payment that is no longer held. If it was refunded, answer it in the Stripe dashboard with the refund as evidence.',
    ],
    [
      'team: The chargeback was lost on a gig that was already cancelled. Nobody was paid. Check in the Stripe dashboard what PinGig still holds.',
    ],
  ],
};

test.each(Object.entries(READ))('%s', async (name, [opened, closed]) => {
  const [, state, much, end] = /^(.*), (all|part), (won|lost)$/.exec(name)!;
  const { ann, ben, order } = await gig(state as (typeof STATES)[number]);
  const reverse =
    state === 'paid out, money gone' &&
    jest.spyOn(h.stripe, 'reverseTransfer').mockRejectedValue(stripeError('StripeInvalidRequestError', 'Insufficient funds'));
  const dispute = (type: string, more = {}) =>
    h.webhook(`charge.dispute.${type}`, {
      id: `dp_${order.id}`,
      payment_intent: order.paymentIntentId,
      amount: much === 'part' ? 500 : 2000,
      ...more,
    });
  /** What everybody has read, once as many mails are there as should be. They can come after Stripe's answer. */
  const read = async (count: number) => {
    const who: Record<string, string> = { [ann.email]: 'Ann', [ben.email]: 'Ben', 'team@example.com': 'team' };
    for (let i = 0; i < 50 && h.mails.length < count; i++) await new Promise((r) => setTimeout(r, 100));
    return h.mails.splice(0).map(({ to, text }) => `${who[to]}: ${text.split('\n\n')[1]}`).sort();
  };
  await new Promise((r) => setTimeout(r, 200));
  h.mails.length = 0;
  expect(await dispute('created')).toBe(200);
  expect(await read(opened.length)).toEqual(opened);
  expect(await dispute('closed', { status: end })).toBe(200);
  expect(await read(closed.length)).toEqual(closed);
  if (reverse) reverse.mockRestore();
});

it('the bank returns the rest of what the team had begun to refund: nothing is left for PinGig to settle', async () => {
  const { ann, ben, order } = await gig('working');
  const event = { payment_intent: order.paymentIntentId };
  expect(await h.webhook('charge.refunded', { ...event, refunded: false, amount_refunded: 1500 })).toBe(200);
  const dispute = { id: `dp_${order.id}`, amount: 500, ...event };
  expect(await h.webhook('charge.dispute.created', dispute)).toBe(200);
  expect(await h.webhook('charge.dispute.closed', { ...dispute, status: 'lost' })).toBe(200);
  const last = (email: string) => h.mails.filter(({ to }) => to === email).pop()?.text.split('\n\n')[1];
  const lost = () => h.teamMails('').find(({ text }) => text.includes(order.id) && text.includes('was lost'))?.text;
  for (let i = 0; i < 50 && !(lost() && /cancelled/.test(`${last(ann.email)}`) && /cancelled/.test(`${last(ben.email)}`)); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(last(ann.email)).toBe('"Carry boxes" was cancelled because the bank returned the payment.');
  expect(last(ben.email)).toBe('"Carry boxes" was cancelled because the bank returned the payment. If you already did the work, write to team@pin-gig.com.');
  expect(lost()).toContain('Nothing of the reward is left to refund: the rest was refunded before. Decide whether to pay the helper');
});

describe.each([
  ['untaken', 'The reward stays frozen until both are decided.', ' The reward stays frozen.'],
  ['working', 'The reward stays frozen until both are decided.', ' The reward stays frozen.'],
  ['paid out', "The helper's share stays taken back until both are decided.", " The helper's share stays taken back until the bank decides."],
  [
    'paid out, money gone',
    'The helper was already paid and keeps it, so losing both can cost PinGig the whole payment.',
    ' The helper was already paid.',
  ],
  ['refunded', 'The payment is no longer held.', ' The payment is no longer held. If it was refunded, send the refund as evidence.'],
] as const)('%s: the team reads where the money is', (state, second, worse) => {
  const newest = async (order: { id: string }, type: string, object: object) => {
    await new Promise((r) => setTimeout(r, 200));
    h.mails.length = 0;
    expect(await h.webhook(`charge.dispute.${type}`, { ...object })).toBe(200);
    for (let i = 0; i < 50 && !h.teamMails('').length; i++) await new Promise((r) => setTimeout(r, 100));
    return h.teamMails('').map(({ text }) => text.split('\n\n')[1]);
  };
  const begin = async (status: string) => {
    const { order } = await gig(state);
    if (state === 'paid out, money gone') {
      jest.spyOn(h.stripe, 'reverseTransfer').mockRejectedValue(stripeError('StripeInvalidRequestError', 'Insufficient funds'));
    }
    const dispute = { id: `dp_${order.id}`, payment_intent: order.paymentIntentId, amount: 2000, status };
    await newest(order, 'created', dispute);
    return { order, dispute };
  };
  afterEach(() => void (jest.isMockFunction(h.stripe.reverseTransfer) && (h.stripe.reverseTransfer as jest.Mock).mockRestore()));

  it('when a second chargeback comes', async () => {
    const { order, dispute } = await begin('needs_response');
    expect(await newest(order, 'created', { ...dispute, id: `${dispute.id}_2` })).toEqual([
      `The bank opened another chargeback on the same payment. ${second} Answer this one in the Stripe dashboard too.`,
    ]);
  });

  it("when the bank's question becomes a chargeback", async () => {
    const { order, dispute } = await begin('warning_needs_response');
    expect(await newest(order, 'funds_withdrawn', { ...dispute, status: 'needs_response' })).toEqual([
      `The bank's question (inquiry) is now a chargeback: the bank has taken the money. Send evidence in the Stripe dashboard before its deadline, or it is lost automatically.${worse}`,
    ]);
  });
});
