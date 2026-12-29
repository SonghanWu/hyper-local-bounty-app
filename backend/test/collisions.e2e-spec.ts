import { Logger } from '@nestjs/common';
import { LocationGateway } from '../src/location/location.gateway';
import { Order } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

/**
 * Two conflicting things at the same moment. The result (gig, money, who was
 * told what) must be what one of the two orders gives when done one by one.
 */
let h: Harness;
let told: Array<{ to: string; orderId: string; status: string }>;
let errors: string[];

beforeAll(async () => {
  h = await Harness.start();
  told = [];
  errors = [];
  jest.spyOn(h.get(LocationGateway), 'sendOrderAcceptedNotification').mockImplementation((to, data) => {
    told.push({ to, orderId: data.orderId, status: data.status });
  });
  jest.spyOn(Logger.prototype, 'error').mockImplementation((message: any) => {
    errors.push(String(message));
  });
  // The judge takes a moment, so things can happen while it thinks
  const judge = h.orders.disputeJudge.judge.bind(h.orders.disputeJudge);
  jest.spyOn(h.orders.disputeJudge, 'judge').mockImplementation(async (input) => {
    await pause(15);
    return judge(input);
  });
});
afterAll(() => h.stop());

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

interface Gig {
  id: string;
  requester: User;
  helper: User;
  stranger: User;
}
type Setup = (gig: Omit<Gig, 'id'>) => Promise<string>;

const accepted = (columns: Partial<Order> = {}): Setup => async ({ requester, helper }) => {
  const { id } = await h.acceptedOrder(requester, helper);
  if (Object.keys(columns).length) await h.set(id, columns);
  return id;
};
const unpaid: Setup = async ({ requester }) =>
  (
    await h.orders.createOrder(requester.id, {
      title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9,
    })
  ).id;
const disputed = (marker: string): Setup => async (gig) => {
  const id = await accepted({ doneAt: ago(30), disputedAt: ago(25) })(gig);
  await h.say(await h.order(id), gig.requester, marker);
  return id;
};

const STATES: Record<string, Setup> = {
  unpaid,
  'unpaid with a payment started': async (gig) => {
    const id = await unpaid(gig);
    await h.payments.preparePayment(await h.order(id), gig.requester);
    return id;
  },
  open: async ({ requester }) => (await h.paidOrder(requester)).id,
  accepted: accepted(),
  done: accepted({ doneAt: ago(1) }),
  'done 73 hours ago': accepted({ doneAt: ago(73) }),
  'cancel requested': accepted({ cancelRequestedAt: ago(1) }),
  'cancel requested 49 hours ago': accepted({ cancelRequestedAt: ago(49) }),
  'disputed, judge says refund': disputed('[fake:refund]'),
  'disputed, judge says pay': disputed('[fake:payout]'),
  completed: async ({ requester, helper }) => (await h.completedOrder(requester, helper)).id,
  'on hold by the bank': async (gig) => {
    const id = await accepted()(gig);
    await bank('charge.dispute.created')({ id, ...gig });
    return id;
  },
};

const http = async (method: string, path: string, as: User, body: object = {}) =>
  (await h.http(method, path, { as, body })).status;
const post = (who: 'requester' | 'helper' | 'stranger', action: string) => (g: Gig) =>
  http('POST', `/orders/${g.id}/${action}`, g[who]);
const event = async (g: Gig, type: string, object: (order: Order) => Record<string, unknown>) => {
  const status = await h.webhook(type, object(await h.order(g.id)));
  if (status >= 500) throw new Error(`${type} broke the server`);
  return status;
};
const bank = (type: string, extra = {}) => (g: Gig) =>
  event(g, type, (o) => ({ id: `dp_${o.id}`, payment_intent: o.paymentIntentId, refunded: true, ...extra }));

const ACTIONS: Record<string, (gig: Gig) => Promise<unknown>> = {
  accept: post('stranger', 'accept'),
  edit: (g) => http('PUT', `/orders/${g.id}`, g.requester, { title: 'Carry 3 boxes' }),
  'cancel by the requester': post('requester', 'cancel'),
  'drop out': post('helper', 'cancel'),
  'mark done': post('helper', 'mark-done'),
  confirm: post('requester', 'complete'),
  dispute: post('requester', 'dispute'),
  approve: post('helper', 'cancel-request/approve'),
  decline: post('helper', 'cancel-request/decline'),
  'open payment sheet': (g) => http('POST', `/payments/orders/${g.id}/payment-sheet`, g.requester),
  'payment arrives': async (g) => {
    const before = await h.order(g.id);
    // Without a started payment there is nothing Stripe could report
    if (!before.paymentIntentId) return 200;
    return event(g, 'payment_intent.succeeded', (o) => ({
      id: o.paymentIntentId, latest_charge: `ch_${o.id}`, metadata: { orderId: o.id },
    }));
  },
  chargeback: bank('charge.dispute.created'),
  'chargeback won': bank('charge.dispute.closed', { status: 'won' }),
  'chargeback lost': bank('charge.dispute.closed', { status: 'lost' }),
  'refunded in Stripe': bank('charge.refunded'),
  'block the helper': (g) => http('POST', '/safety/blocks', g.requester, { userId: g.helper.id }),
  'block the newcomer': (g) => http('POST', '/safety/blocks', g.requester, { userId: g.stranger.id }),
  'requester deletes account': (g) => http('DELETE', '/users/me', g.requester),
  'helper deletes account': (g) => http('DELETE', '/users/me', g.helper),
  'newcomer deletes account': (g) => http('DELETE', '/users/me', g.stranger),
  'cancel deadline sweep': () => h.orders.expireCancelRequests(),
  'payment deadline sweep': () => h.orders.payUnansweredOrders(),
  'judge finishes': () => h.orders.settleDisputes(),
};

const BANK = ['chargeback', 'refunded in Stripe'];
/** What can happen to a gig in each state; every two of them are fired together. */
const TOGETHER: Record<string, string[]> = {
  unpaid: ['open payment sheet', 'edit', 'cancel by the requester', 'requester deletes account'],
  'unpaid with a payment started': ['payment arrives', 'open payment sheet', 'edit', 'cancel by the requester'],
  open: [
    'accept', 'edit', 'cancel by the requester', 'payment arrives', ...BANK,
    'block the newcomer', 'newcomer deletes account', 'requester deletes account',
  ],
  accepted: [
    'confirm', 'cancel by the requester', 'drop out', 'mark done', ...BANK,
    'block the helper', 'helper deletes account', 'requester deletes account',
  ],
  done: ['confirm', 'dispute', 'drop out', ...BANK],
  'done 73 hours ago': ['payment deadline sweep', 'confirm', 'dispute', 'drop out', ...BANK],
  'cancel requested': ['approve', 'decline', 'confirm', 'drop out', ...BANK],
  'cancel requested 49 hours ago': [
    'cancel deadline sweep', 'approve', 'decline', 'confirm', 'drop out', 'cancel by the requester', ...BANK,
  ],
  'disputed, judge says refund': ['judge finishes', 'confirm', 'drop out', ...BANK],
  'disputed, judge says pay': ['judge finishes', 'confirm', 'drop out', ...BANK],
  completed: ['chargeback', 'refunded in Stripe', 'helper deletes account'],
  'on hold by the bank': ['chargeback won', 'chargeback lost', 'drop out', 'cancel by the requester', 'confirm'],
};

/** Everything a person could notice afterwards. */
async function outcome(g: Gig) {
  const o = await h.order(g.id);
  const name = (id: string | null) =>
    ['requester', 'helper', 'stranger'].find((who) => g[who].id === id) ?? null;
  const users = await h.db.getRepository(User).findByIds([g.requester.id, g.helper.id, g.stranger.id]);
  return {
    status: o.status,
    payment: o.paymentStatus,
    helper: name(o.helperId),
    title: o.title,
    marks: (['doneAt', 'disputedAt', 'cancelRequestedAt', 'cancelDeclinedAt', 'chargebackAt'] as const).filter(
      (column) => o[column],
    ),
    transfers: h.transfersFor(o).length,
    reversals: h.stripe.reversals.filter((r) => r.orderId === o.id).length,
    refunds: h.refundsFor(o).length,
    deleted: users.filter((u) => u.deletedAt).map((u) => name(u.id)).sort(),
    told: told.filter((t) => t.orderId === o.id).map((t) => `${name(t.to)}: ${t.status}`).sort(),
    team: h.mails.filter((m) => m.to === 'team@example.com' && m.text.includes(o.id)).map((m) => m.subject).sort(),
  };
}

async function trial(state: string, run: (gig: Gig) => Promise<unknown>) {
  const people = { requester: await h.user('Ann'), helper: await h.user('Ben'), stranger: await h.user('Cat') };
  const id = await STATES[state](people);
  const gig = { id, ...people };
  told.length = 0;
  errors.length = 0;
  await run(gig);
  const result = await outcome(gig);
  // The reward goes one way, once
  expect(result.transfers - result.reversals + result.refunds).toBeLessThanOrEqual(1);
  expect(errors.filter((e) => /deadlock|serializ|duplicate key/i.test(e))).toEqual([]);
  return result;
}

const PAIRS = Object.entries(TOGETHER).flatMap(([state, actions]) =>
  actions.flatMap((a, i) => actions.slice(i + 1).map((b): [string, string, string] => [state, a, b])),
// Past a deadline only the sweep is new; the other pairs are tried before it
).filter(([state, a]) => !state.includes('hours ago') || a.endsWith('sweep'));

describe('Two things at the same moment', () => {
  it.each(PAIRS)('%s: "%s" and "%s"', async (state, a, b) => {
    const [first, second] = [ACTIONS[a], ACTIONS[b]];
    const oneByOne = [
      await trial(state, async (g) => { await first(g); await second(g); }),
      await trial(state, async (g) => { await second(g); await first(g); }),
    ];
    for (const [x, y, gap] of [[first, second, 0], [second, first, 0], [first, second, 8], [second, first, 8]] as const) {
      const together = await trial(state, (g) => Promise.all([x(g), pause(gap).then(() => y(g))]));
      expect(oneByOne).toContainEqual(together);
    }
  }, 20000);
});
