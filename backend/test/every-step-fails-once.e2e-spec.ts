/**
 * The Nth database statement, or the Nth Stripe call, of an operation fails
 * once: before it is done, or done with the answer lost. Then Stripe sends the
 * event again (or the person taps again) and the sweeps run. The end must be
 * the same as if nothing had failed.
 */
import axios from 'axios';
import { Client } from 'pg';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { FakeStripeGateway } from '../src/payments/stripe-gateway';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';

jest.setTimeout(120000);

type Target = 'db' | 'stripe';
let h: Harness;
let armed: { target: Target; after: boolean; n: number; seen: number; hit: string; unmarking: boolean } | null = null;
let lastSql = '';

const due = (target: Target, what: string) => {
  if (!armed || armed.target !== target || ++armed.seen !== armed.n) return false;
  armed.hit = what;
  // The mail has left but is still held: it goes again. Better twice than never.
  armed.unmarking = what.startsWith('DELETE FROM "unsent_mails"') || (what === 'COMMIT' && lastSql.startsWith('DELETE FROM "unsent_mails"'));
  return true;
};

const realQuery = Client.prototype.query as any;

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async () => undefined as any);
  (Client.prototype as any).query = function (this: any, ...args: any[]) {
    const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    const fails = typeof args[args.length - 1] !== 'function' && due('db', sql);
    lastSql = sql ?? '';
    if (!fails) return realQuery.apply(this, args);
    // Refused by the database: the transaction is aborted, as with any real error
    if (!armed!.after) return realQuery.call(this, 'SELECT 1/0');
    // Done, but the connection broke before the answer
    return realQuery.apply(this, args).then(() => {
      this.connection.stream.destroy();
      throw new Error('Connection terminated unexpectedly');
    });
  };
  const stripe = h.stripe as any;
  for (const name of Object.getOwnPropertyNames(FakeStripeGateway.prototype)) {
    if (['constructor', 'hear', 'once', 'constructWebhookEvent'].includes(name)) continue;
    const real = stripe[name];
    stripe[name] = (...args: any[]) => {
      if (!due('stripe', name)) return real.apply(stripe, args);
      const fail = () => {
        throw stripeError('StripeConnectionError', 'Stripe did not answer');
      };
      return armed!.after ? Promise.resolve(real.apply(stripe, args)).then(fail) : Promise.resolve().then(fail);
    };
  }
});
afterAll(async () => {
  (Client.prototype as any).query = realQuery;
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

const sweeps = async () => {
  // Mails held for later are due
  await h.db.query(`UPDATE unsent_mails SET since = since - interval '1 hour'`);
  await h.orders.settleDisputes();
  await h.orders.expireCancelRequests();
  await h.orders.payUnansweredOrders();
  await h.orders.retryTeamMails();
  await (h.orders as any).retryMails();
};
const quiet = () => new Promise((r) => setTimeout(r, 40));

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

async function run(op: Op, trouble: { target: Target; after: boolean; n: number } | null) {
  await h.db.query('TRUNCATE users, orders, monthly_payouts, team_notices, unsent_mails CASCADE');
  const c: Ctx = { ann: await h.user('Ann', false), ben: await h.user('Ben'), id: '' };
  await op.setup(c);
  await quiet();
  h.mails.length = 0;
  armed = trouble && { ...trouble, seen: 0, hit: '', unmarking: false };
  const done = await op.act(c);
  await quiet();
  const { hit = '', unmarking = false } = armed ?? {};
  armed = null;
  if (!done) await op.act(c);
  await sweeps();
  await sweeps();
  const result = await outcome(c);
  if (unmarking) result.mails = [...new Set(result.mails)];
  // No lock or transaction is left behind
  await h.db.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE NOWAIT', [c.id]);
  const [{ open }] = await h.db.query(
    `SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in%'`,
  );
  expect(open).toBe(0);
  return { result, hit };
}

it.each(Object.keys(operations))('%s', async (name) => {
  const op = operations[name];
  const { result: clean } = await run(op, null);
  const wrong: string[] = [];
  const points: Record<string, number> = {};
  for (const target of ['db', 'stripe'] as Target[]) {
    for (const after of [false, true]) {
      let n = 1;
      for (; n < 150; n++) {
        const { result, hit } = await run(op, { target, after, n });
        if (!hit) break;
        if (JSON.stringify(result) !== JSON.stringify(clean)) {
          wrong.push(`${target} #${n} ${after ? 'answer lost' : 'refused'} (${hit.slice(0, 90)}): ${JSON.stringify(result)}`);
        }
      }
      points[`${target} ${after ? 'after' : 'before'}`] = n - 1;
    }
  }
  process.stdout.write(`${name}: ${JSON.stringify(points)}\nclean: ${JSON.stringify(clean)}\n`);
  expect(wrong).toEqual([]);
});
