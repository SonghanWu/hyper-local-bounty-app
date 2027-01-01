/**
 * As every-step-fails-once, for leaving: a helper drops out, an owner deletes
 * their account or is suspended, the team settles a dispute. A command or tap
 * that failed is given once more; it must work, or say that it is done already.
 */
import axios from 'axios';
import { OrdersService } from '../src/orders/orders.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { arm, disarm, failEveryStep, install, nothingLocked, onlyTheNoteLost, quiet, sweeps, Trouble } from './fail-once';
import { Harness } from './harness';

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
  /** Ann's paid gigs. */
  ids: string[];
  token: string;
}
interface Op {
  setup: (c: Ctx) => Promise<void>;
  /** Throws if it did not work. */
  act: (c: Ctx) => Promise<unknown>;
  /** What a second try may say when the first one had done it all. */
  done?: RegExp;
  /** Mails of a clean run, each once. */
  told: string[];
  /** [status, payment, cents of each transfer, refunds] of each gig. */
  gigs: unknown[][];
}

const call = (c: Ctx, method: string, path: string) =>
  axios.request({ method, url: h.url + path, headers: { Authorization: `Bearer ${c.token}` } });

const settle = (outcome: 'refund' | 'payout', end: unknown[]): Op => ({
  setup: async (c) => {
    c.ids = [(await h.disputedOrder(c.ann, c.ben)).id];
  },
  act: (c) => h.get(OrdersService).resolveDispute(c.ids[0], outcome),
  done: /no open dispute|settled in the meantime/,
  told: ['ann: News about your PinGig gig', 'ben: News about your PinGig gig'],
  gigs: [end],
});

const operations: Record<string, Op> = {
  'a helper drops out of a paid gig': {
    setup: async (c) => {
      c.ids = [(await h.acceptedOrder(c.ann, c.ben)).id];
    },
    act: (c) => h.orders.cancelOrder(c.ids[0], c.ben.id),
    done: /Only the requester or helper can cancel/,
    told: ['ann: News about your PinGig gig'],
    gigs: [['PENDING', 'PAID', [], 0]],
  },
  'an owner with an open paid gig and a push token deletes their account': {
    setup: async (c) => {
      c.ids = [(await h.paidOrder(c.ann)).id];
      await h.db.getRepository(User).update(c.ann.id, { expoPushToken: `ExponentPushToken[${c.ann.id}]` });
    },
    // Deleting is refused while a gig is open, so they cancel it first
    act: async (c) => {
      const order = await h.order(c.ids[0]);
      if (order.status !== 'CANCELLED') await call(c, 'post', `/orders/${order.id}/cancel`);
      await call(c, 'delete', '/users/me');
    },
    // The login ends with the account
    done: /status code 401/,
    told: [],
    gigs: [['CANCELLED', 'REFUNDED', [], 1]],
  },
  'an owner whose gig has a helper is suspended': {
    setup: async (c) => {
      c.ids = [(await h.acceptedOrder(c.ann, c.ben)).id, (await h.paidOrder(c.ann)).id];
    },
    // As scripts/moderate does it
    act: async (c) => {
      await h.get(UsersService).suspend(c.ann.id);
      const { failed } = await h.orders.closeGigsOfSuspended(c.ann.id);
      if (failed.length) throw new Error(failed.join());
    },
    told: ['ann: News about your PinGig gig', 'ben: News about your PinGig gig'],
    gigs: [
      ['ACCEPTED', 'PAID', [], 0],
      ['CANCELLED', 'REFUNDED', [], 1],
    ],
  },
  'a dispute is settled by hand: refund': settle('refund', ['CANCELLED', 'REFUNDED', [], 1]),
  'a dispute is settled by hand: payout': settle('payout', ['COMPLETED', 'PAID_OUT', [1700], 0]),
};

async function run(op: Op, trouble: Trouble | null) {
  await h.db.query('TRUNCATE users, orders, monthly_payouts, team_notices, unsent_mails CASCADE');
  const c: Ctx = { ann: await h.user('Ann', false), ben: await h.user('Ben'), ids: [], token: '' };
  c.token = h.token(c.ann);
  await op.setup(c);
  await quiet();
  h.mails.length = 0;
  const attempt = () =>
    op.act(c).then(
      () => '',
      (error: Error) => error.message,
    );
  arm(trouble);
  const first = await attempt();
  await quiet();
  const hit = disarm();
  if (!trouble) expect(first).toBe('');
  const second = first ? await attempt() : '';
  await sweeps(h);
  await sweeps(h);
  await quiet();

  const gigs = [];
  for (const id of c.ids) {
    const o = await h.order(id);
    gigs.push([o.status, o.paymentStatus, h.transfersFor(o).map((t) => t.amount), h.refundsFor(o).length]);
  }
  const ann = await h.db.getRepository(User).findOneByOrFail({ id: c.ann.id });
  const name = (to: string) => (to === c.ann.email ? 'ann' : to === c.ben.email ? 'ben' : to);
  let mails = h.mails.map((m) => `${name(m.to)}: ${m.subject}`).sort();
  if (onlyTheNoteLost(hit)) mails = [...new Set(mails)];
  await nothingLocked(h, c.ids);
  await h.db.query('SELECT id FROM users FOR UPDATE NOWAIT');
  return {
    result: {
      gigs,
      owner: [!!ann.deletedAt, !!ann.suspendedAt, !!ann.expoPushToken],
      mails,
      // '' if it worked or was done already
      second: second && !op.done?.test(second) ? second : '',
    },
    hit,
  };
}

it.each(Object.keys(operations))('%s', async (name) => {
  const op = operations[name];
  const clean = await failEveryStep(name, (trouble) => run(op, trouble));
  expect(clean.gigs).toEqual(op.gigs);
  expect(clean.mails).toEqual(op.told);
}, 240_000);
