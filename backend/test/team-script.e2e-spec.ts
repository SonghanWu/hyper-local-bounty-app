import { ChildProcess, execFileSync, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { Order, OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

/**
 * scripts/resolve-dispute, compiled and run as the team runs it: its own process
 * on the test database. Its Stripe, mail and push calls come back here, so there
 * is one Stripe for both, and a call can be held or the process killed at it.
 */
jest.setTimeout(120000);

const BACKEND = join(__dirname, '..');
const DIST = join(BACKEND, 'dist');
const PRELOAD = join(tmpdir(), `pingig-script-stand-ins-${process.pid}.js`);

const STAND_INS = `
const dist = ${JSON.stringify(DIST)};
const { FakeStripeGateway } = require(dist + '/payments/stripe-gateway');
const { MailService } = require(dist + '/mail/mail.service');
const { NotificationsService } = require(dist + '/notifications/notifications.service');
let last = 0;
const waiting = new Map();
const ask = (what, args) => new Promise((resolve, reject) => {
  waiting.set(++last, { resolve, reject });
  process.send({ id: last, what, args });
});
process.on('message', ({ id, value, error }) => {
  const { resolve, reject } = waiting.get(id);
  if (error) reject(Object.assign(new Error(error.message), error));
  else resolve(value);
});
for (const name of Object.getOwnPropertyNames(FakeStripeGateway.prototype)) {
  if (['constructor', 'constructWebhookEvent', 'once'].includes(name)) continue;
  FakeStripeGateway.prototype[name] = (...args) => ask(name, args);
}
MailService.prototype.send = (to, subject, text) => ask('mail', [to, subject, text]);
NotificationsService.prototype.sendToUser = (to, title, body) => ask('push', [to, body]);
`;

type Hook = (call: string, perform: () => Promise<unknown>, child: ChildProcess) => Promise<unknown>;
interface Run {
  code: number | null;
  out: string;
  err: string;
}

let h: Harness;
let ann: User;
let ben: User;
let pushes: Array<{ to: string; body: string }> = [];
const running = new Set<ChildProcess>();

/** What the team types: node dist/scripts/resolve-dispute.js <orderId> <refund|payout> */
function script(args: string[], hook?: Hook): Promise<Run> {
  const child = spawn(process.execPath, ['-r', PRELOAD, 'dist/scripts/resolve-dispute.js', ...args], {
    cwd: BACKEND,
    // Without the editor's variables, which make some libraries print hints
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CLAUDE'))),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  running.add(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  child.on('message', async ({ id, what, args }: any) => {
    const perform = async () => {
      if (what === 'push') return void pushes.push({ to: args[0], body: args[1] });
      if (what === 'mail') return void h.mails.push({ to: args[0], subject: args[1], text: args[2] });
      return (h.stripe as any)[what](...args);
    };
    let answer: object;
    try {
      answer = { id, value: await (hook ? hook(what, perform, child) : perform()) };
    } catch (error) {
      answer = { id, error: { message: error.message, type: error.type } };
    }
    if (child.connected) child.send(answer, () => undefined);
  });
  return new Promise((resolve) =>
    child.on('close', (code) => {
      running.delete(child);
      resolve({ code, out, err });
    }),
  );
}

beforeAll(async () => {
  execFileSync(join(BACKEND, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.json'], { cwd: BACKEND });
  writeFileSync(PRELOAD, STAND_INS);
  h = await Harness.start();
  // The server's own pushes are counted together with the script's
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, body) => {
    pushes.push({ to, body });
  });
});
afterAll(async () => {
  running.forEach((child) => child.kill('SIGKILL'));
  await h.stop();
});
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
  pushes = [];
});

const settle = () => new Promise((r) => setTimeout(r, 250));
const problemReported = async () => {
  const order = await h.disputedOrder(ann, ben);
  await settle();
  h.mails.length = 0;
  pushes = [];
  return order;
};
const cancelDeclined = async () => {
  const order = await h.acceptedOrder(ann, ben);
  await h.orders.cancelOrder(order.id, ann.id);
  await h.orders.answerCancelRequest(order.id, ben.id, CancelAnswer.DECLINE);
  await settle();
  h.mails.length = 0;
  pushes = [];
  return order;
};

/** Cents that have left PinGig for each side. */
const money = (order: Order) => ({
  refunded: h.refundsFor(order).length * 2000,
  helper: h.transfersFor(order).reduce((sum, t) => sum + t.amount, 0),
});
const REFUND = { refunded: 2000, helper: 0 };
const PAYOUT = { refunded: 0, helper: 1700 };
const NOTHING = { refunded: 0, helper: 0 };

/** What each of the two got, by push and by email. */
const told = (user: User) => ({
  pushes: pushes.filter((p) => p.to === user.id).map((p) => p.body),
  mails: h.mails.filter((m) => m.to === user.email).map((m) => m.text),
});
const toldOnce = (words: string) => {
  for (const user of [ann, ben]) {
    const { pushes, mails } = told(user);
    expect([pushes.length, mails.length]).toEqual([1, 1]);
    expect(pushes[0]).toContain(words);
    expect(mails[0]).toContain(words);
  }
};
const toldNothing = () => expect([told(ann), told(ben)]).toEqual(Array(2).fill({ pushes: [], mails: [] }));

const ends = async (order: Order, outcome: 'refund' | 'payout') => {
  expect(await h.order(order.id)).toMatchObject(
    outcome === 'refund'
      ? { status: OrderStatus.CANCELLED, paymentStatus: OrderPaymentStatus.REFUNDED }
      : { status: OrderStatus.COMPLETED, paymentStatus: OrderPaymentStatus.PAID_OUT },
  );
  expect(money(order)).toEqual(outcome === 'refund' ? REFUND : PAYOUT);
};

describe('The team settles a dispute with the script', () => {
  it('refunds a reported problem, says so, and tells each of them once', async () => {
    const order = await problemReported();
    const run = await script([order.id, 'refund']);
    expect(run).toMatchObject({ code: 0, err: '' });
    expect(run.out).toContain(`Order ${order.id}: CANCELLED, payment REFUNDED`);
    await ends(order, 'refund');
    toldOnce('refunded the requester');
  });

  it('pays a declined cancellation; running it again, either way, changes nothing', async () => {
    const order = await cancelDeclined();
    const run = await script([order.id, 'payout']);
    expect(run.code).toBe(0);
    expect(run.out).toContain(`Order ${order.id}: COMPLETED, payment PAID_OUT`);
    for (const outcome of ['payout', 'refund']) {
      const again = await script([order.id, outcome]);
      expect(again.code).toBe(1);
      expect(again.err).toContain('no open dispute');
    }
    await ends(order, 'payout');
    toldOnce('paid the helper');
  });

  it('pays the helper who took over, though the requester last looked at the one before', async () => {
    const order = await h.acceptedOrder(ann, ben);
    expect((await h.http('GET', `/orders/${order.id}`, { as: ann })).status).toBe(200);
    await h.orders.cancelOrder(order.id, ben.id);
    const cat = await h.user('Cat');
    await h.orders.acceptOrder(order.id, cat.id);
    await h.orders.markDone(order.id, cat.id);
    await h.orders.disputeOrder(order.id, ann.id);
    const run = await script([order.id, 'payout']);
    expect(run).toMatchObject({ code: 0, err: '' });
    await ends(order, 'payout');
  });

  it('a wrong id or a mistyped command fails loudly and touches nothing', async () => {
    const order = await problemReported();
    const nobody = randomUUID();
    const runs = await Promise.all([
      script([nobody, 'refund']),
      script([order.id.slice(0, -1), 'payout']),
      script(['refund', order.id]),
      script([order.id, 'Refund']),
    ]);
    expect(runs.map((r) => r.code)).toEqual([1, 1, 1, 1]);
    expect(runs[0].err).toContain(`Order with ID ${nobody} not found`);
    expect(runs[2].err).toContain('Usage');
    expect(runs[3].err).toContain('Usage');
    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
    expect(money(order)).toEqual(NOTHING);
    toldNothing();
  });

  it('is refused for a gig in every state without an open dispute, and during a chargeback', async () => {
    const gigs: Array<[string, Order, string]> = [];
    const add = async (state: string, order: Order, says = 'no open dispute') => gigs.push([state, order, says]);

    const unpaid = await h.orders.createOrder(ann.id, {
      title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9,
    });
    await add('not paid', unpaid);
    await add('open', await h.paidOrder(ann));
    await add('accepted', await h.acceptedOrder(ann, ben));
    const done = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(done.id, ben.id);
    await add('done, waiting for the requester', done);
    const asked = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(asked.id, ann.id);
    await add('cancel asked, not answered', asked);
    await add('completed', await h.completedOrder(ann, ben));
    const cancelled = await h.paidOrder(ann);
    await h.orders.cancelOrder(cancelled.id, ann.id);
    await add('cancelled', cancelled);
    const confirmed = await problemReported();
    await h.orders.completeOrder(confirmed.id, ann.id);
    await add('reported, then confirmed', confirmed);
    const backedOut = await problemReported();
    await h.orders.cancelOrder(backedOut.id, ben.id);
    await add('reported, then the helper backed out', backedOut);
    const frozen = await problemReported();
    await h.webhook('charge.dispute.created', { id: 'dp_frozen', payment_intent: frozen.paymentIntentId });
    await add('reported, bank reviewing', frozen, 'on hold');
    const lost = await problemReported();
    for (const [type, status] of [['created', undefined], ['closed', 'lost']]) {
      await h.webhook(`charge.dispute.${type}`, { id: 'dp_lost', payment_intent: lost.paymentIntentId, status });
    }
    await add('reported, chargeback lost', lost);

    await settle();
    const snapshot = async () =>
      Promise.all(
        gigs.map(async ([state, order]) => {
          const o = await h.order(order.id);
          return { state, status: o.status, payment: o.paymentStatus, ...money(o) };
        }),
      );
    const before = await snapshot();
    h.mails.length = 0;
    pushes = [];

    const tries = gigs.flatMap(([state, order, says]) =>
      ['refund', 'payout'].map((outcome) => ({ state, outcome, says, id: order.id })),
    );
    const wrong: string[] = [];
    for (let i = 0; i < tries.length; i += 4) {
      await Promise.all(
        tries.slice(i, i + 4).map(async (t) => {
          const run = await script([t.id, t.outcome]);
          if (run.code !== 1 || !run.err.includes(t.says)) wrong.push(`${t.state}/${t.outcome}: ${run.code} ${run.err}`);
        }),
      );
    }
    expect(wrong).toEqual([]);
    expect(await snapshot()).toEqual(before);
    toldNothing();
  });

  it('two people running it at once move the money one way and tell each person once', async () => {
    for (const [first, second] of [['refund', 'payout'], ['payout', 'refund'], ['refund', 'refund'], ['payout', 'payout']]) {
      const order = await problemReported();
      // Whoever gets to Stripe first stays there while the other one arrives
      const slow: Hook = async (call, perform) => {
        if (call === 'refundPaymentIntent' || call === 'createTransfer') await new Promise((r) => setTimeout(r, 1500));
        return perform();
      };
      const runs = await Promise.all([first, second].map((outcome) => script([order.id, outcome], slow)));
      expect(runs.map((r) => r.code).sort()).toEqual([0, 1]);
      const winner = [first, second][runs.findIndex((r) => r.code === 0)] as 'refund' | 'payout';
      await ends(order, winner);
      toldOnce(winner === 'refund' ? 'refunded the requester' : 'paid the helper');
    }
  });
});

describe('The script and the server at the same time', () => {
  const judge = () => h.orders.disputeJudge!;

  it('the team decides while the judge is thinking: the judge’s answer is dropped quietly', async () => {
    await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL');
    for (const [team, ai] of [['refund', 'payout'], ['payout', 'refund']] as const) {
      const order = await problemReported();
      let run: Run;
      const thinking = jest.spyOn(judge(), 'judge').mockImplementationOnce(async () => {
        run = await script([order.id, team]);
        return { decision: ai, confidence: 0.99, reason: 'late' };
      });
      await h.orders.settleDisputes();
      await settle();
      expect(thinking).toHaveBeenCalledTimes(1);
      thinking.mockRestore();
      expect(run!.code).toBe(0);
      await ends(order, team);
      toldOnce(team === 'refund' ? 'refunded the requester' : 'paid the helper');
      expect(h.mails.filter((m) => m.to === 'team@example.com')).toEqual([]);
    }
  });

  it('the judge and the timers decide while the script is paying: still one decision', async () => {
    await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL');
    for (const [team, ai, make] of [
      ['refund', 'payout', problemReported],
      ['payout', 'refund', cancelDeclined],
    ] as const) {
      const order = await make();
      // Old enough for every timer, had there been no dispute
      await h.set(
        order.id,
        order.doneAt
          ? { doneAt: new Date(Date.now() - 100 * HOUR) }
          : { cancelRequestedAt: new Date(Date.now() - 100 * HOUR), cancelDeclinedAt: new Date(Date.now() - 30 * HOUR) },
      );
      const quick = jest.spyOn(judge(), 'judge').mockResolvedValue({ decision: ai, confidence: 0.99, reason: 'quick' });
      let sweeps: Promise<unknown>;
      const run = await script([order.id, team], async (call, perform) => {
        if (!sweeps && (call === 'refundPaymentIntent' || call === 'createTransfer')) {
          sweeps = Promise.all([
            h.orders.settleDisputes(),
            h.orders.payUnansweredOrders(),
            h.orders.expireCancelRequests(),
          ]);
          await new Promise((r) => setTimeout(r, 1000)); // they now wait for the gig
        }
        return perform();
      });
      await sweeps!;
      await settle();
      expect(run.code).toBe(0);
      await ends(order, team);
      toldOnce(team === 'refund' ? 'refunded the requester' : 'paid the helper');
      expect(h.mails.filter((m) => m.to === 'team@example.com')).toEqual([]);
      quick.mockRestore();
    }
  });
});

describe('The script is killed halfway', () => {
  /** Stripe does its part, and the process dies before it hears of it. */
  const dieAt = (stripeCall: string): Hook => async (call, perform, child) => {
    const value = await perform();
    if (call === stripeCall) {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('close', r));
    }
    return value;
  };

  it('during a refund: running it again finishes, with one refund', async () => {
    const order = await problemReported();
    expect((await script([order.id, 'refund'], dieAt('refundPaymentIntent'))).code).toBeNull();
    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
    toldNothing();
    expect((await script([order.id, 'refund'])).code).toBe(0);
    await ends(order, 'refund');
    toldOnce('refunded the requester');
  });

  it('during a refund: a payout is then refused, before Stripe tells us of the refund', async () => {
    const order = await problemReported();
    await script([order.id, 'refund'], dieAt('refundPaymentIntent'));
    const payout = await script([order.id, 'payout']);
    expect(payout.code).toBe(1);
    expect(payout.err).toContain('already refunded');
    expect(h.stripe.transfers.filter((t) => t.orderId === order.id)).toHaveLength(0);
    toldNothing();

    expect((await script([order.id, 'refund'])).code).toBe(0);
    await ends(order, 'refund');
  });

  it('during a payout: a refund is then refused, and a payout a day later pays once', async () => {
    const order = await problemReported();
    await script([order.id, 'payout'], dieAt('createTransfer'));
    (h.stripe as any).usedKeys.clear(); // Stripe forgets them after a day

    const refund = await script([order.id, 'refund']);
    expect(refund.code).toBe(1);
    expect(refund.err).toContain('already paid');
    expect(money(order)).toEqual(PAYOUT);
    toldNothing();

    expect((await script([order.id, 'payout'])).code).toBe(0);
    await ends(order, 'payout');
    toldOnce('paid the helper');
  });

  it('during a refund, and Stripe’s notice comes first: run again, it is refused and both already know', async () => {
    const order = await problemReported();
    await script([order.id, 'refund'], dieAt('refundPaymentIntent'));
    await h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: true });
    await settle();
    const again = await script([order.id, 'refund']);
    expect(again.code).toBe(1);
    await ends(order, 'refund');
    toldOnce('reward refunded');
  });
});
