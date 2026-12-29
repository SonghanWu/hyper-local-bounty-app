/** History that would take an hour to tap in: the same requests, without the screens. */
import { stripeEvent } from './backend';
import type { Phone } from './phone';

export async function setUpPayouts(helper: Phone) {
  const { url } = await helper.call('post', '/payments/connect/onboard');
  await stripeEvent('account.updated', { id: url.split('/').pop(), payouts_enabled: true });
}

/** A posted and paid gig. Returns its id. */
export async function paidGig(requester: Phone, title: string, rewardAmount = 20) {
  const { order } = await requester.call('post', '/orders', {
    title,
    rewardAmount,
    ...requester.device.location,
  });
  const sheet = await requester.call('post', `/payments/orders/${order.id}/payment-sheet`);
  const id = sheet.paymentIntentClientSecret.replace('_secret_fake', '');
  await stripeEvent('payment_intent.succeeded', { id, latest_charge: `ch_${order.id}`, metadata: { orderId: order.id } });
  return order.id as string;
}

/** A gig from start to finish. The helper needs payouts set up. */
export async function finishedGig(requester: Phone, helper: Phone, title: string, reward: number) {
  const id = await paidGig(requester, title, reward);
  await helper.call('post', `/orders/${id}/accept`);
  await helper.call('post', `/orders/${id}/mark-done`);
  await requester.call('post', `/orders/${id}/complete`);
  return id;
}
