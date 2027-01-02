/**
 * Settle an order whose helper declined the requester's cancellation, or whose
 * requester reported a problem with the work:
 *
 * Also work marked done that nobody can answer for: one of the two is suspended,
 * or the 72 hours are over and the helper can't be paid.
 *
 *   node dist/scripts/resolve-dispute.js <orderId> refund   # requester gets the money back
 *   node dist/scripts/resolve-dispute.js <orderId> payout   # helper gets paid, minus the fee
 *
 * Moves real money when Stripe is live. In production, run it as a one-off ECS
 * task with this command, like the migration task in deploy.yml.
 */
import { isUUID } from 'class-validator';
import { OrdersService } from '../orders/orders.service';
import { startForScript } from './start';

async function main() {
  const [orderId, outcome, ...more] = process.argv.slice(2);
  if (more.length || !isUUID(orderId) || (outcome !== 'refund' && outcome !== 'payout')) {
    throw new Error('Usage: resolve-dispute <orderId> <refund|payout>');
  }
  const app = await startForScript();
  try {
    const order = await app.get(OrdersService).resolveDispute(orderId, outcome);
    console.log(`Order ${order.id}: ${order.status}, payment ${order.paymentStatus}`);
  } finally {
    await app.close();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error.message);
    if (/already paid for this gig/.test(error.message)) {
      console.error('The payment to the helper reached Stripe before. Run it again with "payout": that records it and sends nothing twice.');
    }
    if (/reward is still held/.test(error.message)) console.error('Once that is sorted out, run the same command again.');
    process.exit(1);
  },
);
