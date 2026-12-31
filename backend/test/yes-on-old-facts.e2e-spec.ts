/** A yes given to a question whose facts had changed on another phone. */
import { OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

jest.setTimeout(30000);

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const deleted = async (who: User) => !!(await h.db.getRepository(User).findOne({ where: { id: who.id }, withDeleted: true })).deletedAt;

describe('"Start again" for a mistyped address', () => {
  const startAgain = (who: User) => h.http('DELETE', '/users/me?unverifiedOnly=true', { as: who });

  it('does not delete an account whose email was verified meanwhile', async () => {
    const dee = await h.user('Dee', false);
    const answer = await startAgain(dee);
    expect(answer.status).toBe(409);
    expect(answer.body.message).toBe('Your email is verified already, so nothing was deleted.');
    expect(await deleted(dee)).toBe(false);
  });

  it('still deletes an unverified one', async () => {
    const dee = await h.user('Dee', false, { emailVerified: false });
    expect((await startAgain(dee)).status).toBe(200);
    expect(await deleted(dee)).toBe(true);
  });
});

describe('Saving changes to a gig that was cancelled meanwhile', () => {
  const freeCancelled = async () => {
    const ann = await h.user('Ann', false);
    const { id } = await h.paidOrder(ann);
    await h.set(id, { status: OrderStatus.CANCELLED, paymentStatus: 'NOT_REQUIRED' as any, isDemo: true });
    return { ann, id };
  };
  const save = (who: User, id: string, body: object) => h.http('PUT', `/orders/${id}`, { as: who, body });

  it('does not open it again unless that was on the screen', async () => {
    const { ann, id } = await freeCancelled();
    const answer = await save(ann, id, { title: 'Carry two boxes', reopens: false });
    expect(answer.status).toBe(409);
    expect((await h.order(id)).status).toBe(OrderStatus.CANCELLED);
  });

  it.each([
    ['told it opens again', { reopens: true }],
    ['an older app', {}],
  ])('opens it (%s)', async (_, extra) => {
    const { ann, id } = await freeCancelled();
    expect((await save(ann, id, { title: 'Carry two boxes', ...extra })).status).toBe(200);
    expect((await h.order(id)).status).toBe(OrderStatus.PENDING);
  });
});
