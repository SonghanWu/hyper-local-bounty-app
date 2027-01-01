import React from 'react';
import { Alert, StyleSheet } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';

import api from '../src/services/api';
import ChatScreen from '../src/screens/ChatScreen';
import ForgotPasswordScreen from '../src/screens/ForgotPasswordScreen';
import HomeScreen from '../src/screens/HomeScreen';
import LoginScreen from '../src/screens/LoginScreen';
import MapScreen from '../src/screens/MapScreen';
import MyOrdersScreen from '../src/screens/MyOrdersScreen';
import OrderDetailScreen from '../src/screens/OrderDetailScreen';
import ProfileScreen from '../src/screens/ProfileScreen';
import RegisterScreen from '../src/screens/RegisterScreen';
import VerifyEmailScreen from '../src/screens/VerifyEmailScreen';
import WalletScreen from '../src/screens/WalletScreen';

/**
 * Every screen with every way a request can go wrong: it must not crash, must
 * say what happened in words a person understands, and must work again after.
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@expo/vector-icons/Ionicons', () => () => null);
jest.mock('react-native-reanimated', () => require('react-native-reanimated/mock'));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => 'token'),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));
jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) };
});
jest.mock('@react-navigation/elements', () => ({ useHeaderHeight: () => 0 }));
jest.mock('@react-navigation/native', () => ({
  useIsFocused: () => true,
  useFocusEffect: (effect: () => void) => require('react').useEffect(effect, [effect]),
}));
jest.mock('react-native-gifted-chat', () => ({ GiftedChat: () => null, Bubble: () => null, Send: () => null }));
jest.mock('socket.io-client', () => ({
  io: () => ({
    on: jest.fn(),
    emit: jest.fn(),
    disconnect: jest.fn(),
    connected: true,
    io: { reconnectionDelayMax: jest.fn() },
  }),
}));
jest.mock('react-native-maps', () => {
  const { View } = require('react-native');
  return { __esModule: true, default: View, Marker: View, PROVIDER_GOOGLE: 'google' };
});
jest.mock('@stripe/stripe-react-native', () => ({}));
jest.mock('../src/services/notification.service', () => ({
  __esModule: true,
  default: { registerForPushNotifications: jest.fn(async () => null), isRefused: jest.fn(async () => false),
    clearShownAbout: jest.fn(async () => undefined),
    addNotificationReceivedListener: () => ({ remove: jest.fn() }) },
}));
jest.mock('../src/services/geofencing.service', () => ({
  __esModule: true,
  default: { initialize: jest.fn(async () => true), startMonitoring: jest.fn(), getMonitoredOrders: () => [], now: () => 0,
    stopMonitoring: jest.fn() },
}));
jest.mock('../src/services/location.service', () => ({
  isFromNow: () => true,
  turnOnLocation: () => "Turn on your phone's location.",
  __esModule: true,
  default: {
    requestPermissions: jest.fn(async () => true),
    getLatest: () => null,
    follow: async () => () => undefined,
    locate: jest.fn(async (onLocation) => {
      const location = { latitude: 40.8, longitude: -73.9, accuracy: 5, timestamp: 0 };
      onLocation(location);
      return location;
    }),
    isAllowed: async () => true,
    isSwitchedOnHere: async () => true,
    isSwitchedOff: async () => false,
    reportOnce: jest.fn(),
    reportLatest: jest.fn(),
    forgetPosition: jest.fn(),
    stopTracking: jest.fn(),
  },
}));
jest.mock('../src/services/websocket.service', () => ({
  __esModule: true,
  default: { connect: jest.fn(async () => true), disconnect: jest.fn(), on: jest.fn(), off: jest.fn(), updateLocation: jest.fn(), bringAlong: () => () => {} },
  startAgain: jest.fn(),
}));

type Answer = (config: InternalAxiosRequestConfig) => Promise<any>;
const answer = (status: number, data: unknown): Answer => async (config) => {
  const response = { status, data, config, statusText: '', headers: {} };
  if (status < 400) return response;
  throw new AxiosError(`Request failed with status code ${status}`, 'ERR', config, {}, response as any);
};
const broken = (message: string, code: string): Answer => async (config) => {
  throw new AxiosError(message, code, config, {});
};
const FAILURES: Array<[string, Answer]> = [
  ['no connection', broken('Network Error', 'ERR_NETWORK')],
  ['a timeout', broken('timeout of 15000ms exceeded', 'ECONNABORTED')],
  ['too many requests (429)', answer(429, { statusCode: 429, message: 'Too many attempts. Try again in 15 minutes.' })],
  ['a server error (500)', answer(500, { statusCode: 500, message: 'Internal server error' })],
  ['the load balancer without a server (502)', answer(502, '<html><h1>502 Bad Gateway</h1></html>')],
  ['the login page of a hotel Wi-Fi', answer(200, '<html>Welcome! Please accept our terms.</html>')],
];

const USER = { id: 'ann', name: 'Ann', email: 'ann@test.com', notificationRadius: 2000 };
const ORDER = {
  id: 'o1', title: 'Carry boxes', description: '', rewardAmount: '20.00', status: 'ACCEPTED', paymentStatus: 'PAID',
  latitude: '40.8', longitude: '-73.9', distance: 10, createdAt: '2026-12-01T12:00:00Z', requesterId: 'ann', helperId: 'ben',
  requester: { id: 'ann', name: 'Ann' }, helper: { id: 'ben', name: 'Ben' },
};
const OK: Record<string, unknown> = {
  '/users/me': { success: true, user: USER },
  '/orders/my-orders': { success: true, orders: [ORDER] },
  '/orders/nearby': { success: true, orders: [ORDER] },
  '/orders/o1': { success: true, order: ORDER },
  '/chat/o1/messages': { success: true, messages: [] },
  '/wallet/balance': { success: true, balance: 0 },
  '/wallet/transactions?limit=50': { success: true, transactions: [] },
  '/payments/config': { enabled: true, publishableKey: 'pk', platformFeePercentage: 15, minRewardUsd: 10 },
  '/payments/connect/status': { success: true, connected: true, payoutsEnabled: true },
};
const works: Answer = (config) => answer(200, OK[config.url!])(config);

const navigation: any = { navigate: jest.fn(), goBack: jest.fn(), isFocused: () => true, reset: jest.fn(), setOptions: jest.fn() };
let alert: jest.SpyInstance;
beforeEach(async () => {
  jest.clearAllMocks();
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  await AsyncStorage.setItem('user', JSON.stringify(USER));
});

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 30)));

/** Everything the person can read, dialogs included. */
function readable() {
  const words: string[] = alert.mock.calls.flatMap(([title, message]) => [title, message ?? '']);
  const walk = (node: any) => {
    if (typeof node === 'string') words.push(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node && StyleSheet.flatten(node.props?.style)?.display !== 'none') walk(node.children);
  };
  walk(screen.toJSON());
  return words.join(' ');
}
function expectPlainWords(text: string) {
  expect(text).not.toMatch(/undefined|\bnull\b|NaN|\[object|<html|status code|axios|timeout of|Network Error|TypeError/i);
}

/** The connection is only to blame when PinGig did not answer. */
function expectRightBlame(text: string, failure: string) {
  if (/\d{3}\)/.test(failure)) expect(text).not.toMatch(/connection|Can't reach/i);
  else expect(text).toMatch(/connection/i);
  if (/429/.test(failure)) expect(text).toContain('Try again in 15 minutes');
}

const LOADING: Array<[string, () => React.ReactElement, says: RegExp, worksAgain: RegExp]> = [
  ['Nearby', () => <HomeScreen navigation={navigation} />, /Couldn't load gigs/, /Carry boxes/],
  ['Map', () => <MapScreen navigation={navigation} />, /Can't load gigs, trying again/, /1 gig within 2 km/],
  ['My gigs', () => <MyOrdersScreen navigation={navigation} />, /Couldn't load your gigs/, /Carry boxes/],
  ['Wallet', () => <WalletScreen navigation={navigation} />, /Couldn't load your wallet/, /Paid: Carry boxes/],
  ['Profile', () => <ProfileScreen navigation={navigation} />, /Couldn't load your profile/, /Log out/],
  ['A gig', () => <OrderDetailScreen navigation={navigation} route={{ params: { orderId: 'o1' } } as any} />, /Couldn't load this gig/, /Carry boxes/],
  ['Chat', () => <ChatScreen navigation={navigation} route={{ params: { orderId: 'o1', orderTitle: 'Carry boxes' } }} />, /Couldn't open this chat/, /^$/],
];

describe.each(LOADING)('%s', (page, element, says, worksAgain) => {
  it.each(FAILURES)('says so on %s, and loads afterwards', async (name, failure) => {
    api.defaults.adapter = failure;
    render(element());
    await waitFor(() => expect(readable()).toMatch(says));
    await settle();
    expectPlainWords(readable());
    if (page !== 'Map') expectRightBlame(readable(), name); // It only says that it tries again
    // Nothing that sounds like a fact
    expect(readable()).not.toMatch(/\$0|No payments yet|\b0 gigs|No gigs within|haven't posted/);
    screen.unmount();

    alert.mockClear();
    api.defaults.adapter = works;
    render(element());
    await settle();
    expect(readable()).toMatch(worksAgain);
    expect(alert).not.toHaveBeenCalled();
  });

  it('can be left while it is still loading', async () => {
    let finish = () => {};
    const waiting = new Promise<void>((resolve) => (finish = resolve));
    api.defaults.adapter = async (config) => (await waiting, works(config));
    render(element());
    await settle();
    screen.unmount();
    finish();
    await settle();
    expect(alert).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('shows something while it waits for a slow server', async () => {
    api.defaults.adapter = () => new Promise(() => {});
    render(element());
    await settle();
    expect(screen.toJSON()).not.toBeNull();
    expectPlainWords(readable());
  });
});

const type = (label: string, text: string) => fireEvent.changeText(screen.getByLabelText(label), text);
const auth: any = navigation;
const SENDING: Array<[string, () => React.ReactElement, fill: () => void, button: string]> = [
  ['Logging in', () => <LoginScreen navigation={auth} />, () => {
    type('Email or phone', 'ann@test.com');
    type('Password', 'Sunny123day');
  }, 'Log in'],
  ['Signing up', () => <RegisterScreen navigation={auth} />, () => {
    type('Name', 'Ann');
    type('Email', 'ann@test.com');
    type('Password', 'Sunny123day');
    type('Confirm password', 'Sunny123day');
  }, 'Create account'],
  ['Asking for a reset code', () => <ForgotPasswordScreen navigation={auth} route={{ params: {} } as any} />, () => {
    type('Email', 'ann@test.com');
  }, 'Send code'],
  ['Verifying the email', () => <VerifyEmailScreen navigation={auth} route={{ params: { email: 'ann@test.com' } } as any} />, () => {
    type('6-digit code', '123456');
  }, 'Verify email'],
];

describe.each(SENDING)('%s', (_, element, fill, button) => {
  const press = () => fireEvent.press(screen.getAllByRole('button', { name: button }).pop()!);

  it.each(FAILURES)('says so on %s, keeps the text and can be repeated', async (name, failure) => {
    const calls = jest.fn(failure);
    api.defaults.adapter = calls;
    render(element());
    fill();
    const before = readable();
    press();
    await settle();
    expect(readable()).not.toBe(before);
    expectPlainWords(readable());
    expectRightBlame(readable(), name);
    expect(navigation.reset).not.toHaveBeenCalled();
    press();
    await settle();
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('sends once, however often the button is pressed', async () => {
    const calls = jest.fn(() => new Promise(() => {}));
    api.defaults.adapter = calls as any;
    render(element());
    fill();
    for (let i = 0; i < 5; i++) {
      const button_ = screen.queryAllByRole('button', { name: button }).pop();
      if (button_) fireEvent.press(button_);
      await settle();
    }
    expect(calls).toHaveBeenCalledTimes(1);
  });
});

it('Map ignores a failed search from a place it has since corrected', async () => {
  const service = jest.requireMock('../src/services/location.service').default;
  const at = (latitude: number) => ({ latitude, longitude: -73.9, accuracy: 5, timestamp: 0 });
  let correct = () => {};
  service.locate.mockImplementationOnce(async (onLocation: (l: unknown) => void) => {
    onLocation(at(40.799));
    correct = () => onLocation(at(40.8));
  });
  let fail = () => {};
  const failing = new Promise<void>((resolve) => (fail = resolve));
  api.defaults.adapter = async (config) => {
    if (config.params.latitude === 40.8) return works(config);
    await failing;
    return broken('Network Error', 'ERR_NETWORK')(config);
  };
  render(<MapScreen navigation={navigation} />);
  await settle();
  await act(async () => correct());
  await settle();
  expect(readable()).toMatch(/1 gig within 2 km/);
  fail();
  await settle();
  expect(readable()).toMatch(/1 gig within 2 km/);
});
