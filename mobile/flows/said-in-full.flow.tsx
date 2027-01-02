/**
 * What the gig page says in each state, whole sentences for both people. Titles
 * are checked in many other flows; here it is who is meant, which way the money
 * goes and until when.
 */
import { phoneFor, stripeEvent, type Phone } from './support';
import { chat, neighbours, newcomer, openMyGig } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';

/** "Jan 5, 3:04 PM", with or without the day's name or the year. */
const WHEN = '[^.;]*\\d{1,2}:\\d\\d[^.;]*';
const QUESTIONS = ' Questions: team@pin-gig.com.';
/** The words, with a time where it says @. */
const full = (words: string) => new RegExp(`^${words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/@(?!pin)/g, WHEN)}$`);

interface State {
  /** From a paid gig that Ben has taken, or has done. */
  from?: 'open' | 'taken' | 'completed';
  then: (did: {
    ann: (what: string) => Promise<unknown>;
    ben: (what: string) => Promise<unknown>;
    bank: (type: string, more?: object) => Promise<unknown>;
  }) => Promise<unknown>;
  ann: string[];
  ben?: string[];
  timeline?: string;
}

const REVIEW = 'charge.dispute.created';
const DECIDED = 'charge.dispute.closed';

const STATES: Record<string, State> = {
  'Nobody yet': {
    from: 'open',
    then: async () => {},
    ann: ['Open to helpers nearby', 'If nobody takes it by @, it is cancelled and you get a full refund.'],
  },
  'Bank before anyone': {
    from: 'open',
    then: ({ bank }) => bank(REVIEW),
    ann: ['Payment on hold', `Your bank is reviewing this payment and decides about the money.${QUESTIONS}`],
  },
  'Done': {
    then: ({ ben }) => ben('mark-done'),
    ann: ['Is the work done?', 'Your helper marked this as done. Confirm it or report a problem by @, or the helper is paid automatically.'],
    ben: ['Waiting for confirmation', "If the requester doesn't respond by @, you are paid automatically."],
  },
  'Asked to cancel': {
    then: ({ ann }) => ann('cancel'),
    ann: ['Cancellation requested', "Waiting for your helper. If they don't respond by @, the gig is cancelled and you are refunded."],
    ben: ['Cancellation requested', "The requester wants to cancel. If you don't respond by @, the gig is cancelled and refunded."],
  },
  'Would not cancel': {
    then: async ({ ann, ben }) => {
      await ann('cancel');
      await ben('cancel-request/decline');
    },
    ann: ['Cancellation declined', `Explain what happened in the chat by @; PinGig then reviews both sides and decides.${QUESTIONS}`],
    ben: ['Cancellation declined', `Explain what happened in the chat by @; PinGig then reviews both sides and decides.${QUESTIONS}`],
    timeline: 'Declined to cancel',
  },
  'A problem': {
    then: async ({ ann, ben }) => {
      await ben('mark-done');
      await ann('dispute');
    },
    ann: ['Problem reported', `Payment is on hold. Explain what happened in the chat by @; PinGig then reviews both sides and decides.${QUESTIONS}`],
    ben: ['Problem reported', `Payment is on hold. Explain what happened in the chat by @; PinGig then reviews both sides and decides.${QUESTIONS}`],
    timeline: 'Reported a problem',
  },
  'Bank while working': {
    then: ({ bank }) => bank(REVIEW),
    ann: ['Payment on hold', `Your bank is reviewing this payment, so it can't be paid out or refunded yet.${QUESTIONS}`],
    ben: ['Payment on hold', `The requester's bank is reviewing this payment, so it can't be paid out or refunded yet. Please pause the work.${QUESTIONS}`],
  },
  'Bank when done': {
    then: async ({ ben, bank }) => {
      await ben('mark-done');
      await bank(REVIEW);
    },
    ann: ['Payment on hold', `Your bank is reviewing this payment, so it can't be paid out or refunded yet.${QUESTIONS}`],
    ben: ['Payment on hold', `The requester's bank is reviewing this payment, so it can't be paid out or refunded yet.${QUESTIONS}`],
  },
  'Bank while asked': {
    then: async ({ ann, bank }) => {
      await ann('cancel');
      await bank(REVIEW);
    },
    ann: ['Cancellation requested', 'This is settled once your bank has decided.'],
    ben: ['Cancellation requested', "This is settled once the requester's bank has decided."],
  },
  'Bank and a problem': {
    then: async ({ ann, ben, bank }) => {
      await ben('mark-done');
      await ann('dispute');
      await bank(REVIEW);
    },
    ann: ['Problem reported', `PinGig settles this after your bank has decided. Explain what happened in the chat.${QUESTIONS}`],
    ben: ['Problem reported', `PinGig settles this after the requester's bank has decided. Explain what happened in the chat.${QUESTIONS}`],
  },
  'Bank gave it back': {
    then: async ({ bank }) => {
      await bank(REVIEW);
      await bank(DECIDED, { status: 'lost' });
    },
    ann: ['Cancelled'],
    ben: ['The bank returned the payment to the requester', 'So this gig was cancelled. If you already did the work, write to team@pin-gig.com.'],
  },
  'Bank sided with us': {
    from: 'open',
    then: async ({ bank }) => {
      await bank(REVIEW);
      await bank(DECIDED, { status: 'won' });
    },
    ann: ['PinGig still owes you a refund', `Your bank finished its review, and PinGig returns your payment by hand.${QUESTIONS}`],
  },
  'Refund bounced': {
    from: 'open',
    then: async ({ ann, bank }) => {
      await ann('cancel');
      await bank('refund.failed');
    },
    ann: ["Your refund didn't reach your card", `PinGig will arrange another way to return it.${QUESTIONS}`],
  },
  'Bank after the end': {
    from: 'completed',
    then: ({ bank }) => bank(REVIEW),
    ann: ['Your bank is reviewing this payment', `It decides about the money.${QUESTIONS}`],
    ben: ['Payment on hold', `The requester's bank is reviewing this payment. You get yours back if the bank decides for PinGig.${QUESTIONS}`],
  },
  'Taken back': {
    from: 'completed',
    then: async ({ bank }) => {
      await bank(REVIEW);
      await bank(DECIDED, { status: 'lost' });
    },
    ann: ['You got money back', `$20.00 of your payment was returned to you.${QUESTIONS}`],
    ben: ['Your payment was taken back', `The requester got the money back.${QUESTIONS}`],
  },
};

const NOT_FOR_BEN = ['Bank gave it back', 'Bank after the end', 'Taken back'];

test.each(Object.entries(STATES))('%s: both read what is going on, and what it means for them', async (title, state) => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  const { from = 'taken' } = state;
  const id = await (from === 'completed' ? finishedGig(ann, ben, title, 20) : paidGig(ann, title));
  if (from === 'taken') await ben.call('post', `/orders/${id}/accept`);
  const does = (phone: Phone) => (what: string) =>phone.call('post', `/orders/${id}/${what}`);
  const { paymentIntentId } = (await ann.myGigs()).find((gig) => gig.id === id)!;
  await state.then({
    ann: does(ann),
    ben: does(ben),
    bank: (type, more = {}) => stripeEvent(type, { id: `dp_${id}`, payment_intent: paymentIntentId, ...more }),
  });
  for (const phone of [ann, ben]) await phone.rest();

  for (const [phone, tab, says] of [[ann, 'Posted', state.ann], [ben, 'Helping', state.ben]] as const) {
    if (!says) continue;
    phone.putAway();
    await openMyGig(phone, title, tab);
    for (const words of says) await phone.sees(full(words));
    if (state.timeline) await phone.sees(state.timeline);
    // Not beside the news that it was taken back
    if (phone === ben) expect(phone.reads(/^You get \$17/)).toBe(!NOT_FOR_BEN.includes(title));
    phone.putAway();
  }
});

test('asked to cancel while the bank looks at the payment: nobody is given 48 hours', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  const calm = await paidGig(ann, 'Calm');
  const held = await paidGig(ann, 'Held');
  for (const id of [calm, held]) await ben.call('post', `/orders/${id}/accept`);
  const { paymentIntentId } = (await ann.myGigs()).find((gig) => gig.id === held)!;
  await stripeEvent('charge.dispute.created', { id: `dp_${held}`, payment_intent: paymentIntentId });
  await ann.rest();
  for (const [title, before, after] of [
    ['Calm', /If they don't respond within 48 hours, the gig is cancelled/, 'We asked your helper. They have 48 hours to respond.'],
    ['Held', /nothing is cancelled or refunded until it decides\.$/, 'We told your helper. This is settled once your bank has decided.'],
  ] as const) {
    ann.putAway();
    await openMyGig(ann, title);
    await ann.tap('Cancel gig');
    expect((await ann.answer('Cancel this gig?', 'Cancel gig')).message).toMatch(before);
    expect((await ann.answer('Cancellation requested')).message).toBe(after);
    await ann.goHome();
  }
  // Ben is asked about one of them: with the other he can only wait
  await ben.rest();
  ben.putAway();
  await ben.goHome();
  await ben.tap('My gigs');
  await ben.tap('1 gig needs your answer under Helping');
  await ben.sees('The requester wants to cancel: please answer');
  await ben.sees('Payment on hold: please pause the work');
});

test('pages with nothing on them say why, and what to do', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.sees('Look a little further, or post one yourself.');
  await ann.tap(/^Search within /);
  await ann.sees('Need a hand with something? Post the first one.');
  await ann.tap('My gigs');
  await ann.sees('Post one from Nearby and follow it here.');
  await ann.tap('Helping (0)');
  await ann.sees('Accept one near you and it shows up here.');
  await ann.tap('Wallet');
  await ann.sees('What you pay for gigs and earn from them shows up here.');
});

test('a password changed half way: what is missing is said, and nothing is changed', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.tap('Profile');
  await ann.tap('Change password');
  await ann.type('Current password', 'Sunny123day');
  await ann.tap('Save changes');
  expect((await ann.answer('Password not changed')).message).toBe('Fill in all three password fields.');
  await ann.type('New password', 'Rainy456day');
  await ann.type('Confirm new password', 'Rainy456dya');
  await ann.tap('Save changes');
  expect((await ann.answer('Password not changed')).message).toBe("The two new passwords don't match.");
  await ann.type('Confirm new password', 'Rainy456day');
  await ann.tap('Save changes');
  await ann.answer('Changes saved');
});

test('a message too long to send: how long it may be and is, and every word is still there', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  const id = await paidGig(ann, 'Read a novel');
  await ben.call('post', `/orders/${id}/accept`);
  await ann.rest();
  ann.putAway();
  await openMyGig(ann, 'Read a novel');
  await ann.tap('Chat with Ben');
  const novel = `${'word '.repeat(400)}end`;
  await chat(ann, novel);
  expect((await ann.answer('Message not sent')).message).toContain('Messages can have up to 2000 characters. This one has 2003.');
  expect(ann.typedIn('Type a message')).toBe(novel);
});
