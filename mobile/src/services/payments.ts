import { Alert, AppState, Linking } from 'react-native';
import {
  handleURLCallback,
  initPaymentSheet,
  initStripe,
  presentPaymentSheet,
  resetPaymentSheetCustomer,
} from '@stripe/stripe-react-native';
import api from './api';
import { newGigWords } from './interrupted-edits';
import { currentLogin, ifStillOn } from './login';
import { startedPayment } from './started-payment';
import { Elsewhere, leadBack } from '../utils/elsewhere';
import { formSheet } from '../utils/formSheet';
import { inWords, isLoginExpired, showError } from '../utils/showError';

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
  /** Stripe looks at what they filled in, or has said no for good. Not sent by older servers */
  review?: 'checking' | 'refused';
  /** Stripe no longer has the account they had */
  gone?: boolean;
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

/** On an iPhone, a bank's page that opened for the payment only closes once Stripe gets the link that ends it. */
let returnLinks: { remove: () => void } | null = null;
function passOnReturnLinks() {
  returnLinks ??= Linking.addEventListener('url', ({ url }) => {
    handleURLCallback(url).catch(() => undefined);
  });
}

async function ensureStripe(publishableKey: string) {
  if (stripeReadyFor === publishableKey) return;
  await initStripe({ publishableKey, urlScheme: 'pingig' });
  stripeReadyFor = publishableKey;
}

/** Stripe's sheet remembers who signed in to it, in cookies of its own. The next person must not find them there. */
export async function forgetPayer(): Promise<void> {
  await resetPaymentSheetCustomer();
}

/** Android can't put up the sheet while another app is in front: it fails with words meant for developers. */
function inFront(): Promise<void> {
  if (AppState.currentState !== 'background') return Promise.resolve();
  return new Promise((resolve) => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      listener.remove();
      resolve();
    });
  });
}

/** An iPhone keeps the words for people apart from those for developers. */
const wordsOf = (error: { message: string; localizedMessage?: string }) => forPeople(error.localizedMessage || error.message);

/** Android's library also passes on what was written for developers, with addresses and names of classes. */
function forPeople(words?: string): string | undefined {
  if (!words) return undefined;
  if (/^IOException|unable to resolve host|check your internet connection/i.test(words)) {
    return "Can't reach Stripe, which takes the payment. Check your connection and try again.";
  }
  return /https?:|Exception|PaymentIntent|PaymentSheet|function/.test(words) ? undefined : words;
}

/**
 * 'confirming': the card was charged, but the server hasn't heard so yet.
 * 'paid meanwhile': another try paid it while this one was still waiting.
 */
export type PayResult = 'paid' | 'confirming' | 'canceled' | 'failed' | 'gig cancelled' | 'paid meanwhile';

/** Gigs paid on this phone, so a slower try for the same one has nothing left to say. */
const paidHere = new Set<string>();
const havePaid = (orderId: string) => {
  paidHere.add(orderId);
  void newGigWords.paid(orderId);
};

/** Gigs paid on this phone that the server still shows as unpaid. */
export const confirming = new Map<string, number>();
/** By then paying again is safe: the server asks Stripe first. */
const CONFIRMING_MS = 10 * 60 * 1000;
export const isConfirming = (orderId: string) => Math.abs(Date.now() - (confirming.get(orderId) ?? 0)) < CONFIRMING_MS;

/**
 * The server marks the order paid when Stripe's webhook arrives, usually within
 * a few seconds. Until then the app would still ask to pay, so give it a moment.
 */
async function waitUntilPaid(orderId: string): Promise<PayResult | null> {
  const isPaid = (timeout: number) =>
    api
      .get(`/orders/${orderId}`, { timeout })
      .then(({ data: { order } }): PayResult | null =>
        order.status === 'CANCELLED' ? 'gig cancelled' : order.paymentStatus !== 'REQUIRES_PAYMENT' ? 'paid' : null,
      )
      .catch(() => null);
  const deadline = Date.now() + 5000;
  for (let left = 5000; left > 0; left = deadline - Date.now()) {
    const result = await isPaid(left);
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  // Asked for the sheet again, the server looks the payment up at Stripe
  await api.post(`/payments/orders/${orderId}/payment-sheet`, undefined, { timeout: 3000 }).catch(() => {});
  return isPaid(3000);
}

/**
 * Android takes the sheet down when they come back from their bank by PinGig's
 * icon or a notification, and Stripe's library then says only this, in words
 * for developers (PaymentSheetContract.kt). Their bank may have approved. It
 * doesn't open either for what another phone has just paid.
 */
const isLostSheet = (error: { message?: string }) => /PaymentSheetResult|PaymentIntent in status/.test(error.message ?? '');

/** Show Stripe's PaymentSheet for an unpaid order. */
export async function payForOrder(...order: Parameters<typeof pay>): Promise<PayResult> {
  const login = currentLogin();
  return ifStillOn(login, await pay(...order));
}

async function pay(orderId: string, isStillThere: () => boolean, title: string): Promise<PayResult> {
  const login = currentLogin();
  let sheetUp = false;
  triedAgain.add(orderId);
  try {
    const { data } = await api.post(`/payments/orders/${orderId}/payment-sheet`);
    if (!data.publishableKey) throw new Error('Payments are not configured');
    await ensureStripe(data.publishableKey);
    passOnReturnLinks();

    await inFront();
    await ifStillOn(login, undefined);
    if (paidHere.has(orderId)) return 'paid meanwhile';
    // Not even prepared then: Stripe has one sheet, and the next gig's may be up
    if ((await formSheet.isInTheWay()) || !isStillThere()) return 'canceled';
    const init = await initPaymentSheet({
      merchantDisplayName: 'PinGig',
      customerId: data.customerId,
      customerEphemeralKeySecret: data.customerEphemeralKeySecret,
      paymentIntentClientSecret: data.paymentIntentClientSecret,
      returnURL: 'pingig://stripe-redirect',
      allowsDelayedPaymentMethods: false,
    });
    await ifStillOn(login, undefined);
    if (paidHere.has(orderId)) return 'paid meanwhile';
    if (init.error) throw init.error;

    await inFront();
    // They have gone on to something else: the gig keeps its Pay button
    if ((await formSheet.isInTheWay()) || !isStillThere()) return 'canceled';
    await startedPayment.keep(orderId, title);
    await ifStillOn(login, undefined);
    sheetUp = true;
    const { error } = await presentPaymentSheet();
    if (!error) {
      havePaid(orderId);
      const result = await waitUntilPaid(orderId);
      if (!result) confirming.set(orderId, Date.now());
      // The wait takes seconds: nothing about it for whoever is here after a log out
      return ifStillOn(login, result ?? 'confirming');
    }
    if (error.code === 'Canceled') return 'canceled';
    if (isLostSheet(error)) {
      const result = await waitUntilPaid(orderId);
      if (result === 'paid') havePaid(orderId);
      return ifStillOn(login, result ?? 'canceled');
    }
    await ifStillOn(login, undefined);
    Alert.alert('Payment failed', wordsOf(error) ?? 'Please try again.');
    return 'failed';
  } catch (e: any) {
    if (paidHere.has(orderId)) return 'paid meanwhile';
    // Stripe's own words are meant for people, those of a failed request aren't
    // Nothing went wrong with their card if there was nothing left to pay
    const isPaidAlready = e.response?.data?.message?.startsWith?.('This gig is already paid');
    if (!isLoginExpired(e)) {
      const words = inWords(e, e.isAxiosError ? undefined : wordsOf(e));
      // By now they may be looking at something else
      Alert.alert(isPaidAlready ? 'Nothing to pay' : 'Payment failed', isStillThere() ? words : `About "${title}": ${words}`);
    }
    return 'failed';
  } finally {
    if (sheetUp && login === currentLogin()) await startedPayment.forget();
  }
}

/** Gigs they went on to pay since this start, so there is nothing left to say about the time before. */
const triedAgain = new Set<string>();

/**
 * A phone short of memory can close the app while they are over at their bank. The
 * sheet is gone then, and so is whoever waited for it: tell them how it ended.
 */
export async function tellAboutStartedPayment(): Promise<void> {
  const started = await startedPayment.read();
  if (!started) return;
  const login = currentLogin();
  triedAgain.delete(started.id);
  await waitUntilPaid(started.id);
  const look = () =>
    api
      .get(`/orders/${started.id}`)
      .then(({ data }) => data.order)
      .catch(() => null);
  let order = await look();
  // Offline, so the next start asks again; or they logged out, or went on to pay it meanwhile
  if (!order || login !== currentLogin() || triedAgain.has(started.id)) return;
  if (order.status === 'PENDING' && order.paymentStatus === 'REQUIRES_PAYMENT') {
    // Nobody is told to pay before the server has asked Stripe: this does, and is refused if it is paid
    const answer = await api
      .post(`/payments/orders/${started.id}/payment-sheet`)
      .then(() => 'unpaid')
      .catch((error) => (error.response?.status === 400 ? 'paid or cancelled' : null));
    if (answer === 'paid or cancelled') order = await look();
    const isKnown = answer === 'unpaid' || (order && order.paymentStatus !== 'REQUIRES_PAYMENT');
    if (!isKnown || login !== currentLogin() || triedAgain.has(started.id)) return;
  }
  // Another one may have been started while this one was looked up
  if ((await startedPayment.read())?.id === started.id) await startedPayment.forget();
  if (order.status !== 'PENDING') return;
  if (order.paymentStatus !== 'REQUIRES_PAYMENT') {
    Alert.alert('Gig posted', `Payment received for "${started.title}". Helpers nearby can see it now.`);
  } else {
    Alert.alert(
      'Payment needed',
      `"${started.title}" is saved but hidden until you pay. Open it from My gigs to finish paying.`,
    );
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
  const login = (openingPayoutSetup = currentLogin());
  try {
    const { data } = await api.post('/payments/connect/onboard');
    // Not over something they have started to write meanwhile
    if (!(await formSheet.isInTheWay()) && login === currentLogin()) await Linking.openURL(data.url);
  } catch (e: any) {
    showError('Could not open payout setup', e);
  } finally {
    openingPayoutSetup = null;
  }
}

/** Details are in, yet Stripe doesn't pay out: it is checking them, or has stopped. It can refuse someone before they have finished, too. */
export const isOnHold = (s: PayoutStatus) =>
  s.connected && !s.payoutsEnabled && (s.detailsSubmitted || s.review === 'refused');

/** What that means for them. */
export const holdWords = (s: PayoutStatus): [title: string, body: string] =>
  s.review === 'checking'
    ? ['Stripe is checking your details', 'This can take a few minutes, or a few days. You can accept paid gigs once it is done.']
    : s.review === 'refused'
      ? ["Stripe can't pay out to you", 'Stripe has closed payouts for your account, so you can\'t accept paid gigs. Questions: team@pin-gig.com.']
      : [
          'Payouts on hold at Stripe',
          'You can accept paid gigs once Stripe turns your payouts on. Open Stripe to see what it needs from you.',
        ];

/** Explains why an order can't be accepted yet and offers the way to Stripe. */
export async function promptPayoutSetup(whereabouts: () => Elsewhere | undefined = () => undefined) {
  const login = currentLogin();
  // Not knowing, the words for a first setup still lead to the right page
  const status = await getPayoutStatus().catch(() => null);
  if (login !== currentLogin()) return;
  const [title, body, action] =
    status && isOnHold(status)
      ? [...holdWords(status), 'Open Stripe']
      : status?.gone
        ? [
            'Set up payouts again',
            'Your payout account at Stripe can no longer be used. Set up a new one and you can accept paid gigs.',
            'Set up payouts',
          ]
        : [
            'Set up payouts first',
            'PinGig pays helpers through Stripe. Add your bank details once and you can accept paid gigs.',
            'Set up payouts',
          ];
  // Asked only now: they may have gone on meanwhile
  const elsewhere = whereabouts();
  if (elsewhere) {
    const { message, buttons } = leadBack(elsewhere, body);
    return Alert.alert(title, message, buttons);
  }
  // Nothing for them to do there
  if (status?.review && isOnHold(status)) return Alert.alert(title, body);
  Alert.alert(title, body, [
    { text: 'Not now', style: 'cancel' },
    { text: action, onPress: () => startPayoutOnboarding() },
  ]);
}
