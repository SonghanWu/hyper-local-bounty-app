/**
 * The Nth database statement, or the Nth Stripe call, of an operation fails
 * once: before it is done, or done with the answer lost. Then Stripe sends the
 * event again (or the person taps again) and the sweeps run. The end must be
 * the same as if nothing had failed.
 */
import axios from 'axios';
import { CancelAnswer } from '../src/orders/orders.service';
import { User } from '../src/users/user.entity';
import { arm, disarm, failEveryStep, install, nothingLocked, onlyTheNoteLost, quiet, sweeps, Trouble } from './fail-once';
import { Harness, HOUR } from './harness';

jest.setTimeout(120000);

let h: Harness;
let restore: () => void;

beforeAll(async () => {
  h = await Harness.start();
  restore = install(h);
});
afterAll(async () => {
  restore();
  await h.stop();
});

interface Ctx {
  ann: User;
  ben: User;
  id: string;
  /** Read in the setup: the test's own queries must not be the ones that fail. */
  pi?: string;
}
interface Op {
  setup: (c: Ctx) => Promise<void>;
  /** True once the caller needs no second try: Stripe got a 200, or the tap worked. */
  act: (c: Ctx) => Promise<boolean>;
}

const hook = async (type: string, object: object, more: object = {}) =>
  (await axios.post(`${h.url}/payments/webhook`, { type, data: { object }, ...more }, { validateStatus: () => true }))
    .status === 200;

const dispute = async (c: Ctx, type: string, status: string, extra: object = {}) =>
  hook(`charge.dispute.${type}`, {
    id: `dp_${c.id}`,
    payment_intent: (c.pi ??= (await h.order(c.id)).paymentIntentId),
    status,
    ...extra,
  });

const completed = async (c: Ctx) => {
  c.id = (await h.completedOrder(c.ann, c.ben)).id;
};
const payday = (day: string) => {
  (h.orders as any).payoutsDoneFor = null;
  return (h.orders as any).monthlyHelperPayouts(new Date(`${day}T10:00:00Z`));
};

const operations: Record<string, Op> = {
  'an inquiry becomes a chargeback': {
    setup: async (c) => {
      await completed(c);
      await dispute(c, 'created', 'warning_needs_response');
    },
    act: (c) => dispute(c, 'funds_withdrawn', 'needs_response'),
  },
  'a payout is returned': {
    setup: async (c) => {
      await completed(c);
      await payday('2031-01-01');
    },
    act: (c) =>
      hook('payout.failed', { id: `po_${c.id}`, amount: 1700 }, { account: c.ben.stripeAccountId }),
  },
  'a chargeback is lost after a partial refund': {
    setup: async (c) => {
      await completed(c);
      await hook('charge.refunded', {
        payment_intent: (await h.order(c.id)).paymentIntentId,
        refunded: false,
        amount_refunded: 500,
      });
      await dispute(c, 'created', 'needs_response', { amount: 1500 });
    },
    act: (c) => dispute(c, 'closed', 'lost', { amount: 1500 }),
  },
  'a dispute is prevented': {
    setup: async (c) => {
      await completed(c);
      await dispute(c, 'created', 'needs_response');
    },
    act: (c) => dispute(c, 'closed', 'prevented'),
  },
  'the helper declines a cancellation after 48 h, during a bank review': {
    setup: async (c) => {
      c.id = (await h.acceptedOrder(c.ann, c.ben)).id;
      await h.orders.cancelOrder(c.id, c.ann.id);
      await h.set(c.id, { cancelRequestedAt: new Date(Date.now() - 50 * HOUR) });
      await dispute(c, 'created', 'needs_response');
    },
    act: (c) =>
      h.orders.answerCancelRequest(c.id, c.ben.id, CancelAnswer.DECLINE).then(
        () => true,
        () => false,
      ),
  },
};

/** Everything that must not depend on the failure. */
async function outcome(c: Ctx) {
  await quiet();
  const o = await h.order(c.id);
  const name = (to: string) => (to === c.ann.email ? 'ann' : to === c.ben.email ? 'ben' : to);
  return {
    order: [o.status, o.paymentStatus, !!o.chargebackAt, !!o.cancelDeclinedAt, !!o.returnedAt, o.bankReturnedCents],
    money: [
      h.transfersFor(o).map((t) => t.amount),
      h.stripe.reversals.filter((r) => r.orderId === c.id).length,
      h.refundsFor(o).length,
    ],
    // Each mail once: a second one shows as an extra line
    mails: h.mails.map((m) => `${name(m.to)}: ${m.subject}`).sort(),
  };
}

async function run(op: Op, trouble: Trouble | null) {
  await h.db.query('TRUNCATE users, orders, monthly_payouts, team_notices, unsent_mails CASCADE');
  const c: Ctx = { ann: await h.user('Ann', false), ben: await h.user('Ben'), id: '' };
  await op.setup(c);
  await quiet();
  h.mails.length = 0;
  arm(trouble);
  const done = await op.act(c);
  await quiet();
  const hit = disarm();
  if (!done) await op.act(c);
  await sweeps(h);
  await sweeps(h);
  const result = await outcome(c);
  if (onlyTheNoteLost(hit)) result.mails = [...new Set(result.mails)];
  await nothingLocked(h, [c.id]);
  return { result, hit };
}

it.each(Object.keys(operations))('%s', async (name) => {
  await failEveryStep(name, (trouble) => run(operations[name], trouble));
}, 180_000);
