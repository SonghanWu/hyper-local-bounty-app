import { randomUUID } from 'crypto';
import { Order, OrderPaymentStatus as Pay, OrderStatus as Status } from '../src/orders/order.entity';
import { SafetyService } from '../src/safety/safety.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/**
 * Every action, by every kind of person, in every state a gig can be in.
 * Allowed actions must have exactly the listed effect. All others must be
 * refused and leave the gig and the money alone.
 */
let h: Harness;
type Role = 'requester' | 'helper' | 'stranger' | 'blocked' | 'unverified' | 'without payouts';
const people = {} as Record<Role, User>;

beforeAll(async () => {
  h = await Harness.start();
  people.requester = await h.user('Ann');
  people.helper = await h.user('Ben');
  people.stranger = await h.user('Cat');
  people.blocked = await h.user('Dan');
  people.unverified = await h.user('Eve', true, { emailVerified: false });
  people['without payouts'] = await h.user('Fay', false);
  await h.get(SafetyService).blockUser(people.requester.id, people.blocked.id);
});
afterAll(() => h.stop());

const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const accepted = async (columns: Partial<Order> = {}) => {
  const { id } = await h.acceptedOrder(people.requester, people.helper);
  if (Object.keys(columns).length) await h.set(id, columns);
  return id;
};

const STATES = {
  unpaid: async () =>
    (
      await h.orders.createOrder(people.requester.id, {
        title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9,
      })
    ).id,
  open: async () => (await h.paidOrder(people.requester)).id,
  accepted: () => accepted(),
  done: () => accepted({ doneAt: ago(1) }),
  'done, 73 hours ago': () => accepted({ doneAt: ago(73) }),
  'problem reported': () => accepted({ doneAt: ago(2), disputedAt: ago(1) }),
  'cancel requested': () => accepted({ cancelRequestedAt: ago(1) }),
  'cancel requested, 49 hours ago': () => accepted({ cancelRequestedAt: ago(49) }),
  'cancel declined': () => accepted({ cancelRequestedAt: ago(2), cancelDeclinedAt: ago(1) }),
  'on hold by the bank': () => accepted({ chargebackAt: ago(1) }),
  completed: async () => (await h.completedOrder(people.requester, people.helper)).id,
  cancelled: async () => {
    const id = await accepted();
    await h.orders.cancelOrder(id, people.helper.id);
    await h.orders.cancelOrder(id, people.requester.id);
    await h.set(id, { helperId: people.helper.id });
    return id;
  },
};
type State = keyof typeof STATES;

const ACTIONS: Record<string, [method: string, path: string, body?: object]> = {
  view: ['GET', '/orders/:id'],
  accept: ['POST', '/orders/:id/accept', {}],
  complete: ['POST', '/orders/:id/complete', {}],
  cancel: ['POST', '/orders/:id/cancel', {}],
  'mark done': ['POST', '/orders/:id/mark-done', {}],
  'report a problem': ['POST', '/orders/:id/dispute', {}],
  'agree to cancel': ['POST', '/orders/:id/cancel-request/approve', {}],
  'refuse to cancel': ['POST', '/orders/:id/cancel-request/decline', {}],
  edit: ['PUT', '/orders/:id', { title: 'Carry 3 boxes' }],
  pay: ['POST', '/payments/orders/:id/payment-sheet', {}],
  'read the chat': ['GET', '/chat/:id/messages'],
};

const LOOKS_ONLY = {};
const PAID_OUT = { status: Status.COMPLETED, paymentStatus: Pay.PAID_OUT };
const REFUNDED = { status: Status.CANCELLED, paymentStatus: Pay.REFUNDED };
const REOPENED = { status: Status.PENDING, paymentStatus: Pay.PAID, helperId: null, doneAt: null, cancelRequestedAt: null };
const TIME = expect.any(Date);

/** What is allowed, and what it does to the gig. */
const ALLOWED: Record<State, Partial<Record<Role, Record<string, object>>>> = {
  unpaid: {
    requester: {
      cancel: { status: Status.CANCELLED, paymentStatus: Pay.CANCELLED },
      edit: { title: 'Carry 3 boxes', status: Status.PENDING, paymentStatus: Pay.REQUIRES_PAYMENT },
      pay: { paymentIntentId: expect.stringMatching(/^pi_/), paymentStatus: Pay.REQUIRES_PAYMENT },
    },
  },
  open: {
    requester: { cancel: REFUNDED, edit: { title: 'Carry 3 boxes', status: Status.PENDING, paymentStatus: Pay.PAID } },
    stranger: { view: LOOKS_ONLY, get accept() { return { status: Status.ACCEPTED, helperId: people.stranger.id, acceptedAt: TIME }; } },
    unverified: { view: LOOKS_ONLY },
    'without payouts': { view: LOOKS_ONLY },
  },
  accepted: {
    requester: { complete: PAID_OUT, cancel: { status: Status.ACCEPTED, cancelRequestedAt: TIME } },
    helper: { cancel: REOPENED, 'mark done': { status: Status.ACCEPTED, doneAt: TIME } },
  },
  done: {
    requester: { complete: PAID_OUT, 'report a problem': { status: Status.ACCEPTED, disputedAt: TIME } },
    helper: { cancel: REOPENED },
  },
  'done, 73 hours ago': { requester: { complete: PAID_OUT }, helper: { cancel: REOPENED } },
  'problem reported': { requester: { complete: PAID_OUT }, helper: { cancel: REFUNDED } },
  'cancel requested': {
    requester: { complete: PAID_OUT },
    helper: { cancel: REFUNDED, 'agree to cancel': REFUNDED, 'refuse to cancel': { status: Status.ACCEPTED, cancelDeclinedAt: TIME } },
  },
  'cancel requested, 49 hours ago': {
    requester: { complete: PAID_OUT, cancel: REFUNDED },
    helper: { cancel: REFUNDED, 'agree to cancel': REFUNDED },
  },
  'cancel declined': { requester: { complete: PAID_OUT }, helper: { cancel: REFUNDED } },
  // The money is frozen, so nobody new may start work on it
  'on hold by the bank': {
    requester: { cancel: { status: Status.ACCEPTED, cancelRequestedAt: TIME } },
    helper: { cancel: { status: Status.CANCELLED, paymentStatus: Pay.PAID }, 'mark done': { status: Status.ACCEPTED, doneAt: TIME } },
  },
  completed: {},
  cancelled: {},
};
for (const allowed of Object.values(ALLOWED)) {
  // The two people involved can always look back
  allowed.requester = Object.assign(allowed.requester ?? {}, { view: LOOKS_ONLY, 'read the chat': LOOKS_ONLY });
}
const HAS_HELPER = (state: State) => state !== 'unpaid' && state !== 'open';

for (const state of Object.keys(STATES) as State[]) {
  const roles: Role[] = ['requester', ...(HAS_HELPER(state) ? (['helper'] as const) : []), 'stranger', 'blocked', 'unverified', 'without payouts'];
  // Accepting again is a retry after a lost answer: they already have it
  const retry = !['unpaid', 'open', 'completed', 'cancelled'].includes(state) && { accept: LOOKS_ONLY };
  if (HAS_HELPER(state)) ALLOWED[state].helper = Object.assign(ALLOWED[state].helper ?? {}, { view: LOOKS_ONLY, 'read the chat': LOOKS_ONLY, ...retry });

  describe(`A gig that is ${state}`, () => {
    describe.each(roles)('%s', (role) => {
      it.each(Object.keys(ACTIONS))('%s', async (action) => {
        const allowedHere = ALLOWED[state][role] ?? {};
        const id = await STATES[state]();
        const before = await h.order(id);
        const [transfers, refunds] = [h.transfersFor(before).length, h.refundsFor(before).length];
        const [method, path, body] = ACTIONS[action];

        const { status } = await h.http(method, path.replace(':id', id), { as: people[role], body });
        const after = await h.order(id);
        const moved = [h.transfersFor(before).length - transfers, h.refundsFor(before).length - refunds];

        if (!(action in allowedHere)) {
          expect([400, 403, 404]).toContain(status);
          expect(after).toEqual(before);
          expect(moved).toEqual([0, 0]);
          return;
        }
        const effect = allowedHere[action];
        expect([200, 201]).toContain(status);
        expect(after).toMatchObject(effect);
        if (effect === LOOKS_ONLY) expect(after).toEqual(before);
        expect(moved).toEqual([effect === PAID_OUT ? 1 : 0, effect === REFUNDED ? 1 : 0]);
      });
    });
  });
}

describe('Two people act on one gig at the same moment', () => {
  const act = (action: string, role: Role, id: string) => {
    const [method, path, body] = ACTIONS[action];
    return h.http(method, path.replace(':id', id), { as: people[role], body });
  };
  it.each<[State, string, Role, string, Role]>([
    ['accepted', 'complete', 'requester', 'complete', 'requester'],
    ['accepted', 'complete', 'requester', 'cancel', 'helper'],
    ['accepted', 'cancel', 'requester', 'mark done', 'helper'],
    ['done', 'complete', 'requester', 'report a problem', 'requester'],
    ['done', 'complete', 'requester', 'cancel', 'helper'],
    ['done', 'report a problem', 'requester', 'cancel', 'helper'],
    ['problem reported', 'complete', 'requester', 'cancel', 'helper'],
    ['cancel requested', 'complete', 'requester', 'agree to cancel', 'helper'],
    ['cancel requested', 'agree to cancel', 'helper', 'refuse to cancel', 'helper'],
    ['cancel requested', 'agree to cancel', 'helper', 'agree to cancel', 'helper'],
    ['cancel requested, 49 hours ago', 'cancel', 'requester', 'agree to cancel', 'helper'],
    ['open', 'cancel', 'requester', 'accept', 'stranger'],
    ['open', 'cancel', 'requester', 'cancel', 'requester'],
    ['open', 'edit', 'requester', 'accept', 'stranger'],
    ['unpaid', 'pay', 'requester', 'pay', 'requester'],
    ['unpaid', 'pay', 'requester', 'cancel', 'requester'],
  ])('%s: %s by the %s and %s by the %s', async (state, first, firstRole, second, secondRole) => {
    for (let round = 0; round < 5; round++) {
      const id = await STATES[state]();
      await Promise.all([act(first, firstRole, id), act(second, secondRole, id), act(first, firstRole, id)]);
      const order = await h.order(id);
      // The reward leaves at most once, and only the way the gig says it did
      expect(h.transfersFor(order)).toHaveLength(order.paymentStatus === Pay.PAID_OUT ? 1 : 0);
      expect(h.refundsFor(order)).toHaveLength(order.paymentStatus === Pay.REFUNDED ? 1 : 0);
      expect(order.status === Status.COMPLETED).toBe(order.paymentStatus === Pay.PAID_OUT);
    }
  });
});

it.each(Object.entries(ACTIONS))('%s: a gig that is not there is said to be gone', async (_, [method, path, body]) => {
  const answer = await h.http(method, path.replace(':id', randomUUID()), { as: people.requester, body });
  expect(answer.status).toBe(404);
  expect(answer.body.message).toMatch(/^(This gig is no longer available|There is no gig |This gig was not found)/);
});
