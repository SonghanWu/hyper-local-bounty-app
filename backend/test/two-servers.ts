import { Harness } from './harness';

/** A second server on the same database, Redis and Stripe account, as during a deploy. */
export async function secondServer(first: Harness): Promise<Harness> {
  const second = await Harness.start();
  second.stripe = first.stripe;
  (second.payments as any).gateway = first.stripe;
  return second;
}
