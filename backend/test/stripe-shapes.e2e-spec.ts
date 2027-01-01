import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** Answers of Stripe that its library's types name and the stand-ins never gave. */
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
const dispute = (order: Paid, type: 'created' | 'closed', status: string, card_case = 'chargeback') =>
  h.webhook(`charge.dispute.${type}`, {
    id: `dp_${order.id}`, payment_intent: order.paymentIntentId, amount: 2000, status,
    payment_method_details: { type: 'card', card: { case_type: card_case } },
  });
/** What the helper has of this gig's money, in cents. */
const holds = (order: { id: string }) =>
  h.stripe.transfers.filter((t) => t.orderId === order.id).reduce((sum, t) => sum + t.amount, 0) -
  h.stripe.reversals.filter((r) => r.orderId === order.id).length * 1700;

// "prevented" and "resolution": refunded by a rule in our Stripe account before a chargeback was needed
it('a dispute closed as prevented does not pay the helper again', async () => {
  const order = await h.completedOrder(ann, ben);
  await dispute(order, 'created', 'needs_response');
  expect(holds(order)).toBe(0);

  expect(await dispute(order, 'closed', 'prevented', 'resolution')).toBe(200);

  expect(holds(order)).toBe(0);
  expect((await h.order(order.id)).bankReturnedAt).not.toBeNull();
  expect(h.teamMails('chargeback lost')).toHaveLength(1);
});

it('a dispute that opens as prevented is not left waiting for a decision', async () => {
  const order = await h.acceptedOrder(ann, ben);

  expect(await dispute(order, 'created', 'prevented', 'resolution')).toBe(200);

  const after = await h.order(order.id);
  expect(after.chargebackAt).toBeNull();
  expect(after.status).toBe('CANCELLED');
  expect(after.paymentStatus).toBe('REFUNDED');
});

it('a dispute the card network blocked takes nothing, so the gig goes on', async () => {
  const order = await h.acceptedOrder(ann, ben);

  expect(await dispute(order, 'created', 'prevented', 'block')).toBe(200);

  expect(await h.order(order.id)).toMatchObject({ chargebackAt: null, status: 'ACCEPTED', paymentStatus: 'PAID' });
});
