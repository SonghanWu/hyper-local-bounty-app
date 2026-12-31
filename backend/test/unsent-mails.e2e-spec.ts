/** Mails that wait for a retry: they survive a restart, and go out once however many servers sweep. */
import { MailService } from '../src/mail/mail.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness, HOUR } from './harness';
import { secondServer } from './two-servers';

jest.setTimeout(30000);

let a: Harness;
/** Stands for the server after a restart, or the one beside it: nothing of `a`'s is in its memory. */
let b: Harness;
let ann: User, ben: User;
let mail: 'up' | 'down' | 'slow';
let slow: Array<() => void> = [];
/** What arrived, from either server. */
let arrived: Array<{ to: string; subject: string; text: string }> = [];

beforeAll(async () => {
  a = await Harness.start();
  b = await secondServer(a);
  for (const server of [a, b]) {
    (server.get(MailService).send as jest.Mock).mockImplementation(async (to, subject, text) => {
      if (mail === 'down') throw new Error('mail is down');
      if (mail === 'slow') await new Promise<void>((r) => slow.push(r));
      arrived.push({ to, subject, text });
    });
  }
});
afterAll(async () => {
  await b.stop();
  await a.stop();
});
beforeEach(async () => {
  mail = 'up';
  slow = [];
  await a.db.query('DELETE FROM unsent_mails').catch(() => undefined);
  [ann, ben] = [await a.user('Ann', false), await a.user('Ben')];
  arrived = [];
});

const settle = () => new Promise((r) => setTimeout(r, 150));
const sweep = (server: Harness): Promise<void> => (server.orders as any).sweep();
const kept = (): Promise<any[]> => a.db.query('SELECT * FROM unsent_mails ORDER BY id');
const to = (who: User) => arrived.filter((m) => m.to === who.email);

/** Ben drops out while mail is down, so Ann's news has to wait. */
async function annMissesNews() {
  const { id } = await a.acceptedOrder(ann, ben);
  await settle();
  arrived = [];
  mail = 'down';
  await a.orders.cancelOrder(id, ben.id);
  await settle();
  return id;
}

describe('A mail that waits for a retry', () => {
  it('is sent by the server that comes after a restart, once, and then forgotten', async () => {
    const id = await annMissesNews();
    await sweep(b); // still down
    mail = 'up';
    await sweep(b);
    await sweep(b);
    expect(to(ann)).toHaveLength(1);
    await sweep(a);
    expect(to(ann)).toEqual([expect.objectContaining({ text: expect.stringContaining('dropped out') })]);
    expect(await kept()).toEqual([]);
    expect((await a.order(id)).helperId).toBeNull();
  });

  it('is kept with the user id, not the address or name', async () => {
    await annMissesNews();
    const rows = await kept();
    expect(rows).toEqual([expect.objectContaining({ userId: ann.id })]);
    expect(JSON.stringify(rows)).not.toContain(ann.email);
  });

  it('a payout mail survives a restart too', async () => {
    mail = 'down';
    await a.payments.onPayoutSent!(ben, 3400, `key_${ben.id}`);
    await settle();
    mail = 'up';
    await sweep(b);
    expect(to(ben)).toHaveLength(1);
    await sweep(a);
    expect(to(ben)).toEqual([
      expect.objectContaining({ subject: 'Your PinGig payout is on its way', text: expect.stringMatching(/^Hi Ben,.*\$34\.00/s) }),
    ]);
    expect(await kept()).toEqual([]);
  });

  it('goes out once when two servers sweep at once, and slow mail holds up no gig', async () => {
    const ids = [await annMissesNews()];
    mail = 'up';
    ids.push(await annMissesNews(), await annMissesNews());
    arrived = [];
    mail = 'slow';
    const both = Promise.all([sweep(a), sweep(b)]);
    // Each has claimed a mail of its own and waits for the mail server, and the gigs can still be used
    for (let i = 0; i < 100 && slow.length < 2; i++) await settle();
    expect(slow).toHaveLength(2);
    mail = 'up';
    await a.orders.cancelOrder((await a.paidOrder(ann)).id, ann.id);
    await a.orders.acceptOrder((await a.paidOrder(ann)).id, ben.id);
    arrived = arrived.filter((m) => m.text.includes('dropped out'));
    const release = setInterval(() => slow.splice(0).forEach((r) => r()), 20);
    await both;
    clearInterval(release);
    await sweep(a);
    expect(to(ann).filter((m) => m.text.includes('dropped out'))).toHaveLength(ids.length);
    expect(await kept()).toEqual([]);
  });

  it('an address that is always refused does not hold up the others', async () => {
    const refused: User[] = [];
    for (let i = 0; i < 4; i++) {
      refused.push(ann);
      await annMissesNews();
      ann = await a.user('Ann', false);
    }
    await annMissesNews();
    mail = 'up';
    const send = b.get(MailService).send as jest.Mock;
    const usual = send.getMockImplementation();
    send.mockImplementation(async (address, ...rest) => {
      if (refused.some((who) => who.email === address)) throw new Error('address refused');
      return usual(address, ...rest);
    });
    await sweep(b);
    await sweep(b);
    expect(to(ann)).toHaveLength(1);
    expect(await kept()).toHaveLength(4);
    send.mockImplementation(usual);
    await sweep(b);
    expect(await kept()).toEqual([]);
  });

  it('is dropped after a day, also while mail is still down', async () => {
    await annMissesNews();
    expect(await kept()).toHaveLength(1);
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * HOUR);
    try {
      await sweep(b);
    } finally {
      later.mockRestore();
    }
    expect(await kept()).toEqual([]);
    mail = 'up';
    await sweep(b);
    expect(to(ann)).toEqual([]);
  });

  it('is dropped when the gig has moved on', async () => {
    const id = await annMissesNews();
    expect(await kept()).toHaveLength(1);
    mail = 'up';
    await a.orders.acceptOrder(id, ben.id);
    await settle();
    arrived = [];
    await sweep(b);
    expect(to(ann)).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  it('goes with the account when it is deleted', async () => {
    const id = await annMissesNews();
    expect(await kept()).toHaveLength(1);
    await a.orders.cancelOrder(id, ann.id);
    await a.get(UsersService).deleteAccount(ann.id);
    expect(await kept()).toEqual([]);
    mail = 'up';
    await sweep(b);
    expect(to(ann)).toEqual([]);
  });

  it('of someone suspended meanwhile says whom to ask', async () => {
    await annMissesNews();
    await a.db.getRepository(User).update(ann.id, { suspendedAt: new Date() });
    mail = 'up';
    await sweep(b);
    expect(to(ann)).toEqual([expect.objectContaining({ text: expect.stringContaining('Questions: team@pin-gig.com.') })]);
  });

  it('waits in memory while the database cannot take it', async () => {
    const real = a.db.getRepository.bind(a.db);
    const out = jest.spyOn(a.db, 'getRepository').mockImplementation((entity: any) => {
      const repository: any = real(entity);
      if (entity?.name !== 'UnsentMail') return repository;
      return { insert: async () => Promise.reject(new Error('Connection terminated unexpectedly')) } as any;
    });
    // Gig news is saved with the gig, so this is news that is still only kept once its mail fails
    mail = 'down';
    await a.db.query(`UPDATE users SET "stripeAccountId" = $2 WHERE id = $1`, [ann.id, `acct_memory_${Date.now()}`]);
    const { stripeAccountId } = await a.db.getRepository('User').findOneByOrFail({ id: ann.id });
    const { NotificationsService } = require('../src/notifications/notifications.service');
    jest.spyOn(a.get(NotificationsService) as any, 'sendToUser').mockResolvedValueOnce(true);
    await a.payments.onPayoutReturned!(stripeAccountId, { id: `po_memory_${Date.now()}`, amount: 1500 });
    out.mockRestore();
    expect(await kept()).toEqual([]);
    mail = 'up';
    await sweep(a);
    expect(to(ann)).toHaveLength(1);
  });
});
