import { Alert, AppState, Linking } from 'react-native';

jest.mock('../src/services/api', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@stripe/stripe-react-native', () => ({
  initStripe: jest.fn(),
  initPaymentSheet: jest.fn(),
  presentPaymentSheet: jest.fn(),
}));

const SHEET = {
  publishableKey: 'pk_1',
  customerId: 'cus_1',
  customerEphemeralKeySecret: 'ek_1',
  paymentIntentClientSecret: 'pi_1_secret',
};

let api: { get: jest.Mock; post: jest.Mock };
let stripe: { initStripe: jest.Mock; initPaymentSheet: jest.Mock; presentPaymentSheet: jest.Mock };
let payments: typeof import('../src/services/payments');
let alert: jest.SpyInstance;

beforeEach(() => {
  // payments.ts remembers the config and the Stripe key, so load it fresh.
  jest.resetModules();
  api = require('../src/services/api').default;
  stripe = require('@stripe/stripe-react-native');
  payments = require('../src/services/payments');
  alert = jest.spyOn(require('react-native').Alert as typeof Alert, 'alert').mockImplementation(() => {});
  api.post.mockResolvedValue({ data: SHEET });
  api.get.mockResolvedValue({ data: { order: { paymentStatus: 'PAID' } } });
  stripe.initPaymentSheet.mockResolvedValue({});
  stripe.presentPaymentSheet.mockResolvedValue({});
});

describe('payForOrder', () => {
  it('waits with the sheet until the app is in front again', async () => {
    const { AppState: state } = require('react-native') as { AppState: typeof AppState };
    let hear!: (next: 'inactive' | 'active') => void;
    const remove = jest.fn();
    jest.spyOn(state, 'addEventListener').mockImplementation((_, listener) => {
      hear = listener as typeof hear;
      return { remove } as any;
    });
    const before = state.currentState;
    state.currentState = 'background';
    try {
      const paying = payments.payForOrder('o1', () => true, 'Gig');
      await new Promise((r) => setTimeout(r, 20));
      expect(stripe.initPaymentSheet).not.toHaveBeenCalled();
      hear('inactive');
      await new Promise((r) => setTimeout(r, 20));
      expect(stripe.initPaymentSheet).not.toHaveBeenCalled();
      state.currentState = 'active';
      hear('active');
      expect(await paying).toBe('paid');
      expect(remove).toHaveBeenCalledTimes(1);
      expect(alert).not.toHaveBeenCalled();
    } finally {
      state.currentState = before;
    }
  });

  it.each(['initPaymentSheet', 'presentPaymentSheet'] as const)('shows the words for people when %s fails', async (step) => {
    stripe[step].mockResolvedValue({
      error: { code: 'Failed', message: 'No such payment_intent: pi_1', localizedMessage: 'There was an unexpected error.' },
    });
    expect(await payments.payForOrder('o1', () => true, 'Gig')).toBe('failed');
    expect(alert).toHaveBeenCalledWith('Payment failed', 'There was an unexpected error.');
  });

  it('opens the sheet for this order and reports success', async () => {
    expect(await payments.payForOrder('o1', () => true, 'Gig')).toBe('paid');
    expect(api.post).toHaveBeenCalledWith('/payments/orders/o1/payment-sheet');
    expect(stripe.initStripe).toHaveBeenCalledWith(expect.objectContaining({ publishableKey: 'pk_1' }));
    expect(stripe.initPaymentSheet).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: 'cus_1',
        paymentIntentClientSecret: 'pi_1_secret',
        allowsDelayedPaymentMethods: false,
      }),
    );
    expect(alert).not.toHaveBeenCalled();
  });

  it('waits for the webhook, so the app does not ask to pay again', async () => {
    api.get
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ data: { order: { paymentStatus: 'REQUIRES_PAYMENT' } } });
    expect(await payments.payForOrder('o1', () => true, 'Gig')).toBe('paid');
    expect(api.get).toHaveBeenCalledTimes(3);
    expect(api.get).toHaveBeenCalledWith('/orders/o1', expect.anything());
  });

  it('stops waiting after a while when the network hangs, and does not say the server knows', async () => {
    api.get.mockImplementation(
      (_url: string, { timeout }: { timeout: number }) =>
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timeout')), timeout)),
    );
    const start = Date.now();
    expect(await payments.payForOrder('o1', () => true, 'Gig')).toBe('confirming');
    expect(Date.now() - start).toBeLessThan(10000);
    expect(payments.isConfirming('o1')).toBe(true);
    expect(payments.isConfirming('o2')).toBe(false);
  }, 15000);

  it('stays quiet when the user closes the sheet', async () => {
    stripe.presentPaymentSheet.mockResolvedValue({ error: { code: 'Canceled', message: 'x' } });
    expect(await payments.payForOrder('o1', () => true, 'Gig')).toBe('canceled');
    expect(alert).not.toHaveBeenCalled();
  });

  it('shows why a card was declined', async () => {
    stripe.presentPaymentSheet.mockResolvedValue({ error: { code: 'Failed', message: 'Card declined' } });
    expect(await payments.payForOrder('o1', () => true, 'Gig')).toBe('failed');
    expect(alert).toHaveBeenCalledWith('Payment failed', 'Card declined');
  });

  it("shows the server's message and never opens the sheet when the server refuses", async () => {
    api.post.mockRejectedValue({ response: { data: { message: 'This order is already paid.' } } });
    expect(await payments.payForOrder('o1', () => true, 'Gig')).toBe('failed');
    expect(alert).toHaveBeenCalledWith('Payment failed', 'This order is already paid.');
    expect(stripe.presentPaymentSheet).not.toHaveBeenCalled();
  });

  it('never opens the sheet when it could not be set up', async () => {
    stripe.initPaymentSheet.mockResolvedValue({ error: { message: 'Bad key' } });
    expect(await payments.payForOrder('o1', () => true, 'Gig')).toBe('failed');
    expect(stripe.presentPaymentSheet).not.toHaveBeenCalled();
  });
});

describe('getPaymentsConfig', () => {
  it('asks the server once, but again after a failure', async () => {
    api.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ data: { enabled: true } });
    await expect(payments.getPaymentsConfig()).rejects.toThrow('offline');
    await payments.getPaymentsConfig();
    await payments.getPaymentsConfig();
    expect(api.get).toHaveBeenCalledTimes(2);
  });
});

describe('startPayoutOnboarding', () => {
  it("opens Stripe's page", async () => {
    const open = jest
      .spyOn(require('react-native').Linking as typeof Linking, 'openURL')
      .mockResolvedValue(true);
    api.post.mockResolvedValue({ data: { url: 'https://connect.stripe.com/x' } });
    await payments.startPayoutOnboarding();
    expect(open).toHaveBeenCalledWith('https://connect.stripe.com/x');
  });
});

describe('a payment the phone cut off', () => {
  const unpaid = { data: { order: { status: 'PENDING', paymentStatus: 'REQUIRES_PAYMENT' } } };
  const paid = { data: { order: { status: 'PENDING', paymentStatus: 'PAID' } } };
  let kept: () => Promise<unknown>;

  beforeEach(async () => {
    const { startedPayment } = require('../src/services/started-payment');
    kept = startedPayment.read;
    await startedPayment.keep('o1', 'Gig');
    // The wait for Stripe's news takes 5 s
    jest.spyOn(Date, 'now').mockImplementation((() => { let at = 1e12; return () => (at += 3000); })());
    api.get.mockResolvedValue(unpaid);
  });
  afterEach(() => jest.restoreAllMocks());

  it('is called unpaid only once the server has asked Stripe', async () => {
    await payments.tellAboutStartedPayment();
    expect(alert.mock.calls.map(([title]) => title)).toEqual(['Payment needed']);
    expect(await kept()).toBeNull();
  });

  it('is asked about again at the next start when the server could not say', async () => {
    api.post.mockRejectedValue(new Error('timeout of 3000ms exceeded'));
    await payments.tellAboutStartedPayment();
    expect(alert).not.toHaveBeenCalled();
    expect(await kept()).toEqual({ id: 'o1', title: 'Gig' });
  });

  it('is called paid when only asking Stripe showed it', async () => {
    api.post.mockRejectedValueOnce(new Error('timeout')).mockImplementationOnce(async () => {
      api.get.mockResolvedValue(paid);
      throw { response: { status: 400 } };
    });
    await payments.tellAboutStartedPayment();
    expect(alert.mock.calls.map(([title]) => title)).toEqual(['Gig posted']);
  });
});
