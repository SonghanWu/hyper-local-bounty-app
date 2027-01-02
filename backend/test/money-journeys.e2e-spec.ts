import { User } from '../src/users/user.entity';
import { Order } from '../src/orders/order.entity';
import { LIMITS } from '../src/orders/fair-use';
import { Harness, HOUR } from './harness';

// They post, cancel and accept more in one journey than the rules allow in a day
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/**
 * Several people using PinGig for a few weeks, in an order drawn from a seed.
 * After every step the money and the gigs must still add up. A failure prints
 * the seed; JOURNEY_SEEDS=7 or JOURNEY_SEEDS=1,2,3 runs other ones.
 */
const SEEDS = (process.env.JOURNEY_SEEDS ?? '1,2,3,4,5,6').split(',').map(Number);
const STEPS = Number(process.env.JOURNEY_STEPS ?? 130);

let h: Harness;

/** mulberry32: small, seeded, the same on every machine. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, of: <T>(list: T[]) => list[int(list.length)] };
}

/** Time passes for these gigs: every running deadline moves into the past. */
async function advance(ids: string[], hours: number) {
  const columns = ['acceptedAt', 'doneAt', 'disputedAt', 'cancelRequestedAt', 'cancelDeclinedAt'];
  await h.db.query(
    `UPDATE orders SET ${columns.map((c) => `"${c}" = "${c}" - make_interval(hours => $2)`).join(', ')}
     WHERE id = ANY($1::uuid[])`,
    [ids, hours],
  );
}

const sweeps = {
  cancelTimeouts: () => h.orders.expireCancelRequests(),
  autoPay: () => h.orders.payUnansweredOrders(),
  aiReview: () => h.orders.settleDisputes(),
};

describe('Real money', () => {
  beforeAll(async () => {
    h = await Harness.start();
    // Like Stripe, unlike the stand-in: a paid intent can't be cancelled
    const cancel = h.stripe.cancelPaymentIntent.bind(h.stripe);
    jest.spyOn(h.stripe, 'cancelPaymentIntent').mockImplementation(async (id) => {
      if (h.stripe.paymentIntents.get(id)?.status === 'succeeded') throw new Error('already paid');
      return cancel(id);
    });
  });
  afterAll(() => h.stop());

  interface Gig {
    id: string;
    requester: User;
    cents: number;
    charged: boolean;
    /** The card was charged but Stripe's webhook hasn't arrived. */
    late: boolean;
    chargeback: 'none' | 'open' | 'won' | 'lost';
    disputeId?: string;
    /** A lost chargeback sent the money back to the requester's bank. */
    bankReturned: boolean;
  }

  const paymentIntent = async (id: string) => (await h.order(id)).paymentIntentId;
  const succeeded = async (id: string) =>
    h.webhook('payment_intent.succeeded', {
      id: await paymentIntent(id),
      latest_charge: `ch_${id}`,
      metadata: { orderId: id },
    });
  const charge = async (gig: Gig) => {
    const pi = h.stripe.paymentIntents.get(await paymentIntent(gig.id));
    if (!pi || pi.status !== 'requires_payment_method') return false;
    pi.status = 'succeeded';
    gig.charged = true;
    return true;
  };

  async function check(gigs: Gig[]) {
    for (const gig of gigs) {
      const o: Order = await h.order(gig.id);
      const fee = Math.round(gig.cents * 0.15);
      const refunds = h.refundsFor(o).length;
      const transfers = h.transfersFor(o);
      const reversals = h.stripe.reversals.filter((r) => r.orderId === o.id).length;
      const toHelper = transfers.length - reversals;
      const state = `${o.status}/${o.paymentStatus}`;
      const facts = { gig: o.id, state, refunds, transfers: transfers.length, reversals, chargeback: gig.chargeback };
      const must = (ok: boolean, rule: string) => {
        if (!ok) throw new Error(`${rule}: ${JSON.stringify(facts)}`);
      };

      const allowed: Record<string, string[]> = {
        PENDING: ['REQUIRES_PAYMENT', 'PAID'],
        ACCEPTED: ['PAID'],
        COMPLETED: ['PAID_OUT'],
        CANCELLED: ['REFUNDED', 'CANCELLED', ...(gig.chargeback !== 'none' ? ['PAID'] : [])],
      };
      must(allowed[o.status].includes(o.paymentStatus), 'status and payment status disagree');
      must(o.status !== 'PENDING' || !o.helperId, 'an open gig still has a helper');
      must(o.status !== 'ACCEPTED' || !!o.helperId, 'an accepted gig has no helper');
      must(!!o.chargebackAt === (gig.chargeback === 'open'), 'the chargeback hold is wrong');
      must(refunds <= 1, 'refunded twice');
      must(toHelper === 0 || toHelper === 1, 'helper paid twice or debited twice');
      must(refunds === 0 || toHelper === 0, 'both refunded and paid');
      must(!gig.bankReturned || refunds === 0, 'returned by the bank and refunded too');
      must(transfers.every((t) => t.amount === gig.cents - fee), 'helper got the wrong share');

      // Where the requester's money is now
      const paidIn = gig.charged ? gig.cents : 0;
      const refunded = refunds * gig.cents;
      if (o.paymentStatus === 'PAID') {
        must(paidIn === gig.cents && !refunded && !toHelper, 'held money is missing');
      } else if (o.paymentStatus === 'PAID_OUT') {
        const clawedBack = gig.chargeback === 'open' || gig.chargeback === 'lost';
        must(paidIn === gig.cents && !refunded && toHelper === (clawedBack && reversals ? 0 : 1), 'payout does not add up');
      } else if (o.paymentStatus === 'REFUNDED') {
        must(paidIn === (gig.bankReturned ? gig.cents : refunded) && !toHelper, 'refund does not add up');
      } else if (!gig.late) {
        must(!paidIn && !refunded && !toHelper, 'money taken for a gig that shows unpaid');
      }
    }
  }

  it.each(SEEDS)('journey %d', async (seed) => {
    const r = random(seed);
    const people = async (prefix: string, payouts: boolean) =>
      Promise.all([0, 1, 2].map((i) => h.user(`${prefix}${i}`, payouts)));
    const requesters = await people('Req', false);
    const helpers = await people('Help', true);
    const gigs: Gig[] = [];
    const log: string[] = [];
    const delivered: Array<{ gig: Gig; type: string; object: Record<string, unknown> }> = [];
    let month = 0;

    const note = (step: string) => log.push(`${log.length + 1}. ${step}`);
    const deliver = async (gig: Gig, type: string, object: Record<string, unknown>) => {
      expect(await h.webhook(type, object)).toBe(200);
      delivered.push({ gig, type, object });
    };
    const tap = async (who: User, gig: Gig, action: string) => {
      const res = await h.http('POST', `/orders/${gig.id}/${action}`, { as: who });
      note(`${who.name} ${action} #${gigs.indexOf(gig)} -> ${res.status}`);
    };
    const post = async () => {
      const requester = r.of(requesters);
      const reward = 10 + r.int(191) + r.of([0, 0.01, 0.33, 0.5, 0.99]) * (r.int(2) || 0);
      const rewardAmount = Math.min(200, Math.round(reward * 100) / 100);
      const res = await h.http('POST', '/orders', {
        as: requester,
        body: { title: 'Carry boxes', rewardAmount, latitude: 40.8, longitude: -73.9 },
      });
      expect(res.status).toBe(201);
      const gig: Gig = {
        id: res.body.order.id,
        requester,
        cents: Math.round(rewardAmount * 100),
        charged: false,
        late: false,
        chargeback: 'none',
        bankReturned: false,
      };
      gigs.push(gig);
      await h.http('POST', `/payments/orders/${gig.id}/payment-sheet`, { as: requester });
      note(`${requester.name} posts #${gigs.length - 1} for $${rewardAmount}`);
    };

    /** What the people involved, or the bank, might do with this gig now. */
    const moves = async (gig: Gig): Promise<Array<[number, () => Promise<unknown>]>> => {
      const o = await h.order(gig.id);
      const i = gigs.indexOf(gig);
      const helper = helpers.find((x) => x.id === o.helperId);
      const list: Array<[number, () => Promise<unknown>]> = [];
      const add = (weight: number, run: () => Promise<unknown>) => list.push([weight, run]);
      const chargeback = async () => {
        gig.chargeback = 'open';
        gig.disputeId = `dp_${gig.id}_${Math.floor(r.next() * 1e9)}`;
        note(`bank opens a chargeback on #${i}`);
        await deliver(gig, 'charge.dispute.created', { id: gig.disputeId, payment_intent: o.paymentIntentId });
      };

      if (gig.late) {
        add(5, async () => {
          gig.late = false;
          note(`late payment webhook for #${i}`);
          await succeeded(gig.id);
        });
        if (o.paymentStatus === 'REQUIRES_PAYMENT') {
          add(2, async () => {
            gig.late = false;
            note(`app asks to pay #${i} again`);
            await h.http('POST', `/payments/orders/${gig.id}/payment-sheet`, { as: gig.requester });
          });
          add(3, () => tap(gig.requester, gig, 'cancel'));
        }
        return list;
      }
      if (o.status === 'PENDING' && o.paymentStatus === 'REQUIRES_PAYMENT') {
        add(8, async () => {
          if (!(await charge(gig))) return;
          note(`#${i} is paid`);
          await deliver(gig, 'payment_intent.succeeded', {
            id: o.paymentIntentId,
            latest_charge: `ch_${gig.id}`,
            metadata: { orderId: gig.id },
          });
        });
        add(3, async () => {
          if (!(await charge(gig))) return;
          gig.late = true;
          note(`#${i} is paid, webhook delayed`);
        });
        add(1, () => tap(gig.requester, gig, 'cancel'));
      }
      if (o.status === 'PENDING' && o.paymentStatus === 'PAID') {
        add(8, () => tap(r.of(helpers), gig, 'accept'));
        add(1, () => tap(gig.requester, gig, 'cancel'));
      }
      if (o.status === 'ACCEPTED') {
        add(1, () => tap(helper, gig, 'cancel'));
        add(3, () => tap(gig.requester, gig, 'cancel'));
        if (o.cancelRequestedAt && !o.cancelDeclinedAt) {
          add(2, () => tap(helper, gig, 'cancel-request/approve'));
          add(3, () => tap(helper, gig, 'cancel-request/decline'));
        }
        add(o.doneAt ? 0 : 5, () => tap(helper, gig, 'mark-done'));
        add(2, () => tap(gig.requester, gig, 'complete'));
        if (o.doneAt && !o.disputedAt) add(4, () => tap(gig.requester, gig, 'dispute'));
        if (o.disputedAt || o.cancelDeclinedAt) {
          add(4, async () => {
            const marker = r.of(['[fake:payout]', '[fake:refund]', 'I was there']);
            note(`chat on #${i}: ${marker}`);
            await h.say(o, r.of([helper, gig.requester]), marker);
          });
          add(2, async () => {
            const outcome = r.of(['refund', 'payout'] as const);
            note(`team settles #${i}: ${outcome}`);
            await h.orders.resolveDispute(gig.id, outcome).catch((e) => note(`refused: ${e.message}`));
          });
        }
        // A deadline runs out just as someone taps
        if (o.doneAt || o.cancelRequestedAt) {
          add(3, async () => {
            await advance([gig.id], 73);
            const [who, action] = r.of<[User, string]>([
              [gig.requester, 'dispute'],
              [gig.requester, 'complete'],
              [gig.requester, 'cancel'],
              [helper, 'cancel'],
              [helper, 'cancel-request/decline'],
              [helper, 'cancel-request/approve'],
            ]);
            note(`73h pass on #${i}; sweeps run as ${who.name} taps ${action}`);
            await Promise.all([sweeps.autoPay(), sweeps.cancelTimeouts(), tap(who, gig, action)]);
          });
        }
      }
      if (gig.charged && gig.chargeback === 'none' && ['PAID', 'PAID_OUT'].includes(o.paymentStatus)) {
        add(o.status === 'COMPLETED' ? 3 : 1, chargeback);
      }
      if (gig.chargeback === 'open') {
        add(5, async () => {
          const status = r.of(['won', 'lost']);
          gig.chargeback = status as 'won' | 'lost';
          if (status === 'lost' && o.paymentStatus === 'PAID') gig.bankReturned = true;
          note(`bank closes the chargeback on #${i}: ${status}`);
          await deliver(gig, 'charge.dispute.closed', { id: gig.disputeId, payment_intent: o.paymentIntentId, status });
        });
      }
      return list;
    };

    try {
      for (let step = 0; step < STEPS; step++) {
        const roll = r.next();
        if (!gigs.length || (roll < 0.14 && gigs.length < 20)) {
          await post();
        } else if (roll < 0.22) {
          const hours = r.of([1, 12, 25, 49, 73, 24 * 7]);
          note(`${hours}h pass`);
          await advance(gigs.map((g) => g.id), hours);
        } else if (roll < 0.3) {
          const names = Object.keys(sweeps) as Array<keyof typeof sweeps>;
          const name = r.of(names);
          note(`sweep ${name}, twice at once`);
          await Promise.all([sweeps[name](), sweeps[name]()]);
        } else if (roll < 0.33) {
          const first = new Date(Date.UTC(2027, month++, 1));
          note('monthly payouts, from two servers');
          const results = await Promise.all([h.payments.payOutHelpers(first), h.payments.payOutHelpers(first)]);
          expect(results.map((x) => x.failed)).toEqual([0, 0]);
        } else if (roll < 0.4 && delivered.length) {
          // Stripe sends an old event again (not a chargeback's opening after its end)
          const old = r.of(delivered);
          const stale =
            old.type === 'charge.dispute.created' ? old.gig.chargeback !== 'open' : false;
          if (!stale) {
            note(`repeat of ${old.type} for #${gigs.indexOf(old.gig)}`);
            expect(await h.webhook(old.type, old.object)).toBe(200);
          }
        } else if (roll < 0.45) {
          // Someone taps something on a screen that is out of date
          const action = r.of(['accept', 'complete', 'cancel', 'mark-done', 'dispute', 'cancel-request/approve']);
          await tap(r.of([...requesters, ...helpers]), r.of(gigs), action);
        } else {
          const open: Gig[] = [];
          const options = new Map<Gig, Array<[number, () => Promise<unknown>]>>();
          for (const gig of gigs) {
            const list = await moves(gig);
            if (list.some(([w]) => w > 0)) {
              open.push(gig);
              options.set(gig, list);
            }
          }
          if (!open.length) continue;
          const list = options.get(r.of(open));
          let pick = r.next() * list.reduce((sum, [w]) => sum + w, 0);
          await list.find(([w]) => (pick -= w) < 0)[1]();
        }
        await check(gigs);
      }

      // Everything left over runs its course
      for (let week = 0; week < 2; week++) {
        await advance(gigs.map((g) => g.id), 24 * 7);
        for (const sweep of Object.values(sweeps)) await sweep();
        await check(gigs);
      }
      for (const gig of gigs) {
        const o = await h.order(gig.id);
        if (o.status !== 'ACCEPTED' || o.chargebackAt) continue;
        // Only a dispute that is waiting for a person may still be holding money
        const waiting = !!(o.disputedAt || o.cancelDeclinedAt) || !(o.doneAt || o.cancelRequestedAt);
        expect({ gig: o.id, waiting }).toEqual({ gig: o.id, waiting: true });
      }
      if (process.env.JOURNEY_LOG) {
        const seen: Record<string, number> = {};
        for (const gig of gigs) {
          const o = await h.order(gig.id);
          const key = `${o.status}/${o.paymentStatus}/${gig.chargeback}`;
          seen[key] = (seen[key] ?? 0) + 1;
        }
        process.stdout.write(`seed ${seed}: ${JSON.stringify(seen)} ${log.length} steps\n`);
      }
    } catch (error) {
      error.message = `Seed ${seed} (JOURNEY_SEEDS=${seed}): ${error.message}\nLast steps:\n${log.slice(-25).join('\n')}`;
      throw error;
    }
  }, 30_000);

  /** A helper with the $17 share of a finished, charged-back gig and how much they still have. */
  async function finished(reward = 20) {
    const [requester, helper] = [await h.user('Ann', false), await h.user('Ben')];
    const order = await h.completedOrder(requester, helper, reward);
    const bank = { id: `dp_${order.id}`, payment_intent: order.paymentIntentId };
    const transfers = () => h.transfersFor(order).length;
    const reversals = () => h.stripe.reversals.filter((x) => x.orderId === order.id).length;
    return { requester, helper, order, bank, held: () => transfers() - reversals() };
  }

  it('a redelivered "chargeback opened" after we won does not take the helper’s money again', async () => {
    const { order, bank, held } = await finished();
    await h.webhook('charge.dispute.created', bank);
    await h.webhook('charge.dispute.closed', { ...bank, status: 'won' });
    expect(held()).toBe(1);

    await h.webhook('charge.dispute.created', bank);
    expect(held()).toBe(1);
    expect((await h.order(order.id)).chargebackAt).toBeNull();
  });

  it('a chargeback whose result arrives before its opening does not stay frozen', async () => {
    const requester = await h.user('Ann', false);
    const order = await h.acceptedOrder(requester, await h.user('Ben'));
    const bank = { id: `dp_${order.id}`, payment_intent: order.paymentIntentId };
    // The first delivery of "opened" failed, so Stripe's retry comes after "closed"
    await h.webhook('charge.dispute.closed', { ...bank, status: 'won' });
    await h.webhook('charge.dispute.created', bank);

    expect((await h.order(order.id)).chargebackAt).toBeNull();
    expect((await h.http('POST', `/orders/${order.id}/complete`, { as: requester })).status).toBe(201);
  });

  it('a lost chargeback whose result arrives first is settled once Stripe sends it again', async () => {
    const { order, bank, held } = await finished();
    const lost = { ...bank, status: 'lost' };
    expect(await h.webhook('charge.dispute.closed', lost)).toBe(409);
    expect(await h.webhook('charge.dispute.created', bank)).toBe(200);
    for (let i = 0; i < 2; i++) expect(await h.webhook('charge.dispute.closed', lost)).toBe(200);
    await h.webhook('charge.dispute.created', bank);
    expect(held()).toBe(0);
    expect((await h.order(order.id)).chargebackAt).toBeNull();
    // Stripe's ids are nobody's business
    const seen = await h.http('GET', `/orders/${order.id}`, { as: await h.db.getRepository(User).findOneByOrFail({ id: order.helperId }) });
    expect(seen.body.order).not.toHaveProperty('closedDisputeIds');
  });

  it('a helper who deletes their account still gets what they earned, even under $25', async () => {
    const { helper } = await finished(20);
    expect((await h.http('DELETE', '/users/me', { as: helper })).status).toBe(200);
    for (const month of [0, 1, 2]) await h.payments.payOutHelpers(new Date(Date.UTC(2028, month, 1)));
    // They can never earn more, so waiting for $25 means never
    expect(h.stripe.balances.get(helper.stripeAccountId)).toBe(0);
  });
});

describe('Virtual credit', () => {
  beforeAll(async () => {
    process.env.PAYMENTS_MODE = 'virtual';
    h = await Harness.start();
  });
  afterAll(async () => {
    process.env.PAYMENTS_MODE = 'stripe';
    await h.stop();
  });

  const cents = (x: unknown) => Math.round(Number(x) * 100);

  async function check(users: User[], ids: string[]) {
    let total = 0;
    for (const user of users) {
      const { body } = await h.http('GET', '/wallet/balance', { as: user });
      const rows = await h.db.query(
        `SELECT "fromUserId", "toUserId", amount FROM transactions
         WHERE status = 'COMPLETED' AND ("fromUserId" = $1 OR "toUserId" = $1)`,
        [user.id],
      );
      const history = rows.reduce(
        (sum: number, t: any) => sum + (t.toUserId === user.id ? cents(t.amount) : -cents(t.amount)),
        10_000,
      );
      expect({ who: user.name, balance: cents(body.balance) }).toEqual({ who: user.name, balance: history });
      expect(history).toBeGreaterThanOrEqual(0);
      total += cents(body.balance);
    }
    for (const id of ids) {
      const o = await h.order(id);
      const open = o.status === 'PENDING' || o.status === 'ACCEPTED';
      expect({ id, status: o.status, held: cents(o.escrowedAmount) }).toEqual({
        id,
        status: o.status,
        held: open ? cents(o.rewardAmount) : 0,
      });
      total += cents(o.escrowedAmount);
    }
    const [{ fees }] = await h.db.query(
      `SELECT COALESCE(SUM(amount), 0) AS fees FROM transactions WHERE type = 'PLATFORM_FEE' AND "orderId" = ANY($1::uuid[])`,
      [ids],
    );
    expect(total + cents(fees)).toBe(users.length * 10_000);
  }

  it.each(SEEDS.slice(0, 3))('journey %d: balances always match the history', async (seed) => {
    const r = random(seed + 1000);
    const users = await Promise.all([0, 1, 2, 3].map((i) => h.user(`V${i}`, false)));
    const ids: string[] = [];
    const log: string[] = [];
    try {
      for (let step = 0; step < 100; step++) {
        const who = r.of(users);
        const reward = (100 + r.int(4000)) / 100;
        const body = { title: 'Walk dog', rewardAmount: reward, latitude: 40.8, longitude: -73.9 };
        if (!ids.length || r.next() < 0.15) {
          const res = await h.http('POST', '/orders', { as: who, body });
          if (res.status === 201) ids.push(res.body.order.id);
          log.push(`${who.name} posts $${reward} -> ${res.status}`);
        } else {
          const o = await h.order(r.of(ids));
          const requester = users.find((u) => u.id === o.requesterId);
          const helper = users.find((u) => u.id === o.helperId);
          const actor = r.of([requester, requester, helper ?? who, who]);
          const action = r.of(['accept', 'accept', 'complete', 'cancel', 'mark-done', 'dispute', 'cancel-request/approve', 'edit', 'wait']);
          let res: { status: number };
          if (action === 'wait') {
            await advance(ids, 73);
            await Promise.all([sweeps.autoPay(), sweeps.cancelTimeouts(), sweeps.autoPay()]);
            res = { status: 0 };
          } else if (action === 'edit') {
            // Gigs that already had a helper are left alone here; see the test below
            if (o.status === 'CANCELLED' && o.helperId) continue;
            res = await h.http('PUT', `/orders/${o.id}`, { as: requester, body: { rewardAmount: reward } });
          } else {
            res = await h.http('POST', `/orders/${o.id}/${action}`, { as: actor });
          }
          log.push(`${actor.name} ${action} #${ids.indexOf(o.id)} -> ${res.status}`);
        }
        await check(users, ids);
      }
    } catch (error) {
      error.message = `Seed ${seed}: ${error.message}\nLast steps:\n${log.slice(-20).join('\n')}`;
      throw error;
    }
  }, 30_000);

  it('a cancelled gig that is posted again starts with no helper attached', async () => {
    const [ann, ben] = [await h.user('Ann', false), await h.user('Ben', false)];
    const { id } = await h.orders.createOrder(ann.id, { title: 'Walk dog', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
    await h.orders.acceptOrder(id, ben.id);
    await h.orders.cancelOrder(id, ann.id);
    await h.http('POST', `/orders/${id}/cancel-request/approve`, { as: ben });
    await h.http('PUT', `/orders/${id}`, { as: ann, body: { rewardAmount: 20 } });

    const again = await h.order(id);
    expect(again).toMatchObject({ status: 'PENDING', helperId: null, cancelRequestedAt: null });
  });
});
