import { Alert, Linking } from 'react-native';
import { initStripe, initPaymentSheet, presentPaymentSheet } from '@stripe/stripe-react-native';
import api from './api';
import { currentLogin, ifStillOn } from './login';
import { showError } from '../utils/showError';

export interface PaymentsConfig {
  enabled: boolean;
  publishableKey: string | null;
  platformFeePercentage: number;
  minRewardUsd: number;
  maxRewardUsd?: number;
  minPayoutUsd?: number;
}

export interface PayoutStatus {
  connected: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  /** A practice account: no money moves */
  demo?: boolean;
}

let configPromise: Promise<PaymentsConfig> | null = null;
let stripeReadyFor: string | null = null;

/** Server-side payment settings (cached for the app session). */
export function getPaymentsConfig(): Promise<PaymentsConfig> {
  if (!configPromise) {
    configPromise = api
      .get('/payments/config', { forAnyone: true })
      .then((r) => r.data as PaymentsConfig)
      .catch((e) => {
        configPromise = null;
        throw e;
      });
  }
  return configPromise;
}

async function ensureStripe(publishableKey: string) {
  if (stripeReadyFor === publishableKey) return;
  await initStripe({ publishableKey, urlScheme: 'pingig' });
  stripeReadyFor = publishableKey;
}

export type PayResult = 'paid' | 'canceled' | 'failed';

/**
 * The server marks the order paid when Stripe's webhook arrives, usually within
 * a few seconds. Until then the app would still ask to pay, so give it a moment.
 */
async function waitUntilPaid(orderId: string) {
  const deadline = Date.now() + 5000;
  for (let left = 5000; left > 0; left = deadline - Date.now()) {
    const paid = await api
      .get(`/orders/${orderId}`, { timeout: left })
      .then(({ data }) => data.order.paymentStatus !== 'REQUIRES_PAYMENT')
      .catch(() => false);
    if (paid) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Show Stripe's PaymentSheet for an unpaid order. */
export async function payForOrder(orderId: string): Promise<PayResult> {
  const login = currentLogin();
  try {
    const { data } = await api.post(`/payments/orders/${orderId}/payment-sheet`);
    if (!data.publishableKey) throw new Error('Payments are not configured');
    await ensureStripe(data.publishableKey);

    const init = await initPaymentSheet({
      merchantDisplayName: 'PinGig',
      customerId: data.customerId,
      customerEphemeralKeySecret: data.customerEphemeralKeySecret,
      paymentIntentClientSecret: data.paymentIntentClientSecret,
      returnURL: 'pingig://stripe-redirect',
      allowsDelayedPaymentMethods: false,
    });
    await ifStillOn(login, undefined);
    if (init.error) throw new Error(init.error.message);

    const { error } = await presentPaymentSheet();
    if (!error) {
      await waitUntilPaid(orderId);
      return 'paid';
    }
    if (error.code === 'Canceled') return 'canceled';
    Alert.alert('Payment failed', error.message);
    return 'failed';
  } catch (e: any) {
    // Stripe's own words are meant for people, those of a failed request aren't
    showError('Payment failed', e, e.isAxiosError ? undefined : e.message);
    return 'failed';
  }
}

export async function getPayoutStatus(): Promise<PayoutStatus> {
  const { data } = await api.get('/payments/connect/status');
  return data;
}

/** The login that is opening it. */
let openingPayoutSetup: number | null = null;

/** Opens Stripe's hosted onboarding so a helper can receive payouts. */
export async function startPayoutOnboarding(): Promise<void> {
  if (openingPayoutSetup === currentLogin()) return;
  openingPayoutSetup = currentLogin();
  try {
    const { data } = await api.post('/payments/connect/onboard');
    await Linking.openURL(data.url);
  } catch (e: any) {
    showError('Could not open payout setup', e);
  } finally {
    openingPayoutSetup = null;
  }
}

/** Explains why an order can't be accepted yet and offers payout setup. */
export function promptPayoutSetup() {
  Alert.alert(
    'Set up payouts first',
    'PinGig pays helpers through Stripe. Add your bank details once and you can accept paid gigs.',
    [
      { text: 'Not now', style: 'cancel' },
      { text: 'Set up payouts', onPress: () => startPayoutOnboarding() },
    ],
  );
}
