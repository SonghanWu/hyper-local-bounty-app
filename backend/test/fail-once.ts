/**
 * Fail the Nth database statement, or the Nth Stripe call, of an operation
 * once: before it is done, or done with the answer lost.
 */
import { Client } from 'pg';
import { allTold } from '../src/common/before-leaving';
import { NotificationsService } from '../src/notifications/notifications.service';
import { FakeStripeGateway } from '../src/payments/stripe-gateway';
import { Harness, stripeError } from './harness';

export type Target = 'db' | 'stripe';
export interface Trouble {
  target: Target;
  after: boolean;
  n: number;
}
let armed: (Trouble & { seen: number; hit: string }) | null = null;

const due = (target: Target, what: string) => {
  if (!armed || armed.target !== target || ++armed.seen !== armed.n) return false;
  armed.hit = what;
  return true;
};

const realQuery = Client.prototype.query as any;

export function arm(trouble: Trouble | null) {
  armed = trouble && { ...trouble, seen: 0, hit: '' };
}
/** Back to normal. What failed, or '' if the operation has no such step. */
export function disarm(): string {
  const { hit = '' } = armed ?? {};
  armed = null;
  return hit;
}

/** Returns the undo. */
export function install(h: Harness): () => void {
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async () => undefined as any);
  (Client.prototype as any).query = function (this: any, ...args: any[]) {
    const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    const fails = typeof args[args.length - 1] !== 'function' && due('db', sql);
    if (!fails) return realQuery.apply(this, args);
    // Refused by the database: the transaction is aborted, as with any real error
    if (!armed!.after) return realQuery.call(this, 'SELECT 1/0');
    // Done, but the connection broke before the answer
    return realQuery.apply(this, args).then(() => {
      this.connection.stream.destroy();
      throw new Error('Connection terminated unexpectedly');
    });
  };
  const stripe = h.stripe as any;
  for (const name of Object.getOwnPropertyNames(FakeStripeGateway.prototype)) {
    if (['constructor', 'hear', 'once', 'constructWebhookEvent'].includes(name)) continue;
    const real = stripe[name];
    stripe[name] = (...args: any[]) => {
      if (!due('stripe', name)) return real.apply(stripe, args);
      const fail = () => {
        throw stripeError('StripeConnectionError', 'Stripe did not answer');
      };
      return armed!.after ? Promise.resolve(real.apply(stripe, args)).then(fail) : Promise.resolve().then(fail);
    };
  }
  return () => {
    (Client.prototype as any).query = realQuery;
  };
}

export const sweeps = async (h: Harness) => {
  // Mails held for later are due
  await h.db.query(`UPDATE unsent_mails SET since = since - interval '1 hour'`);
  await h.orders.settleDisputes();
  await h.orders.expireCancelRequests();
  await h.orders.payUnansweredOrders();
  await h.orders.retryTeamMails();
  await (h.orders as any).retryMails();
};
/** Nothing is on its way any more: a mail of the setup would count as one of the operation's. */
export const quiet = async () => {
  await new Promise((r) => setTimeout(r, 40));
  await allTold(5000);
};

/** Sent, and then the note of it was lost: once more is better than never. */
export const onlyTheNoteLost = (hit: string) => /unsent_mails|unsentTeamMail|COMMIT/.test(hit);

/** No lock or transaction is left behind. */
export async function nothingLocked(h: Harness, ids: string[]) {
  for (const id of ids) await h.db.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE NOWAIT', [id]);
  const [{ open }] = await h.db.query(
    `SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in%'`,
  );
  expect(open).toBe(0);
}

/** Every step of `run` fails once; each end must equal the clean one. */
export async function failEveryStep<T>(name: string, run: (trouble: Trouble | null) => Promise<{ result: T; hit: string }>) {
  const { result: clean } = await run(null);
  const wrong: string[] = [];
  const points: Record<string, number> = {};
  for (const target of ['db', 'stripe'] as Target[]) {
    for (const after of [false, true]) {
      let n = 1;
      for (; n < 150; n++) {
        const { result, hit } = await run({ target, after, n });
        if (!hit) break;
        if (JSON.stringify(result) !== JSON.stringify(clean)) {
          wrong.push(`${target} #${n} ${after ? 'answer lost' : 'refused'} (${hit.slice(0, 90)}): ${JSON.stringify(result)}`);
        }
      }
      points[`${target} ${after ? 'after' : 'before'}`] = n - 1;
    }
  }
  process.stdout.write(`${name}: ${JSON.stringify(points)}\nclean: ${JSON.stringify(clean)}\n`);
  expect(wrong).toEqual([]);
  return clean;
}
