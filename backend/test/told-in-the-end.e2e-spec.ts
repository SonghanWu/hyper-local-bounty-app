/**
 * News about money, when it can't get out: push and mail down or slow, or the
 * server restarting right after it saved. A person must still be able to know
 * about their money (a push, an email, or something the app shows), and the
 * team must get its mail, once.
 */
import { Turnstile } from '../src/common/turnstile';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { UsersService } from '../src/users/users.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';

jest.setTimeout(20000);

/** What the Wallet tab makes of the gigs: the app's own code. */
const walletLines = (() => {
  const src = (file: string) => readFileSync(join(__dirname, '../../mobile/src', file), 'utf8');
  const screen = src('screens/WalletScreen.tsx');
  const code = [
    src('utils/reward.ts').replace(/^import .*$/gm, ''),
    screen.slice(screen.indexOf('function paymentsFromOrders'), screen.indexOf('export default function WalletScreen')),
  ].join('\n');
  const js = ts.transpile(code.replace(/^export /gm, ''), { target: ts.ScriptTarget.ES2021 });
  return new Function(`${js}; return paymentsFromOrders;`)();
})();

type Channel = 'up' | 'down' | 'slow' | 'gone';
let h: Harness;
let ann: User;
let ben: User;
let id: string;
const channel: { push: Channel; mail: Channel } = { push: 'up', mail: 'up' };
/** What actually arrived. */
let pushes: Array<{ to: string; text: string }> = [];
let mails: Array<{ to: string; subject: string; text: string }> = [];
/** Calls that have not ended: slow ones arrive when released, those of a dead process never. */
let waiting: Array<{ lives: boolean; arrive: () => void }> = [];

function carry(how: Channel, arrive: () => void): Promise<void> {
  if (how === 'up') return Promise.resolve(arrive());
  if (how === 'down') return Promise.reject(new Error('service is down'));
  return new Promise((resolve) => {
    waiting.push({
      lives: how === 'slow',
      arrive: () => {
        arrive();
        resolve();
      },
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const settle = () => sleep(60);

const event = (type: string, object: Record<string, unknown>, account?: string) =>
  h.http('POST', '/payments/webhook', { body: { type, account, data: { object } } }).then(
    (r) => r.status,
    () => 500, // h.http refuses 5xx, which Stripe would just send again
  );
const pi = async () => (await h.order(id)).paymentIntentId!;
const bank = async (type: 'created' | 'closed', status = 'needs_response') =>
  event(`charge.dispute.${type}`, { id: `dp_${id}`, payment_intent: await pi(), status });
const account = async () => (await h.db.getRepository(User).findOneByOrFail({ id: ben.id })).stripeAccountId!;
const payoutBack = async () => event('payout.failed', { id: `po_${id}`, amount: 3400 }, await account());

const sweeps = async (later = 0) => {
  await h.orders.expireCancelRequests();
  await h.orders.payUnansweredOrders();
  await h.orders.settleDisputes(new Date(Date.now() + later));
  await h.orders.retryTeamMails();
  await (h.orders as any).retryMails();
};

type Stage = 'open' | 'accepted' | 'cancel asked' | 'done' | 'disputed' | 'completed' | 'frozen' | 'taken back' | 'refunded';
async function gig(stage: Stage, verdict = '') {
  id = (await h.paidOrder(ann, 40)).id;
  h.stripe.paymentIntents.get(await pi())!.status = 'succeeded';
  if (stage === 'open') return;
  if (stage === 'refunded') return void (await h.orders.cancelOrder(id, ann.id));
  await h.orders.acceptOrder(id, ben.id);
  if (stage === 'cancel asked') await h.orders.cancelOrder(id, ann.id);
  if (['done', 'disputed', 'completed', 'taken back'].includes(stage)) await h.orders.markDone(id, ben.id);
  if (stage === 'disputed') {
    await h.orders.disputeOrder(id, ann.id);
    await h.set(id, { disputedAt: ago(25) });
    await h.say(await h.order(id), ann, verdict);
  }
  if (stage === 'completed' || stage === 'taken back') await h.orders.completeOrder(id, ann.id);
  if (stage === 'taken back' || stage === 'frozen') await bank('created');
}

/** What this person's app has about the gig: the gig itself and the wallet lines. */
async function app(user: User) {
  const order = JSON.parse(JSON.stringify((await h.orders.findOrdersByUser(user.id)).find((o) => o.id === id) ?? null));
  const wallet: string[] = order ? walletLines([order], user.id, 15).map((l: any) => l.description) : [];
  return { order, wallet: wallet.join(' | ') };
}
/** Everything a helper's app can ask about their money, apart from the gigs. */
async function helperScreens() {
  const answers = await Promise.all(
    ['/users/me', '/wallet/balance', '/wallet/transactions', '/payments/connect/status', '/orders/my-orders'].map(
      async (path) => (await h.http('GET', path, { as: ben })).body,
    ),
  );
  return JSON.stringify(answers);
}

type Who = 'ann' | 'ben';
type Shows = (seen: { order: any; wallet: string }) => unknown;
interface News {
  stage: Stage;
  verdict?: string;
  /** Returns the status when it was Stripe that called. */
  happens: () => Promise<unknown>;
  who: Partial<Record<Who, Shows>>;
  /** Part of the subject or text of the mail the team needs. */
  team?: string;
}
const refunded: Shows = ({ wallet }) => wallet.includes('Refunded:');
const earned: Shows = ({ wallet }) => wallet.includes('Earned:');
const takenBack: Shows = ({ wallet }) => wallet.includes('Taken back');

const NEWS: Record<string, News> = {
  accepted: { stage: 'open', happens: () => h.orders.acceptOrder(id, ben.id), who: { ann: ({ order }) => order.helper } },
  'marked done': { stage: 'accepted', happens: () => h.orders.markDone(id, ben.id), who: { ann: ({ order }) => order.doneAt } },
  'confirmed and paid': { stage: 'done', happens: () => h.orders.completeOrder(id, ann.id), who: { ben: earned } },
  'paid after 72 hours': {
    stage: 'done',
    happens: async () => {
      await h.set(id, { doneAt: ago(73) });
      await h.orders.payUnansweredOrders();
    },
    who: { ann: ({ order }) => order.status === 'COMPLETED', ben: earned },
  },
  'cancellation asked': {
    stage: 'accepted',
    happens: () => h.orders.cancelOrder(id, ann.id),
    who: { ben: ({ order }) => order.cancelRequestedAt },
  },
  'cancellation declined': {
    stage: 'cancel asked',
    happens: () => h.orders.answerCancelRequest(id, ben.id, CancelAnswer.DECLINE),
    who: { ann: ({ order }) => order.cancelDeclinedAt },
  },
  'cancellation agreed': {
    stage: 'cancel asked',
    happens: () => h.orders.answerCancelRequest(id, ben.id, CancelAnswer.APPROVE),
    who: { ann: refunded },
  },
  'refunded after 48 hours': {
    stage: 'cancel asked',
    happens: async () => {
      await h.set(id, { cancelRequestedAt: ago(49) });
      await h.orders.expireCancelRequests();
    },
    who: { ann: refunded, ben: ({ order }) => order.status === 'CANCELLED' },
  },
  'problem reported': {
    stage: 'done',
    happens: () => h.orders.disputeOrder(id, ann.id),
    who: { ben: ({ order }) => order.disputedAt },
  },
  'dispute settled by the review': {
    stage: 'disputed',
    verdict: '[fake:refund]',
    happens: () => h.orders.settleDisputes(),
    who: { ann: refunded, ben: ({ order }) => order.status === 'CANCELLED' },
  },
  'dispute settled by the team script': {
    stage: 'disputed',
    happens: () => h.orders.resolveDispute(id, 'payout'),
    who: { ann: ({ order }) => order.status === 'COMPLETED', ben: earned },
  },
  'chargeback opened on a gig in progress': {
    stage: 'accepted',
    happens: () => bank('created'),
    who: { ben: ({ order }) => order.chargebackAt },
    team: 'chargeback opened',
  },
  'chargeback opened after payment': {
    stage: 'completed',
    happens: () => bank('created'),
    who: { ben: takenBack },
    team: 'chargeback opened',
  },
  'chargeback won': {
    stage: 'taken back',
    happens: () => bank('closed', 'won'),
    who: { ben: ({ wallet }) => wallet.includes('Earned:') && !wallet.includes('Taken back') },
    team: 'chargeback won',
  },
  'chargeback lost after payment': {
    stage: 'taken back',
    happens: () => bank('closed', 'lost'),
    who: { ben: takenBack, ann: refunded },
    team: 'chargeback lost',
  },
  'chargeback lost on held money': {
    stage: 'frozen',
    happens: () => bank('closed', 'lost'),
    who: { ann: refunded, ben: ({ order }) => order.status === 'CANCELLED' },
    team: 'chargeback lost',
  },
  'refunded in the Stripe dashboard': {
    stage: 'accepted',
    happens: async () => {
      h.stripe.refunds.push({ id: `re_dash_${id}`, paymentIntentId: await pi(), orderId: id });
      return event('charge.refunded', { payment_intent: await pi(), refunded: true });
    },
    who: { ann: refunded, ben: ({ order }) => order.status === 'CANCELLED' },
  },
  'refund failed': {
    stage: 'refunded',
    happens: async () => event('refund.failed', { id: `re_${id}`, payment_intent: await pi() }),
    who: { ann: ({ wallet }) => wallet.includes("didn't reach your card") },
    team: 'refund failed',
  },
};

/** Runs it with these channels; `restarts` = the process is gone before anything was sent. */
async function tell(happens: () => Promise<unknown>, how: { push?: Channel; mail?: Channel }) {
  Object.assign(channel, { push: 'up', mail: 'up', ...how });
  const restarts = how.push === 'gone';
  let status: unknown = 'none';
  const work = happens().then(
    (value) => (status = value),
    (error) => (status = error.message),
  );
  // Slow means longer than anyone waits for it (2 s), but it gets there
  const arrives =
    how.mail === 'slow' || how.push === 'slow'
      ? setInterval(() => waiting.splice(0).forEach((w) => w.arrive()), 2500)
      : undefined;
  // A dead process answers nobody
  await (restarts ? sleep(300) : work);
  clearInterval(arrives);
  await settle();
  if (restarts) {
    await h.db.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
    );
    await sleep(20);
  }
  return { status, restarts };
}
/** Everything works again. Stripe repeats what it got no 2xx for. */
async function recovers(happens: () => Promise<unknown>, { status, restarts }: { status: unknown; restarts: boolean }) {
  channel.push = channel.mail = 'up';
  waiting.filter((w) => w.lives).forEach((w) => w.arrive());
  waiting = waiting.filter((w) => !w.lives);
  // A new process: what the dead one still waited for holds no place in this one
  if (waiting.length) (h.orders as any).heldPlaces = new Turnstile(2);
  const stripeCalled = typeof status === 'number' || status === 'none';
  if (stripeCalled && (typeof status !== 'number' || status >= 300)) {
    await happens().catch(() => undefined);
  }
  // Past the half hour a dead server's claim on a review lasts
  await sweeps(31 * 60 * 1000);
  await sweeps(31 * 60 * 1000);
  await settle();
}

const users = () => ({ ann, ben });
const pushesTo = (who: Who) => pushes.filter((p) => p.to === users()[who].id);
const mailsTo = (who: Who) => mails.filter((m) => m.to === users()[who].email);
const teamMails = (about: string) => mails.filter((m) => m.to === 'team@example.com' && m.text.toLowerCase().includes(about.toLowerCase()));
const forget = async () => {
  await settle();
  pushes = [];
  mails = [];
};

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation((to, _title, text) =>
    carry(channel.push, () => pushes.push({ to, text })),
  );
  (h.get(MailService).send as jest.Mock).mockImplementation((to, subject, text) =>
    carry(channel.mail, () => mails.push({ to, subject, text })),
  );
});
afterAll(async () => {
  waiting.forEach((w) => w.arrive());
  await sleep(200);
  await h.stop();
});
beforeEach(async () => {
  Object.assign(channel, { push: 'up', mail: 'up' });
  waiting = [];
  await h.db.query('TRUNCATE users, orders, monthly_payouts, team_notices CASCADE');
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
});

const GONE = { push: 'gone', mail: 'gone' } as const;

describe('The server restarts right after saving, before any push or mail', () => {
  it.each(Object.keys(NEWS))('%s: both can still see where their money is, and the team hears once', async (name) => {
    const news = NEWS[name];
    await gig(news.stage, news.verdict);
    await forget();
    const run = await tell(news.happens, GONE);
    await recovers(news.happens, run);
    const unaware: string[] = [];
    for (const [who, shows] of Object.entries(news.who) as Array<[Who, Shows]>) {
      if (!pushesTo(who).length && !mailsTo(who).length && !shows(await app(users()[who]))) unaware.push(who);
      expect(pushesTo(who).length).toBeLessThanOrEqual(1);
      expect(mailsTo(who).length).toBeLessThanOrEqual(1);
    }
    expect(unaware).toEqual([]);
    if (news.team) expect(teamMails(news.team)).toHaveLength(1);
  });
});

/** Push and mail: down, slow. */
const TROUBLES: Array<[string, { push?: Channel; mail?: Channel }]> = [
  ['all well', {}],
  ['push down', { push: 'down' }],
  ['mail down', { mail: 'down' }],
  ['push and mail down', { push: 'down', mail: 'down' }],
  ['push and mail slow', { push: 'slow', mail: 'slow' }],
  ['the server restarting right after saving', GONE],
];

describe("The bank returns a helper's payout: only a message says so, and only they can fix the bank account", () => {
  it.each(TROUBLES)('%s: the helper learns of it', async (_n, how) => {
    await gig('completed');
    await (h.orders as any).monthlyHelperPayouts(new Date('2042-01-01T00:00:00Z'));
    h.stripe.balances.set(await account(), 3400);
    await forget();
    const run = await tell(payoutBack, how);
    await recovers(payoutBack, run);
    // Stripe can also send an event again that was answered
    expect(await payoutBack()).toBe(200);
    await settle();
    const byPush = pushesTo('ben').filter((p) => p.text.includes('returned your payout')).length;
    const byMail = mailsTo('ben').filter((m) => m.text.includes('returned your payout')).length;
    const inApp = /returned your payout|PAYOUT_RETURNED|payoutReturned|returnedPayout|po_/i.test(await helperScreens());
    expect({ heard: byPush + byMail > 0 || inApp, pushTwice: byPush > 1, mailTwice: byMail > 1 }).toEqual({
      heard: true,
      pushTwice: false,
      mailTwice: false,
    });
  });
});

describe('A returned payout whose push arrived, with the server gone while the mail is under way', () => {
  it('the helper still gets the mail, once', async () => {
    await gig('completed');
    await forget();
    const run = await tell(payoutBack, { mail: 'gone' });
    // The process dies with its mail: what it had not committed goes with it
    await h.db.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
    );
    await recovers(payoutBack, run);
    expect(await payoutBack()).toBe(200);
    await settle();
    expect(mailsTo('ben').filter((m) => m.text.includes('returned your payout'))).toHaveLength(1);
  });
});

describe('Team mail about money while mail is down, slow, or the server restarts', () => {
  const dashboardCharge: News = NEWS['chargeback opened on a gig in progress'];
  const TEAM: Record<string, { setup: () => Promise<unknown>; happens: () => Promise<unknown>; subject: string }> = {
    'a dispute needs a person': {
      setup: () => gig('disputed', 'no marker'),
      happens: () => h.orders.settleDisputes(),
      subject: 'Dispute needs a person',
    },
    'a chargeback to answer': { setup: () => gig('accepted'), happens: dashboardCharge.happens, subject: 'chargeback opened' },
    'a late payment Stripe will not refund': {
      setup: async () => {
        id = (await h.orders.createOrder(ann.id, { title: 'Carry boxes', rewardAmount: 40, latitude: 40.8, longitude: -73.9 })).id;
        await h.payments.preparePayment(await h.order(id), ann);
        await h.orders.cancelOrder(id, ann.id);
        jest.spyOn(h.stripe, 'refundPaymentIntent').mockRejectedValue(stripeError('StripeInvalidRequestError', 'no'));
      },
      happens: async () => event('payment_intent.succeeded', { id: await pi(), metadata: { orderId: id } }),
      subject: 'Late payment not refunded',
    },
    'a payment to a helper that keeps failing': {
      setup: async () => {
        await gig('done');
        await h.set(id, { doneAt: ago(73) });
        jest.spyOn(h.stripe, 'createTransfer').mockRejectedValue(stripeError('StripeInvalidRequestError', 'no'));
      },
      happens: () => h.orders.payUnansweredOrders(),
      subject: 'Helper not paid',
    },
    "a deleted helper's returned payout": {
      setup: async () => {
        await gig('completed');
        await h.get(UsersService).deleteAccount(ben.id);
      },
      happens: payoutBack,
      subject: "A deleted helper's payout was returned",
    },
  };
  const table = Object.keys(TEAM).flatMap((name) =>
    TROUBLES.filter(([how]) => ['mail down', 'push and mail slow', 'the server restarting right after saving'].includes(how)).map(
      ([how, channels]) => [name, how, channels] as const,
    ),
  );

  afterEach(() => {
    for (const method of ['refundPaymentIntent', 'createTransfer'] as const) {
      (h.stripe[method] as any).mockRestore?.();
    }
  });

  it.each(table)('%s, %s: the team gets it, once', async (name, _how, channels) => {
    const news = TEAM[name];
    await news.setup();
    await forget();
    const run = await tell(news.happens, channels);
    await recovers(news.happens, run);
    const got = mails.filter((m) => m.to === 'team@example.com' && m.subject.toLowerCase().includes(news.subject.toLowerCase()));
    // A server that restarted remembers nothing, so it may report a gig that is still stuck once more
    if (/keeps failing|will not refund/.test(name) && channels.mail === 'gone') expect(got.length).toBeGreaterThan(0);
    else expect(got).toHaveLength(1);
  });
});
