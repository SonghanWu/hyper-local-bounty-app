import React from 'react';
import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import OrderDetailScreen from '../src/screens/OrderDetailScreen';
import api from '../src/services/api';
import { isConfirming, payForOrder, promptPayoutSetup } from '../src/services/payments';
import { formatTimestamp } from '../src/utils/dateFormatter';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@expo/vector-icons/Ionicons', () => () => null);
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('../src/services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn() },
}));
jest.mock('../src/services/payments', () => ({
  getPaymentsConfig: jest.fn().mockResolvedValue({ enabled: true, platformFeePercentage: 15 }),
  payForOrder: jest.fn(),
  isConfirming: jest.fn(() => false),
  promptPayoutSetup: jest.fn(),
}));
jest.mock('../src/services/websocket.service', () => ({
  __esModule: true,
  default: { on: jest.fn(), off: jest.fn() },
}));
jest.mock('../src/services/geofencing.service', () => ({
  __esModule: true,
  default: { startMonitoring: jest.fn(), stopMonitoring: jest.fn(), now: () => 0 },
}));

const mockApi = api as unknown as { get: jest.Mock; post: jest.Mock; put: jest.Mock };
const NOW = '2027-01-10T12:00:00Z';
const ORDER = {
  id: 'o1',
  title: 'Carry boxes',
  description: 'Two boxes',
  rewardAmount: '20.00',
  status: 'ACCEPTED',
  paymentStatus: 'PAID',
  latitude: '40.8',
  longitude: '-73.9',
  createdAt: NOW,
  requester: { id: 'ann', name: 'Ann' },
  helper: { id: 'ben', name: 'Ben' },
};
const OPEN = { status: 'PENDING', helper: undefined };
const ACTIONS = [
  'Pay $20.00 to publish',
  'Accept for $20',
  'Agree to cancel',
  'Decline',
  'Mark as done',
  'Report a problem',
  "Confirm it's done",
  'Cancel gig',
  'Edit gig',
  'Edit and reopen',
  /^Chat with/,
];

let alert: jest.SpyInstance;
const navigation: any = { navigate: jest.fn(), goBack: jest.fn(), isFocused: () => true };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

async function open(as: 'ann' | 'ben' | 'cat', changes: object = {}) {
  await AsyncStorage.setItem('user', JSON.stringify({ id: as }));
  mockApi.get.mockResolvedValue({ data: { success: true, order: { ...ORDER, ...changes } } });
  render(<OrderDetailScreen navigation={navigation} route={{ params: { orderId: 'o1' } } as any} />);
  await waitFor(() => screen.getByText('Carry boxes'));
  await act(async () => {});
}
const visibleActions = () => ACTIONS.filter((label) => screen.queryByText(label)).map(String);

/** Press a button of the last native alert, which the test renderer can't show. */
async function answerAlert(label: string) {
  const buttons = alert.mock.calls[alert.mock.calls.length - 1][2];
  await act(async () => buttons.find((b: any) => b.text === label).onPress());
}

it('says why a gig that PinGig took down is over', async () => {
  // Also when the two of them were in a dispute, which is not what ended it
  await open('ben', { status: 'CANCELLED', paymentStatus: 'REFUNDED', removedAt: NOW, cancelRequestedAt: NOW, cancelDeclinedAt: NOW });
  screen.getByText('Taken down by PinGig');
  screen.getByText(/breaks our rules, so it was cancelled and the reward refunded/);
  expect(screen.queryByText('The dispute is settled')).toBeNull();
});

it('says until when an open gig waits for a helper', async () => {
  const at = new Date(Date.now() + 86_400_000).toISOString();
  await open('ann', { ...OPEN, openUntil: at });
  expect(screen.getByText(`If nobody takes it by ${formatTimestamp(at)}, it is cancelled and you get a full refund.`)).toBeTruthy();
});

it('a gig whose 30 days are over is not promised to end in the past', async () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  await open('ann', { ...OPEN, openUntil: at });
  expect(screen.getByText(/^Nobody took it within 30 days/)).toBeTruthy();
  expect(screen.queryByText(/If nobody takes it by/)).toBeNull();
});

it('a cancelled gig says when that was', async () => {
  await open('ben', { status: 'CANCELLED', paymentStatus: 'REFUNDED', cancelledAt: '2027-01-11T12:00:00Z' });
  expect(screen.getByText(formatTimestamp('2027-01-11T12:00:00Z'))).toBeTruthy();
  // The badge on top, and the last line of what happened
  expect(screen.getAllByText('Cancelled')).toHaveLength(2);
});

it("doesn't call a gig refunded when the bank returned only a part", async () => {
  await open('ann', { status: 'CANCELLED', paymentStatus: 'REFUNDED', disputedAt: NOW, bankReturnedCents: 999 });
  expect(screen.getByText(/^Your bank returned \$9\.99 to you\./)).toBeTruthy();
  expect(screen.queryByText(/were refunded|was refunded/)).toBeNull();
});

it.each<['ann' | 'ben', object, RegExp]>([
  ['ann', { status: 'CANCELLED', paymentStatus: 'REFUNDED' }, /^You were refunded\. If PinGig/],
  ['ben', { status: 'CANCELLED', paymentStatus: 'REFUNDED' }, /^The requester was refunded\. If PinGig/],
  ['ann', { status: 'CANCELLED', paymentStatus: 'REFUNDED', refundFailedAt: NOW }, /^You are owed a refund\. If PinGig/],
  ['ben', { status: 'CANCELLED', paymentStatus: 'REFUNDED', refundFailedAt: NOW }, /^The requester is owed a refund\. If PinGig/],
  ['ben', { status: 'CANCELLED', paymentStatus: 'REFUNDED', bankReturnedCents: 999 }, /^The requester's bank returned \$9\.99 to them\./],
  ['ann', { status: 'COMPLETED', paymentStatus: 'PAID_OUT', completedAt: NOW }, /^Your helper was paid\. If PinGig/],
  ['ben', { status: 'COMPLETED', paymentStatus: 'PAID_OUT', completedAt: NOW }, /^You were paid\. If PinGig/],
])('a settled dispute is told to %s as theirs: %o', async (who, changes, words) => {
  await open(who, { disputedAt: NOW, ...changes });
  expect(screen.getByText('The dispute is settled')).toBeTruthy();
  expect(screen.getByText(words)).toBeTruthy();
});

it('says what happens to the money when cancelled while the payment is confirming', async () => {
  (isConfirming as jest.Mock).mockReturnValueOnce(true).mockReturnValue(true);
  await open('ann', { ...OPEN, paymentStatus: 'REQUIRES_PAYMENT' });
  fireEvent.press(screen.getByText('Cancel gig'));
  expect(alert.mock.calls[0][1]).toMatch(/If your card is charged, you are refunded/);
  (isConfirming as jest.Mock).mockReturnValue(false);
});

it.each(['ann', 'ben'] as const)('past the 72 hours %s is not given a deadline that is over', async (who) => {
  await open(who, { doneAt: new Date(Date.now() - 73 * 3600 * 1000).toISOString() });
  expect(screen.getByText(/paid automatically/)).toBeTruthy();
  expect(screen.queryByText(/ by .+ or the helper|respond by/)).toBeNull();
});

it.each(['ann', 'ben'] as const)('past the 48 hours %s reads that it is cancelled, not that there is time to answer', async (who) => {
  await open(who, { cancelRequestedAt: new Date(Date.now() - 49 * 3600 * 1000).toISOString() });
  expect(screen.getByText(/didn't respond within 48 hours, so the gig is cancelled/)).toBeTruthy();
  expect(screen.queryByText(/respond by/)).toBeNull();
  // The server takes an approval, but no refusal any more
  expect(visibleActions()).not.toContain('Decline');
  if (who === 'ben') expect(visibleActions()).toContain('Agree to cancel');
});

describe('Buttons shown', () => {
  const REQUEST = { cancelRequestedAt: NOW };
  const DECLINED = { cancelRequestedAt: NOW, cancelDeclinedAt: NOW };
  const DONE = { doneAt: NOW };
  const DISPUTED = { doneAt: NOW, disputedAt: NOW };

  it.each<[string, 'ann' | 'ben' | 'cat', object, Array<string | RegExp>]>([
    ['requester, unpaid', 'ann', { ...OPEN, paymentStatus: 'REQUIRES_PAYMENT' }, ['Pay $20.00 to publish', 'Cancel gig', 'Edit gig']],
    ['requester, paid and waiting', 'ann', OPEN, ['Cancel gig', 'Edit gig']],
    ['stranger, open task', 'cat', OPEN, ['Accept for $20']],
    ['requester, accepted', 'ann', {}, ["Confirm it's done", 'Cancel gig', /^Chat with/]],
    ['helper, accepted', 'ben', {}, ['Mark as done', 'Cancel gig', /^Chat with/]],
    ['requester, asked to cancel', 'ann', REQUEST, ["Confirm it's done", /^Chat with/]],
    ['helper, asked to cancel', 'ben', REQUEST, ['Agree to cancel', 'Decline', /^Chat with/]],
    ['requester, cancellation declined', 'ann', DECLINED, ["Confirm it's done", /^Chat with/]],
    ['helper, cancellation declined', 'ben', DECLINED, ['Cancel gig', /^Chat with/]],
    ['requester, work done', 'ann', DONE, ['Report a problem', "Confirm it's done", /^Chat with/]],
    ['helper, work done', 'ben', DONE, ['Cancel gig', /^Chat with/]],
    ['requester, problem reported', 'ann', DISPUTED, ["Confirm it's done", /^Chat with/]],
    ['requester, completed', 'ann', { status: 'COMPLETED', paymentStatus: 'PAID_OUT' }, [/^Chat with/]],
    ['requester, practice gig, cancelled', 'ann', { status: 'CANCELLED', paymentStatus: 'NOT_REQUIRED', isDemo: true }, ['Edit and reopen']],
    ['requester, from before card payments, cancelled', 'ann', { status: 'CANCELLED', paymentStatus: 'NOT_REQUIRED' }, []],
    ['requester, unpaid kind, taken down', 'ann', { status: 'CANCELLED', paymentStatus: 'NOT_REQUIRED', removedAt: NOW }, []],
    ['requester, cancelled and refunded', 'ann', { status: 'CANCELLED', paymentStatus: 'REFUNDED' }, []],
  ])('%s', async (_, as, changes, expected) => {
    await open(as, changes);
    expect(visibleActions()).toEqual(expected.map(String));
  });
});

describe('Actions', () => {
  it('tells the helper what they earn after the 15% fee', async () => {
    await open('cat', OPEN);
    expect(screen.getByText(/You get \$17\.00/)).toBeTruthy();
  });

  it('pays for this order', async () => {
    (payForOrder as jest.Mock).mockResolvedValue('canceled');
    await open('ann', { ...OPEN, paymentStatus: 'REQUIRES_PAYMENT' });
    await act(async () => fireEvent.press(screen.getByText('Pay $20.00 to publish')));
    expect(payForOrder).toHaveBeenCalledWith('o1', expect.any(Function), 'Carry boxes');
    expect(alert).not.toHaveBeenCalled();
  });

  it('releases the money only after a confirmation', async () => {
    mockApi.post.mockResolvedValue({ data: { success: true } });
    await open('ann');
    fireEvent.press(screen.getByText("Confirm it's done"));
    expect(mockApi.post).not.toHaveBeenCalled();
    await answerAlert('Complete');
    expect(mockApi.post).toHaveBeenCalledWith('/orders/o1/complete', { helperId: 'ben' });
  });

  it('offers payout setup when a helper has none', async () => {
    mockApi.post.mockRejectedValue({ response: { data: { error: 'PAYOUTS_NOT_SET_UP' } } });
    await open('cat', OPEN);
    fireEvent.press(screen.getByText('Accept for $20'));
    await answerAlert('Accept');
    expect(promptPayoutSetup).toHaveBeenCalled();
  });

  it('declining a cancellation sends "decline"', async () => {
    mockApi.post.mockResolvedValue({ data: { success: true } });
    await open('ben', { cancelRequestedAt: NOW });
    fireEvent.press(screen.getByText('Decline'));
    await answerAlert('Decline');
    expect(mockApi.post).toHaveBeenCalledWith('/orders/o1/cancel-request/decline');
  });

  it('can edit a task that was posted without a description', async () => {
    mockApi.put.mockResolvedValue({ data: { success: true } });
    await open('ann', { ...OPEN, description: null });
    fireEvent.press(screen.getByText('Edit gig'));
    fireEvent.changeText(screen.getByLabelText('What do you need done?'), 'Carry crates');
    await act(async () => fireEvent.press(screen.getByText('Save changes')));
    // Only what changed: the rest may be newer on another phone
    expect(mockApi.put).toHaveBeenCalledWith('/orders/o1', { title: 'Carry crates', reopens: false });
  });
});
