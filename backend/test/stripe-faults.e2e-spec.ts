/**
 * A fault matrix: everything that moves money, with each call to Stripe it makes
 * failing once in each way, and the database failing at the commit right after.
 * Then people, sweeps and Stripe try again, also once Stripe has forgotten its
 * idempotency keys. However it went, the money must end up where it belongs,
 * and both people must have been told so.
 */
import { HttpException } from '@nestjs/common';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';

/** refused, down (nothing happened), lost (it worked), rollback and unheard (the commit failed, or only its answer). */
type Fault = 'refused' | 'down' | 'lost' | 'rollback' | 'unheard';
const STRIPE_FAULTS: Fault[] = ['refused', 'down', 'lost'];
const MOVES = ['createPaymentIntent', 'cancelPaymentIntent', 'refundPaymentIntent', 'createTransfer', 'reverseTransfer', 'createPayout'];

let h: Harness;
let ann: User;
let ben: User;
let pushes: Array<{ to: string; text: string }> = [];
let called: Set<string>;
let armed: { method: string; fault: Fault } | null = null;
/** What the next commit does. */
let commitFault: 'rollback' | 'unheard' | null = null;

const keys = () => (h.stripe as any).usedKeys as Map<string, string>;

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, text) => {
    pushes.push({ to, text });
  });
  await leaveNothingDue();
  likeStripe();
  breakable();
});
afterAll(() => h.stop());

/** Once a key is forgotten, Stripe says no to what has been done already. */
function likeStripe() {
  const stripe = h.stripe;
  const refund = stripe.refundPaymentIntent.bind(stripe);
  stripe.refundPaymentIntent = async (pi, orderId) => {
    if (!keys().has(`refund-${orderId}`) && stripe.refunds.some((r) => r.paymentIntentId === pi)) {
      throw stripeError('StripeInvalidRequestError', 'Charge has already been refunded');
    }
    return refund(pi, orderId);
  };
  const reverse = stripe.reverseTransfer.bind(stripe);
  stripe.reverseTransfer = async (transferId, orderId) => {
    if (!keys().has(`reversal-${transferId}`) && stripe.reversals.some((r) => r.transferId === transferId)) {
      throw stripeError('StripeInvalidRequestError', 'Transfer is already fully reversed');
    }
    return reverse(transferId, orderId);
  };
}

function breakable() {
  const stripe = h.stripe as any;
  for (const method of Object.getOwnPropertyNames(Object.getPrototypeOf(h.stripe))) {
    if (['constructor', 'once', 'hear', 'constructWebhookEvent'].includes(method)) continue;
    const real = stripe[method].bind(stripe);
    stripe[method] = async (...args: unknown[]) => {
      called?.add(method);
      const fault = armed?.method === method ? armed.fault : null;
      if (fault) armed = null;
      if (fault === 'refused') throw stripeError('StripeInvalidRequestError', 'Stripe says no');
      if (fault === 'down') throw stripeError('StripeConnectionError', 'socket hang up');
      const result = await real(...args);
      if (fault === 'lost') throw stripeError('StripeConnectionError', 'socket hang up');
      if (fault === 'rollback' || fault === 'unheard') commitFault = fault;
      return result;
    };
  }
  const make = h.db.createQueryRunner.bind(h.db);
  jest.spyOn(h.db, 'createQueryRunner').mockImplementation((...args) => {
    const runner = make(...args);
    const commit = runner.commitTransaction.bind(runner);
    runner.commitTransaction = async () => {
      const fault = commitFault;
      commitFault = null;
      if (fault === 'unheard') await commit();
      if (fault) throw new Error('Connection terminated unexpectedly');
      return commit();
    };
    return runner;
  });
}

const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const sweeps = async () => {
  await h.orders.expireCancelRequests();
  await h.orders.payUnansweredOrders();
  await h.orders.settleDisputes();
  await h.orders.retryTeamMails();
};
const unpaid = async () => {
  const { id } = await h.orders.createOrder(ann.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
  return id;
};
const sheet = async (id: string) => h.payments.preparePayment(await h.order(id), ann);
const succeeded = async (id: string) => {
  const { paymentIntentId } = await h.order(id);
  const status = await h.webhook('payment_intent.succeeded', {
    id: paymentIntentId,
    latest_charge: `ch_${id}`,
    metadata: { orderId: id },
  });
  if (status >= 300) throw new Error(`webhook ${status}`);
};
const bank = async (id: string, type: string, status = 'needs_response') => {
  const { paymentIntentId } = await h.order(id);
  const code = await h.webhook(type, { id: `dp_${id}`, payment_intent: paymentIntentId, status });
  if (code >= 300) throw new Error(`webhook ${code}`);
};
const disputed = async (verdict: 'refund' | 'payout') => {
  const order = await h.disputedOrder(ann, ben);
  await h.set(order.id, { acceptedAt: ago(48) });
  await h.say(order, ben, `[fake:${verdict}]`);
  return order.id;
};
const chargedBack = async () => {
  const { id } = await h.completedOrder(ann, ben);
  await bank(id, 'charge.dispute.created');
  return id;
};

interface Scenario {
  /** Brings a gig up to the step in question. */
  setup(): Promise<string>;
  /** The step, which is also how it is tried again. */
  act(id: string): Promise<unknown>;
  /** status paymentStatus refunds net-transfers */
  end: string;
  /** Who must have heard, and in what words */
  told?: { ann?: RegExp; ben?: RegExp };
  /** A fault that leaves it to the team, who must then have been mailed. */
  leftToTeam?: string;
}

const CANCELLED = 'CANCELLED REFUNDED 1 0';
const PAID = 'COMPLETED PAID_OUT 0 1';
const bothCancelled = { ann: /cancel|refund|took down/i, ben: /cancel|refund|took down/i };

const SCENARIOS: Record<string, Scenario> = {
  'preparing the payment': {
    setup: unpaid,
    // The app asks for the sheet, the card is charged, Stripe says so
    act: async (id) => {
      if ((await h.order(id)).paymentStatus !== 'REQUIRES_PAYMENT') return;
      await sheet(id);
      await succeeded(id);
    },
    end: 'PENDING PAID 0 0',
  },
  'cancelling an open gig': {
    setup: async () => (await h.paidOrder(ann)).id,
    act: (id) => h.orders.cancelOrder(id, ann.id),
    end: CANCELLED,
  },
  'cancelling an unpaid gig': {
    setup: async () => {
      const id = await unpaid();
      await sheet(id);
      return id;
    },
    act: (id) => h.orders.cancelOrder(id, ann.id),
    end: 'CANCELLED CANCELLED 0 0',
  },
  'cancelling a charged gig whose webhook is missing': {
    setup: async () => {
      const id = await unpaid();
      await sheet(id);
      h.stripe.paymentIntents.get((await h.order(id)).paymentIntentId).status = 'succeeded';
      return id;
    },
    act: (id) => h.orders.cancelOrder(id, ann.id),
    end: CANCELLED,
  },
  'a payment that lands after cancelling': {
    setup: async () => {
      const id = await unpaid();
      await sheet(id);
      await h.orders.cancelOrder(id, ann.id);
      return id;
    },
    act: succeeded,
    end: CANCELLED,
    told: { ann: /on its way back/ },
  },
  'an agreed cancel': {
    setup: async () => {
      const { id } = await h.acceptedOrder(ann, ben);
      await h.orders.cancelOrder(id, ann.id);
      return id;
    },
    act: (id) => h.orders.answerCancelRequest(id, ben.id, CancelAnswer.APPROVE),
    end: CANCELLED,
    told: { ann: /has been cancelled/ },
  },
  'an expired cancel request': {
    setup: async () => {
      const { id } = await h.acceptedOrder(ann, ben);
      await h.orders.cancelOrder(id, ann.id);
      await h.set(id, { cancelRequestedAt: ago(49) });
      return id;
    },
    act: () => h.orders.expireCancelRequests(),
    end: CANCELLED,
    told: { ann: /has been cancelled/, ben: /has been cancelled/ },
  },
  'confirming the work': {
    setup: async () => (await h.acceptedOrder(ann, ben)).id,
    act: (id) => h.orders.completeOrder(id, ann.id),
    end: PAID,
    told: { ben: /you were paid/ },
  },
  'the payment after 72 hours': {
    setup: async () => {
      const { id } = await h.acceptedOrder(ann, ben);
      await h.orders.markDone(id, ben.id);
      await h.set(id, { doneAt: ago(73) });
      return id;
    },
    act: () => h.orders.payUnansweredOrders(),
    end: PAID,
    told: { ann: /helper was paid/, ben: /you were paid/ },
  },
  'a verdict to refund': {
    setup: () => disputed('refund'),
    act: () => h.orders.settleDisputes(),
    end: CANCELLED,
    told: { ann: /refunded the requester/, ben: /refunded the requester/ },
  },
  'a verdict to pay': {
    setup: () => disputed('payout'),
    act: () => h.orders.settleDisputes(),
    end: PAID,
    told: { ann: /paid the helper/, ben: /paid the helper/ },
  },
  'the team deciding to refund': {
    setup: () => disputed('refund'),
    act: (id) => h.orders.resolveDispute(id, 'refund'),
    end: CANCELLED,
    told: { ann: /refunded the requester/, ben: /refunded the requester/ },
  },
  'the team removing a gig': {
    setup: async () => (await h.acceptedOrder(ann, ben)).id,
    act: (id) => h.orders.removeGig(id),
    end: CANCELLED,
    told: bothCancelled,
  },
  'a chargeback on a paid-out gig': {
    setup: async () => (await h.completedOrder(ann, ben)).id,
    act: (id) => bank(id, 'charge.dispute.created'),
    end: 'COMPLETED PAID_OUT 0 0',
    told: { ben: /on hold/ },
    // A refusal means the money has left the helper's balance: the bank is answered by hand
    leftToTeam: 'reverseTransfer refused',
  },
  'a chargeback won': {
    setup: chargedBack,
    act: (id) => bank(id, 'charge.dispute.closed', 'won'),
    end: PAID,
    told: { ben: /back in your balance/ },
  },
  'a chargeback lost on a held reward': {
    setup: async () => {
      const { id } = await h.acceptedOrder(ann, ben);
      await bank(id, 'charge.dispute.created');
      return id;
    },
    act: (id) => bank(id, 'charge.dispute.closed', 'lost'),
    // The bank took the money itself
    end: 'CANCELLED REFUNDED 0 0',
    told: { ann: /bank returned/, ben: /bank returned/ },
  },
  'the monthly payout': {
    setup: async () => (await h.completedOrder(ann, ben, 40)).id,
    act: async () => {
      (h.orders as any).payoutsDoneFor = null;
      await (h.orders as any).monthlyHelperPayouts(new Date('2031-01-01T10:00:00Z'));
    },
    end: PAID,
    told: { ben: /sent \$34\.00 to your bank/ },
  },
};

/** The next case's sweeps must not find this one, nor what other files left. */
async function leaveNothingDue() {
  await h.db.query(`UPDATE orders SET status = 'CANCELLED', "unsentTeamMail" = NULL WHERE status IN ('PENDING', 'ACCEPTED')`);
  await h.db.query(`UPDATE users SET "stripePayoutsEnabled" = false`);
  await h.db.query(`DELETE FROM monthly_payouts`);
}

const settle = () => new Promise((r) => setTimeout(r, 40));

/** Runs the scenario with one fault; returns what is wrong afterwards. */
async function play(s: Scenario, fault: { method: string; fault: Fault } | null): Promise<string[]> {
  [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
  const id = await s.setup();
  await settle();
  h.mails.length = 0;
  pushes = [];
  const wrong: string[] = [];
  const act = () =>
    s.act(id).catch((error) => {
      // Anything else is a 500, which the app puts in its own words
      if (error instanceof HttpException && /stripe|socket|connection|payment_?intent|idempot|undefined/i.test(error.message)) {
        wrong.push(`said "${error.message}"`);
      }
    });
  called = new Set();
  armed = fault?.method ? fault : null;
  if (fault && !fault.method) commitFault = fault.fault as 'rollback' | 'unheard';
  await act();
  if (armed) wrong.push('the fault never struck');
  armed = null;
  const struck = called;
  for (let round = 0; round < 2; round++) {
    await act();
    await sweeps();
    keys().clear();
    await act();
  }
  // Stripe also reports our own refunds
  const { paymentIntentId } = await h.order(id);
  if (h.stripe.refunds.some((r) => r.orderId === id)) {
    await h.webhook('charge.refunded', { payment_intent: paymentIntentId, refunded: true });
  }
  await sweeps();
  await settle();
  called = struck;
  commitFault = null;

  const order = await h.order(id);
  const refunds = h.refundsFor(order).length;
  const transfers = h.transfersFor(order);
  const net = transfers.length - h.stripe.reversals.filter((r) => r.orderId === id).length;
  const got = `${order.status} ${order.paymentStatus} ${refunds} ${net}`;
  const team = h.mails.filter((m) => m.to === 'team@example.com' && `${m.subject}\n${m.text}`.includes(id));
  if (refunds > 1) wrong.push(`refunded ${refunds} times`);
  if (net > 1 || net < 0 || (net && refunds)) wrong.push(`money: ${refunds} refunds, ${net} shares with the helper`);
  const toTeam = team.length && `${fault?.method} ${fault?.fault}` === s.leftToTeam;
  if (got !== s.end && !toTeam) wrong.push(`ended as "${got}", team ${team.length ? `mailed: ${team[0].subject}` : 'NOT mailed'}`);
  const heard = (u: User) =>
    [...pushes.filter((p) => p.to === u.id), ...h.mails.filter((m) => m.to === u.email)].map((m) => m.text).join(' | ');
  for (const [who, words] of Object.entries(s.told ?? {})) {
    const text = heard(who === 'ann' ? ann : ben);
    if (got === s.end && !words.test(text)) wrong.push(`${who} was not told (${text || 'nothing'})`);
  }
  if (!net && /you were paid/.test(heard(ben))) wrong.push('the helper was told of pay that is not there');
  if (s.end === PAID && /refunded the requester|has been cancelled/.test(heard(ann) + heard(ben))) wrong.push('told of a refund');
  await leaveNothingDue();
  return wrong;
}

it.each(Object.keys(SCENARIOS))('%s: every fault is recovered from', async (name) => {
  const s = SCENARIOS[name];
  expect(await play(s, null)).toEqual([]);
  const methods = [...called];
  const moving = methods.filter((m) => MOVES.includes(m));
  const failures: string[] = [];
  const run = async (method: string, fault: Fault) => {
    const wrong = await play(s, { method, fault });
    if (wrong.length) failures.push(`${method} ${fault}: ${wrong.join('; ')}`);
  };
  for (const method of methods) for (const fault of STRIPE_FAULTS) await run(method, fault);
  for (const method of moving) for (const fault of ['rollback', 'unheard'] as const) await run(method, fault);
  // Where no money call is made, the commit of the step itself fails
  if (!moving.length) {
    for (const fault of ['rollback', 'unheard'] as const) {
      await run('', fault);
    }
  }
  expect(failures).toEqual([]);
}, 60_000);

/** No money moves yet, but the other one has a deadline from here on, so they must hear of it. */
describe('a step without money, saved while the connection to the database breaks', () => {
  const accepted = async () => (await h.acceptedOrder(ann, ben)).id;
  const done = async () => {
    const id = await accepted();
    await h.orders.markDone(id, ben.id);
    return id;
  };
  const steps: Record<string, { setup(): Promise<string>; act(id: string): Promise<unknown>; to: () => User; says: RegExp }> = {
    accepting: { setup: async () => (await h.paidOrder(ann)).id, act: (id) => h.orders.acceptOrder(id, ben.id), to: () => ann, says: /accepted/ },
    'marking as done': { setup: accepted, act: (id) => h.orders.markDone(id, ben.id), to: () => ann, says: /within 72 hours/ },
    'reporting a problem': { setup: done, act: (id) => h.orders.disputeOrder(id, ann.id), to: () => ben, says: /within 24 hours/ },
    'asking to cancel': { setup: accepted, act: (id) => h.orders.cancelOrder(id, ann.id), to: () => ben, says: /48 hours/ },
    'declining to cancel': {
      setup: async () => {
        const id = await accepted();
        await h.orders.cancelOrder(id, ann.id);
        return id;
      },
      act: (id) => h.orders.answerCancelRequest(id, ben.id, CancelAnswer.DECLINE),
      to: () => ann,
      says: /cancel/,
    },
  };

  test.each(Object.keys(steps))('%s', async (name) => {
    const { setup, act, to, says } = steps[name];
    [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const id = await setup();
    await settle();
    pushes = [];

    commitFault = 'rollback';
    await expect(act(id)).rejects.toThrow('Connection terminated');
    await settle();
    expect(pushes).toEqual([]);

    commitFault = 'unheard';
    await act(id).catch(() => undefined);
    await act(id).catch(() => undefined);
    await settle();
    expect(pushes).toEqual([{ to: to().id, text: expect.stringMatching(says) }]);
  });
});
