import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** A bank's question becomes a chargeback, and a payout is canceled. */
let h: Harness;
let ann: User;
let ben: User;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
  h.mails.length = 0;
});

type Paid = { id: string; paymentIntentId: string };
const news = (order: Paid, type: string, status = 'needs_response') =>
  h.webhook(`charge.dispute.${type}`, { id: `dp_${order.id}`, payment_intent: order.paymentIntentId, status });
const asked = (order: Paid) => news(order, 'created', 'warning_needs_response');
const told = (text: string) => h.teamMails('').filter((m) => m.text.includes(text)).length;
const escalations = () => told('is now a chargeback');
const payday = (day: string) => {
  const orders: any = h.orders;
  orders.payoutsDoneFor = null;
  return orders.monthlyHelperPayouts(new Date(`${day}T10:00:00Z`));
};
const holds = (order: { id: string }) =>
  h.stripe.transfers.filter((t) => t.orderId === order.id).reduce((sum, t) => sum + t.amount, 0) -
  h.stripe.reversals.filter((r) => r.orderId === order.id).length * 1700;

it.each([
  ['updated', 'funds_withdrawn'],
  ['funds_withdrawn', 'updated'],
])('an inquiry that becomes a chargeback (%s first) is told once', async (first, second) => {
  const order = await h.paidOrder(ann);
  await asked(order);
  for (const type of [first, second, first, second]) expect(await news(order, type)).toBe(200);
  await asked(order);

  expect(escalations()).toBe(1);
  expect(told('deadline, or it is lost automatically. The reward stays frozen.')).toBe(1);
  expect((await h.order(order.id)).chargebackAt).not.toBeNull();
});

it('after the helper was paid, their share stays taken back', async () => {
  const order = await h.completedOrder(ann, ben);
  await asked(order);

  await news(order, 'funds_withdrawn');

  expect(escalations()).toBe(1);
  expect(told("The helper's share stays taken back")).toBe(1);
  expect(holds(order)).toBe(0);
});

it.each(['updated', 'funds_withdrawn'])('"%s" before "created" opens the chargeback, once', async (type) => {
  const order = await h.completedOrder(ann, ben);

  expect(await news(order, type)).toBe(200);
  await asked(order);
  await news(order, 'updated');
  await news(order, 'funds_withdrawn');

  expect(told('The bank opened a chargeback')).toBe(1);
  expect(told('only a question')).toBe(0);
  expect(escalations()).toBe(0);
  expect(holds(order)).toBe(0);
});

it('news of the chargeback after it was closed changes nothing', async () => {
  const order = await h.completedOrder(ann, ben);
  await asked(order);
  await news(order, 'closed', 'won');
  h.mails.length = 0;

  expect(await news(order, 'updated')).toBe(200);
  expect(await news(order, 'funds_withdrawn')).toBe(200);

  expect(h.teamMails('')).toHaveLength(0);
  expect((await h.order(order.id)).chargebackAt).toBeNull();
  expect(holds(order)).toBe(1700);
});

it('edits to a chargeback or an inquiry send nothing', async () => {
  const order = await h.paidOrder(ann);
  await news(order, 'created');
  const other = await h.paidOrder(ann);
  await asked(other);
  h.mails.length = 0;

  await news(order, 'updated');
  await news(order, 'funds_withdrawn');
  await news(other, 'updated', 'warning_under_review');

  expect(h.teamMails('')).toHaveLength(0);
});

it('an inquiry heard of before this was kept is still told, by what Stripe says changed', async () => {
  const order = await h.paidOrder(ann);
  await asked(order);
  await h.db.query('DELETE FROM team_notices WHERE key = $1', [`inquiry dp_${order.id}`]);
  const object = { id: `dp_${order.id}`, payment_intent: order.paymentIntentId, status: 'needs_response' };

  await h.payments.handleWebhook(
    Buffer.from(JSON.stringify({ type: 'charge.dispute.updated', data: { object, previous_attributes: { status: 'warning_needs_response' } } })),
    undefined,
  );

  expect(escalations()).toBe(1);
});

it('a canceled payout is told truthfully, once, and paid out again next month', async () => {
  await h.completedOrder(ann, ben);
  const account = ben.stripeAccountId!;
  h.stripe.balances.set(account, 3400);
  await payday('2035-03-01');
  const sent = () => h.stripe.payouts.filter((p) => p.accountId === account);
  expect(sent()).toHaveLength(1);
  h.stripe.balances.set(account, 3400);
  h.mails.length = 0;

  const event = { type: 'payout.canceled', account, data: { object: { id: `po_${ben.id}`, amount: 3400 } } };
  await h.payments.handleWebhook(Buffer.from(JSON.stringify(event)), undefined);
  await h.payments.handleWebhook(Buffer.from(JSON.stringify(event)), undefined);

  expect(h.mails.filter((m) => m.text.includes('payout of $34.00 was cancelled'))).toHaveLength(1);
  expect(h.mails.filter((m) => m.text.includes('returned'))).toHaveLength(0);
  await payday('2035-04-01');
  expect(sent()).toHaveLength(2);
});
