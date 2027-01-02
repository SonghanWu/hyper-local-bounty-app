import { randomUUID } from 'crypto';
import { MailService } from '../src/mail/mail.service';
import { User } from '../src/users/user.entity';
import { UserBlock } from '../src/safety/user-block.entity';
import { Harness } from './harness';

let h: Harness;
let requester: User;
let helper: User;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  requester = await h.user('Ann', false);
  helper = await h.user('Ben');
});

const cancel = (id: string, as: User, outcome?: string) =>
  h.http('POST', `/orders/${id}/cancel`, { as, body: outcome && { outcome } });

describe('Cancelling after the gig changed under the question', () => {
  it('does nothing when a helper took the gig meanwhile, and older apps work as before', async () => {
    const order = await h.acceptedOrder(requester, helper);
    const refused = await cancel(order.id, requester, 'CANCELLED');
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/helper has just taken this gig/);
    expect((await h.order(order.id)).cancelRequestedAt).toBeNull();
    expect((await cancel(order.id, requester)).status).toBe(201);
    expect((await h.order(order.id)).cancelRequestedAt).not.toBeNull();
  });

  it('does not ask a helper who is gone, nor end a gig on a yes to dropping out', async () => {
    const order = await h.acceptedOrder(requester, helper);
    expect((await cancel(order.id, requester, 'ASKED')).status).toBe(201);
    const refused = await cancel(order.id, helper, 'REOPENED');
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/requester has just asked to cancel/);
    expect((await h.order(order.id)).status).toBe('ACCEPTED');

    const other = await h.paidOrder(requester);
    const gone = await cancel(other.id, requester, 'ASKED');
    expect(gone.status).toBe(409);
    expect((await h.order(other.id)).status).toBe('PENDING');
    expect((await cancel(other.id, requester, 'CANCELLED')).status).toBe(201);
  });

  it('a yes to dropping out does not end the gig when the bank or the requester came in between', async () => {
    const held = await h.acceptedOrder(requester, helper);
    await h.webhook('charge.dispute.created', { id: `dp_${held.id}`, payment_intent: held.paymentIntentId });
    const reported = await h.acceptedOrder(requester, helper);
    await h.orders.markDone(reported.id, helper.id);
    await h.http('POST', `/orders/${reported.id}/dispute`, { as: requester, body: {} });
    for (const [{ id }, why] of [
      [held, "The requester's bank is now reviewing the payment"],
      [reported, 'The requester has just reported a problem'],
    ] as const) {
      const refused = await cancel(id, helper, 'REOPENED');
      expect(refused.status).toBe(409);
      expect(refused.body.message).toBe(`${why}, so nothing was cancelled. Look at it again before you choose.`);
      expect(await h.order(id)).toMatchObject({ status: 'ACCEPTED', helperId: helper.id });
      // Knowing it, they can
      expect((await cancel(id, helper, 'CANCELLED')).status).toBe(201);
      expect((await h.order(id)).status).toBe('CANCELLED');
    }
  });
});

describe('A reset code mailed before', () => {
  it('still works when mailing a newer one failed', async () => {
    const send = h.get(MailService).send as unknown as jest.Mock;
    const email = `${randomUUID().slice(0, 8)}@example.org`;
    const post = (path: string, body: unknown) => h.http('POST', path, { body });
    await post('/auth/register', { email, password: 'Passw0rd1', name: 'Nia' });
    h.mails.length = 0;
    await post('/auth/forgot-password', { email });
    const code = h.mails.find((m) => m.to === email).text.match(/code is (\d+)/)[1];
    await h.db.getRepository(User).update({ email }, { passwordResetSentAt: new Date(Date.now() - 61_000) });
    send.mockImplementationOnce(async () => Promise.reject(new Error('mail provider down')));
    await post('/auth/forgot-password', { email });
    await new Promise((r) => setTimeout(r, 300));
    expect((await post('/auth/reset-password', { email, code, newPassword: 'N3wPassword' })).status).toBe(200);
  });
});

describe('A chat that takes no messages', () => {
  const chat = async (id: string) => (await h.http('GET', `/chat/${id}/messages`, { as: requester })).body.closed;

  it('says why before anyone writes', async () => {
    const order = await h.acceptedOrder(requester, helper);
    expect(await chat(order.id)).toBeNull();
    await h.db.getRepository(UserBlock).insert({ blockerId: helper.id, blockedId: requester.id });
    expect(await chat(order.id)).toBe('No message can be sent in this chat.');
    // PinGig is about to decide, and asked them to explain in this chat
    for (const since of ['disputedAt', 'cancelDeclinedAt']) {
      await h.db.query(`UPDATE orders SET "${since}" = now() WHERE id = $1`, [order.id]);
      expect(await chat(order.id)).toMatch(/Email team@pin-gig.com what happened with this gig\.$/);
      await h.db.query(`UPDATE orders SET "${since}" = NULL WHERE id = $1`, [order.id]);
    }
    await h.db.getRepository(User).update(helper.id, { deletedAt: new Date() });
    expect(await chat(order.id)).toMatch(/deleted their account/);
  });
});
