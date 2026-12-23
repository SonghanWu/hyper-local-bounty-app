/**
 * Settle an order whose helper declined the requester's cancellation, or whose
 * requester reported a problem with the work:
 *
 *   node dist/scripts/resolve-dispute.js <orderId> refund   # requester gets the money back
 *   node dist/scripts/resolve-dispute.js <orderId> payout   # helper gets paid, minus the fee
 *
 * Moves real money when Stripe is live. In production, run it as a one-off ECS
 * task with this command, like the migration task in deploy.yml.
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { OrdersService } from '../orders/orders.service';

async function main() {
  const [orderId, outcome] = process.argv.slice(2);
  if (!orderId || (outcome !== 'refund' && outcome !== 'payout')) {
    throw new Error('Usage: resolve-dispute <orderId> <refund|payout>');
  }
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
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
    process.exit(1);
  },
);
