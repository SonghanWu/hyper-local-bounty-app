import { execFileSync, spawn } from 'child_process';
import { writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MailService } from '../src/mail/mail.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { Order, OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { ReportReason } from '../src/safety/report.entity';
import { User } from '../src/users/user.entity';
import { Harness, stripeError } from './harness';

/**
 * One person runs PinGig. They hear of trouble from mails to the team address and
 * can act with scripts/resolve-dispute, the Stripe dashboard and by replying.
 * Is every mail enough to act on, and is what it says true?
 */
jest.setTimeout(120000);

const BACKEND = join(__dirname, '..');
const PRELOAD = join(tmpdir(), `pingig-operator-stand-ins-${process.pid}.js`);

/** The compiled script's Stripe, mail and push calls come back to this process. */
const STAND_INS = `
const dist = ${JSON.stringify(join(BACKEND, 'dist'))};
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
NotificationsService.prototype.sendToUser = async () => true;
`;

let h: Harness;
let ann: User;
let ben: User;
/** While true, the mail server takes nothing. */
let mailDown = false;

async function deliver(to: string, subject: string, text: string) {
  if (mailDown) throw new Error('mail server is down');
  h.mails.push({ to, subject, text });
}

function script(args: string[]): Promise<{ code: number | null; out: string }> {
  const child = spawn(process.execPath, ['-r', PRELOAD, 'dist/scripts/resolve-dispute.js', ...args], {
    cwd: BACKEND,
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CLAUDE'))),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  child.on('message', async ({ id, what, args }: any) => {
    let answer: object;
    try {
      const value =
        what === 'mail' ? await deliver(args[0], args[1], args[2]) : await (h.stripe as any)[what](...args);
      answer = { id, value };
    } catch (error) {
      answer = { id, error: { message: error.message, type: error.type } };
    }
    if (child.connected) child.send(answer, () => undefined);
  });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, out })));
}

/** Runs what a team mail says to type. */
async function doWhatTheMailSays(text: string, outcome: 'refund' | 'payout') {
  const command = text.match(/node dist\/scripts\/resolve-dispute\.js (\S+) refund$/m);
  expect(command).not.toBeNull();
  return script([command![1], outcome]);
}

beforeAll(async () => {
  execFileSync(join(BACKEND, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.json'], { cwd: BACKEND });
  writeFileSync(PRELOAD, STAND_INS);
  h = await Harness.start();
  jest.spyOn(h.get(MailService), 'send').mockImplementation(deliver);
});
afterAll(() => h.stop());
beforeEach(async () => {
  mailDown = false;
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
});

const settle = () => new Promise((r) => setTimeout(r, 300));
const teamAbout = (order: { id: string }) =>
  h.mails.filter((m) => m.to === 'team@example.com' && m.text.includes(order.id));
const mailsTo = (user: User) => h.mails.filter((m) => m.to === user.email).map((m) => m.text);

/** The judge gets this gig only, and answers as told. */
async function judged(order: Order, decision: 'refund' | 'payout' | 'needs_human', confidence = 0.95) {
  await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL AND id <> $1', [order.id]);
  const judge = jest
    .spyOn(h.orders.disputeJudge!, 'judge')
    .mockResolvedValue({ decision, confidence, reason: 'Stories differ.' });
  await h.orders.settleDisputes();
  judge.mockRestore();
  await settle();
}

const disputed = async () => {
  const order = await h.disputedOrder(ann, ben);
  await settle();
  h.mails.length = 0;
  return order;
};

const chargeback = (order: Order, type: 'created' | 'closed', status?: string, id = `dp_${order.id}`) =>
  h.webhook(`charge.dispute.${type}`, { id, payment_intent: order.paymentIntentId, status });

const refundEvent = (order: Order, full = true) =>
  h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: full });

/** The operator presses "Refund" in the Stripe dashboard, and Stripe reports it. */
async function refundInDashboard(order: Order) {
  h.stripe.refunds.push({ id: `re_hand_${order.id}`, paymentIntentId: order.paymentIntentId, orderId: order.id });
  expect(await refundEvent(order)).toBe(200);
  await settle();
}

async function report(reporter: User, body: Record<string, unknown>) {
  const r = await h.http('POST', '/reports', { as: reporter, body: { reason: ReportReason.HARASSMENT, ...body } });
  expect(r.status).toBe(201);
  await settle();
  return h.mails.filter((m) => m.to === 'team@example.com' && m.text.includes(r.body.reportId));
}

describe('A dispute that waits for the operator', () => {
  it('the mail names both people with an address each, so they can be asked', async () => {
    const order = await disputed();
    await judged(order, 'needs_human');
    const [mail] = teamAbout(order);
    expect(mail.text).toContain(ann.email);
    expect(mail.text).toContain(ben.email);
  });

  it('the mail shows what the two wrote, so the operator can decide refund or payout', async () => {
    const order = await disputed();
    await h.say(order, ann, 'Half of the boxes are still on the pavement.');
    await judged(order, 'needs_human');
    expect(teamAbout(order)[0].text).toContain('still on the pavement');
  });

  it.each(['refund', 'payout'] as const)(
    'the command in the mail works (%s): gig closed, money moved once, each told once',
    async (outcome) => {
      const order = await disputed();
      await judged(order, 'needs_human');
      const run = await doWhatTheMailSays(teamAbout(order)[0].text, outcome);
      expect(run).toMatchObject({ code: 0 });
      expect(await h.order(order.id)).toMatchObject({
        status: outcome === 'refund' ? OrderStatus.CANCELLED : OrderStatus.COMPLETED,
      });
      expect([h.refundsFor(order).length, h.transfersFor(order).length]).toEqual(
        outcome === 'refund' ? [1, 0] : [0, 1],
      );
      expect([mailsTo(ann).length, mailsTo(ben).length]).toEqual([1, 1]);
    },
  );

  it('is mailed once, however many sweeps follow', async () => {
    const order = await disputed();
    await judged(order, 'needs_human');
    await judged(order, 'needs_human');
    await h.orders.retryTeamMails();
    expect(teamAbout(order)).toHaveLength(1);
  });

  it('when Stripe refuses the operator, the script says why, exits 1, and works on the next try', async () => {
    const order = await disputed();
    const refuse = jest
      .spyOn(h.stripe, 'refundPaymentIntent')
      .mockRejectedValue(stripeError('StripeInvalidRequestError', 'Your Stripe balance is too low'));
    const run = await script([order.id, 'refund']);
    refuse.mockRestore();
    expect(run.code).toBe(1);
    expect(run.out).toContain('Your Stripe balance is too low');
    expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.ACCEPTED });
    expect([...mailsTo(ann), ...mailsTo(ben)]).toEqual([]);
    expect((await script([order.id, 'refund'])).code).toBe(0);
  });

  it('when mail is down while the script runs, the operator can see that the two were not emailed', async () => {
    const order = await disputed();
    mailDown = true;
    const run = await script([order.id, 'payout']);
    expect(run.code).toBe(0);
    expect(run.out).toContain('email failed');
  });
});

describe('A dispute that the operator missed', () => {
  it('is brought up again after 3 days, once a week and not every sweep, until it is settled', async () => {
    const order = await disputed();
    await judged(order, 'needs_human');
    h.mails.length = 0;
    const sweep = () => (h.orders as any).remindOfDisputes();
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3600_000);
    await h.set(order.id, { disputedAt: daysAgo(2) });
    await sweep();
    expect(teamAbout(order)).toEqual([]);
    await h.set(order.id, { disputedAt: daysAgo(4) });
    await sweep();
    await sweep();
    expect(teamAbout(order).map((m) => m.subject)).toEqual(['[PinGig] Dispute still waits for you']);
    await h.db.query(`UPDATE team_notices SET "createdAt" = $1 WHERE key LIKE $2`, [daysAgo(8), `${order.id}%`]);
    await sweep();
    expect(teamAbout(order)).toHaveLength(2);
    expect(await doWhatTheMailSays(teamAbout(order)[1].text, 'refund')).toMatchObject({ code: 0 });
    await h.db.query(`UPDATE team_notices SET "createdAt" = $1 WHERE key LIKE $2`, [daysAgo(8), `${order.id}%`]);
    await sweep();
    expect(teamAbout(order)).toHaveLength(2);
  });
});

describe('A dispute settled automatically', () => {
  it('the team mail names both, so an appeal that arrives by email can be matched to it', async () => {
    const order = await disputed();
    await judged(order, 'refund');
    const [mail] = teamAbout(order);
    expect(mail.text).toContain(ann.email);
    expect(mail.text).toContain(ben.email);
  });

  it('the team still hears of it when the mail server was down for an hour', async () => {
    const order = await disputed();
    mailDown = true;
    await judged(order, 'payout');
    expect(h.transfersFor(order)).toHaveLength(1);
    mailDown = false;
    await h.orders.retryTeamMails();
    await judged(order, 'payout');
    expect(teamAbout(order)).toHaveLength(1);
  });

  it('an appeal upheld with a dashboard refund closes the books and is confirmed to the operator', async () => {
    const order = await disputed();
    await judged(order, 'payout');
    expect(mailsTo(ann)[0]).toContain('team@pin-gig.com within 7 days');
    h.mails.length = 0;
    await refundInDashboard(order);
    expect((await h.order(order.id)).returnedAt).not.toBeNull();
    expect(teamAbout(order)).toHaveLength(1);
  });
});

describe('Money news from the bank', () => {
  it('a refund that did not reach the card: the mail says which address to write to', async () => {
    const order = await h.paidOrder(ann);
    await h.orders.cancelOrder(order.id, ann.id);
    await h.webhook('refund.failed', { id: `re_${order.id}`, payment_intent: order.paymentIntentId });
    await settle();
    expect(teamAbout(order)[0].text).toContain(ann.email);
  });

  it('a second refund that fails as well is reported again', async () => {
    const order = await h.paidOrder(ann);
    await h.orders.cancelOrder(order.id, ann.id);
    const failed = () => h.webhook('refund.failed', { payment_intent: order.paymentIntentId });
    await failed();
    await failed();
    await settle();
    expect(teamAbout(order)).toHaveLength(1);
    await refundEvent(order);
    expect((await h.order(order.id)).refundFailedAt).toBeNull();
    await failed();
    await settle();
    expect(teamAbout(order)).toHaveLength(2);
  });

  it('a lost chargeback: "decide whether to pay the helper" comes with a way to find the helper', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await chargeback(order, 'created');
    await chargeback(order, 'closed', 'lost');
    await settle();
    const text = teamAbout(order).at(-1)!.text;
    expect(text).toContain('Decide whether to pay the helper');
    expect([ben.email, ben.stripeAccountId].some((way) => text.includes(way))).toBe(true);
  });

  it('a lost chargeback on a gig nobody had taken does not ask to decide about a helper', async () => {
    const order = await h.paidOrder(ann);
    await chargeback(order, 'created');
    await chargeback(order, 'closed', 'lost');
    await settle();
    expect(teamAbout(order).at(-1)!.text).not.toContain('pay the helper');
  });

  it('a won chargeback on a disputed gig says the dispute still waits, not that all goes on as normal', async () => {
    const order = await disputed();
    await judged(order, 'needs_human');
    await chargeback(order, 'created');
    h.mails.length = 0;
    await chargeback(order, 'closed', 'won');
    await settle();
    // Both people are told that PinGig still has to settle it
    expect(mailsTo(ann).concat(mailsTo(ben)).join()).toContain('PinGig still has to settle');
    const text = teamAbout(order)[0].text;
    expect(text).not.toContain('continues as normal');
    expect(text).toContain('resolve-dispute');
  });

  it('won after the gig was cancelled: refunding in the dashboard, as told, ends right and stays quiet', async () => {
    const order = await h.paidOrder(ann);
    await chargeback(order, 'created');
    await chargeback(order, 'closed', 'won');
    await settle();
    expect(teamAbout(order).at(-1)!.text).toContain('Refund the requester in the Stripe dashboard');
    h.mails.length = 0;
    await refundInDashboard(order);
    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.CANCELLED,
      paymentStatus: OrderPaymentStatus.REFUNDED,
    });
    expect(teamAbout(order)).toEqual([]);
    expect(mailsTo(ann)).toEqual([expect.stringContaining('has been refunded')]);
  });

  it('a second chargeback after a won one is mailed again', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await chargeback(order, 'created', undefined, `dp1_${order.id}`);
    await chargeback(order, 'closed', 'won', `dp1_${order.id}`);
    await chargeback(order, 'created', undefined, `dp2_${order.id}`);
    await settle();
    expect(teamAbout(order).filter((m) => m.subject.includes('chargeback opened'))).toHaveLength(2);
  });

  it('two different troubles on one gig during a mail outage both arrive, once each', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await settle();
    mailDown = true;
    await chargeback(order, 'created');
    await refundEvent(order, false);
    mailDown = false;
    await h.orders.retryTeamMails();
    await h.orders.retryTeamMails();
    expect(teamAbout(order).map((m) => m.subject).sort()).toEqual([
      '[PinGig] Payment problem: chargeback opened',
      '[PinGig] Payment problem: partly refunded',
    ]);
  });

  it('Stripe sending "refunded" a second time does not mail the team a second time', async () => {
    const order = await h.completedOrder(ann, ben);
    await refundEvent(order);
    await refundEvent(order);
    await settle();
    expect(teamAbout(order)).toHaveLength(1);
  });

  it('Stripe sending "partly refunded" a second time does not mail the team a second time', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const event = () =>
      h.webhook('charge.refunded', {
        payment_intent: order.paymentIntentId,
        refunded: false,
        amount_refunded: 500,
      });
    await event();
    await event();
    await settle();
    expect(teamAbout(order)).toHaveLength(1);
  });

  it('a late payment Stripe would not refund: a dashboard refund ends it, with no second alarm', async () => {
    const { id } = await h.orders.createOrder(ann.id, {
      title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9,
    });
    await h.payments.preparePayment(await h.order(id), ann);
    const order = await h.order(id);
    await h.orders.cancelOrder(id, ann.id);
    const paid = () =>
      h.webhook('payment_intent.succeeded', { id: order.paymentIntentId, metadata: { orderId: id } });
    const refuse = jest
      .spyOn(h.stripe, 'refundPaymentIntent')
      .mockRejectedValue(stripeError('StripeInvalidRequestError', 'Insufficient funds'));
    await paid();
    await settle();
    expect(teamAbout(order)[0].text).toContain('refund it in the Stripe dashboard');
    await refundInDashboard(order);
    // What Stripe answers to a second refund; its next repeat of the event follows
    jest.spyOn(h.stripe, 'isRefunded').mockResolvedValueOnce(true);
    expect(await paid()).toBe(200);
    refuse.mockRestore();
    expect((await h.order(id)).paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
    expect(h.refundsFor(order)).toHaveLength(1);
    expect(teamAbout(order)).toHaveLength(1);
  });
});

describe('Money that a sweep cannot move', () => {
  it('"Helper not paid" says who the helper is', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(order.id, ben.id);
    await h.set(order.id, { doneAt: new Date(Date.now() - 80 * 3600_000) });
    const refuse = jest
      .spyOn(h.stripe, 'createTransfer')
      .mockRejectedValue(stripeError('StripeInvalidRequestError', 'No such destination'));
    await h.orders.payUnansweredOrders();
    refuse.mockRestore();
    await settle();
    const mail = teamAbout(order).find((m) => m.subject.includes('Helper not paid'))!;
    expect(mail.text).toContain(ben.email);
  });

  it('"Monthly payouts had errors" says whose payout failed', async () => {
    h.stripe.balances.set(ben.stripeAccountId, 5000);
    const real = h.stripe.createPayout.bind(h.stripe);
    const refuse = jest.spyOn(h.stripe, 'createPayout').mockImplementation(async (account, cents, key) => {
      if (account === ben.stripeAccountId) throw stripeError('StripeInvalidRequestError', 'No bank account');
      return real(account, cents, key);
    });
    h.mails.length = 0;
    await (h.orders as any).monthlyHelperPayouts(new Date('2038-09-01T10:00:00Z'));
    await h.db.query(`DELETE FROM monthly_payouts WHERE month = '2038-09'`);
    refuse.mockRestore();
    const [mail] = h.teamMails('Monthly payouts had errors');
    expect([ben.email, ben.id, ben.stripeAccountId].some((who) => mail.text.includes(who))).toBe(true);
  });

  // Nothing but a log line: if the person has push off, they never learn of the deadline
  it('"confirm within 72 hours, or the helper is paid" still arrives after a mail outage', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await settle();
    mailDown = true;
    await h.orders.markDone(order.id, ben.id);
    await settle();
    mailDown = false;
    await (h.orders as any).sweep();
    expect(mailsTo(ann).join()).toContain('within 72 hours');
  });
});

describe('News for a user that a mail outage kept back', () => {
  it('does not go out later when the gig has moved on meanwhile', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await settle();
    mailDown = true;
    await h.orders.markDone(order.id, ben.id);
    await settle();
    await h.orders.completeOrder(order.id, ann.id);
    await settle();
    mailDown = false;
    await (h.orders as any).sweep();
    expect(mailsTo(ann).join()).not.toContain('within 72 hours');
  });
});

describe('Safety reports', () => {
  it('a report gives the operator an address to answer the reporter', async () => {
    const [mail] = await report(ann, { reportedUserId: ben.id });
    expect(mail.text).toContain(ann.email);
  });

  it('a report about a chat message says who wrote it', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const message = await h.say(order, ben, 'I know where you live.');
    const [mail] = await report(ann, { messageId: message.id });
    expect(mail.text).toContain('I know where you live.');
    expect(mail.text).toContain(ben.id);
  });

  it('a report from the chat, which names the person and the gig, comes with what the two wrote', async () => {
    const order = await h.acceptedOrder(ann, ben);
    for (let i = 1; i <= 30; i++) await h.say(order, i % 2 ? ann : ben, `Message no. ${i}.`);
    await h.say(order, ben, 'I know where you live.');
    const [mail] = await report(ann, { reportedUserId: ben.id, orderId: order.id, reason: ReportReason.HARASSMENT });
    expect(mail.text).toContain('Reported person: I know where you live.');
    expect(mail.text).toContain('Reporter: Message no. 3.');
    expect(mail.text).not.toContain('Message no. 1.');
    // The next helper's report leaves out what was written to this one
    await h.orders.cancelOrder(order.id, ben.id);
    const dan = await h.user('Dan');
    await h.orders.acceptOrder(order.id, dan.id);
    await h.say(await h.order(order.id), ann, 'Second floor, please.');
    const [next] = await report(dan, { reportedUserId: ann.id, orderId: order.id });
    expect(next.text).toContain('Reported person: Second floor, please.');
    expect(next.text).not.toContain('Message no.');
    const [late] = await report(ann, { reportedUserId: ben.id, orderId: order.id, reason: ReportReason.SAFETY });
    expect(late.text).toContain('may have been for another helper');
    // Somebody who was never in it can't have the team read it
    const cat = await h.user('Cat');
    const [other] = await report(cat, { reportedUserId: ben.id, orderId: order.id });
    expect(other.text).not.toContain('I know where you live.');
  });

  it('the same report again brings the team what was written since, and nothing if nothing was', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const about = { reportedUserId: ben.id, orderId: order.id };
    await h.say(order, ben, 'You are late');
    const [first] = await report(ann, about);
    expect(await report(ann, about)).toHaveLength(1);
    await h.say(order, ben, 'I know where you live');
    const [second] = await report(ann, about);
    expect(second.text).toContain('I know where you live');
    expect(second).not.toBe(first);
  });

  it('a report about a gig says who posted it', async () => {
    const order = await h.paidOrder(ann);
    const [mail] = await report(ben, { orderId: order.id });
    expect(mail.text).toContain(ann.id);
  });

  it('a SAFETY report stands out from a spam report in the subject line', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const [safety] = await report(ann, { reportedUserId: ben.id, orderId: order.id, reason: ReportReason.SAFETY });
    const [spam] = await report(ben, { reportedUserId: ann.id, reason: ReportReason.SPAM });
    expect(safety.subject).not.toEqual(spam.subject);
  });

  it('ten people reporting one person: ten mails, each naming that person', async () => {
    const before = h.mails.length;
    for (let i = 0; i < 10; i++) {
      await report(await h.user('Cat', false), { reportedUserId: ben.id, details: `number ${i}` });
    }
    const mails = h.mails.slice(before).filter((m) => m.to === 'team@example.com');
    expect(mails).toHaveLength(10);
    expect(mails.every((m) => m.text.includes(ben.id))).toBe(true);
  });

  it('a report about someone who has since deleted their account still arrives with the words', async () => {
    const order = await h.completedOrder(ann, ben);
    const message = await h.say(order, ben, 'You will regret this.');
    expect((await h.http('DELETE', '/users/me', { as: ben })).status).toBe(200);
    const [mail] = await report(ann, { reportedUserId: ben.id, messageId: message.id });
    expect(mail.text).toContain('You will regret this.');
  });

  it('a SAFETY report mid-gig after a declined cancellation: the operator can refund with the script', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    await h.orders.answerCancelRequest(order.id, ben.id, CancelAnswer.DECLINE);
    await report(ann, { reportedUserId: ben.id, orderId: order.id, reason: ReportReason.SAFETY });
    expect(await script([order.id, 'refund'])).toMatchObject({ code: 0 });
    expect(h.refundsFor(order)).toHaveLength(1);
  });
});
