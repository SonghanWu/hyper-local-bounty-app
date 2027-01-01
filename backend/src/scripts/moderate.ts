/**
 * Act on a report, or on someone who asks by email to be deleted:
 *
 *   node dist/scripts/moderate.js remove-gig <orderId>        # cancel, refund, tell those involved
 *   node dist/scripts/moderate.js suspend <userId|email>      # log out, no way back in, open gigs cancelled
 *   node dist/scripts/moderate.js unsuspend <userId|email>
 *   node dist/scripts/moderate.js delete-account <userId|email>
 *
 * Refunds real money when Stripe is live. In production, run it as a one-off ECS
 * task with this command, like the migration task in deploy.yml.
 */
import { isUUID } from 'class-validator';
import { MailService } from '../mail/mail.service';
import { OrdersService, settleCommand } from '../orders/orders.service';
import { UsersService } from '../users/users.service';
import { startForScript } from './start';

const ACTIONS = ['remove-gig', 'suspend', 'unsuspend', 'delete-account'];

async function main() {
  const [action, target, ...more] = process.argv.slice(2);
  if (more.length || !ACTIONS.includes(action) || !target || (action === 'remove-gig' && !isUUID(target))) {
    throw new Error('Usage: moderate remove-gig <orderId> | suspend|unsuspend|delete-account <userId|email>');
  }
  const app = await startForScript();
  try {
    const orders = app.get(OrdersService);
    const users = app.get(UsersService);
    if (action === 'remove-gig') {
      const order = await orders.removeGig(target);
      console.log(`Gig ${order.id}: ${order.status}, payment ${order.paymentStatus}`);
      return;
    }
    const matches = isUUID(target) ? [await users.findById(target)] : await users.findAllByEmail(target);
    if (matches.length > 1) {
      throw new Error(`Several accounts have this address, name one by its id: ${matches.map((u) => u.id).join(', ')}`);
    }
    const [user] = matches;
    if (!user || user.deletedAt) throw new Error('No such account');
    if (action === 'unsuspend') {
      await users.unsuspend(user.id);
      console.log(`Account ${user.id} can log in again`);
      if (user.suspendedAt && user.email && user.emailVerified) {
        const words = `Hi ${user.name},\n\nYour PinGig account is no longer suspended. You can log in again with the same password.\n\nQuestions: team@pin-gig.com.`;
        await app.get(MailService).send(user.email, 'You can use PinGig again', words).then(
          () => console.log('They were told by mail'),
          (error) => console.log(`The mail that tells them could not be sent: ${error.message}`),
        );
      }
    } else if (action === 'delete-account') {
      await users.deleteAccount(user.id);
      console.log(`Account ${user.id} deleted`);
      if (user.suspendedAt) console.log('It was suspended. Its address can sign up again from now on.');
    } else {
      await users.suspend(user.id);
      console.log(`Account ${user.id} suspended`);
      const { removed, reopened, failed, taken } = await orders.closeGigsOfSuspended(user.id);
      for (const id of removed) console.log(`Gig ${id}: cancelled`);
      for (const id of reopened) console.log(`Gig ${id}: open again, someone else can take it`);
      for (const { id, title, doneAt, disputedAt, cancelRequestedAt, cancelDeclinedAt, chargebackAt } of taken) {
        console.log(
          chargebackAt
            ? `Gig ${id} ("${title}") waits for the bank, which is reviewing the payment. Nothing can be decided before.`
            : disputedAt || cancelDeclinedAt
            ? `Gig ${id} ("${title}") has a dispute. To settle it: ${settleCommand(id)}`
            : doneAt
              ? `Gig ${id} ("${title}") is marked done, and its helper is paid 72 hours after that. To decide now: ${settleCommand(id)}`
              : cancelRequestedAt
              ? `Gig ${id} ("${title}") has an open request to cancel. Without an answer it is cancelled and refunded 48 hours after that.`
              : `Gig ${id} ("${title}") is under way with someone else and goes on. To end it: remove-gig ${id}`,
        );
      }
      if (failed.length) throw new Error(`Not cancelled, run the same command again:\n${failed.join('\n')}`);
    }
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
