/**
 * Mistakes in the app's code that no other test noticed: each test here was
 * written against a change that broke the app and left the rest green.
 */
import * as mockReact from 'react';
import { AppState, Alert } from 'react-native';
import { render, renderHook } from '@testing-library/react-native';
import { useReload } from '../src/utils/useReload';
import GigFormSheet from '../src/components/GigFormSheet';
import { interruptedEdits } from '../src/services/interrupted-edits';
import websocket from '../src/services/websocket.service';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('expo-secure-store', () => {
  const store = new Map<string, string>();
  return {
    getItemAsync: async (key: string) => store.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => void store.set(key, value),
    deleteItemAsync: async (key: string) => void store.delete(key),
  };
});
jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  addNotificationReceivedListener: () => ({ remove: () => undefined }),
  getPermissionsAsync: async () => ({ status: 'granted' }),
  getExpoPushTokenAsync: async () => ({ data: 'ExponentPushToken[this-phone]' }),
}));
jest.mock('expo-device', () => ({ isDevice: true }));
jest.mock('expo-location', () => ({}));
jest.mock('socket.io-client', () => ({ io: jest.fn() }));
jest.mock('@stripe/stripe-react-native', () => ({
  initStripe: jest.fn(),
  initPaymentSheet: async () => ({}),
  presentPaymentSheet: async () => ({}),
}));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
jest.mock('@expo/vector-icons/Ionicons', () => () => null);
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (effect: () => void) => mockReact.useEffect(effect, [effect]),
}));

const service = (name: string) => require(`../src/services/${name}`);
const storage = () => require('@react-native-async-storage/async-storage');
const geofencing = () => service('geofencing.service').default;

// These two render, so they run before the tests that load the app's modules afresh
it('makes up for reloads that had to wait on a slow network', async () => {
  const listeners: Array<() => void> = [];
  jest.spyOn(websocket, 'on').mockImplementation((event, listener) => {
    if (event === 'order_accepted') listeners.push(listener as () => void);
  });
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: () => {} } as any);
  const answers: Array<() => void> = [];
  const load = jest.fn(() => new Promise<void>((resolve) => answers.push(resolve)));
  renderHook(() => useReload(load));
  listeners[0]();
  listeners[0](); // two are on their way already
  expect(load).toHaveBeenCalledTimes(2);
  answers[0]();
  await new Promise((resolve) => setImmediate(resolve));
  expect(load).toHaveBeenCalledTimes(3);
});

it("shows a paid gig's real reward, not one typed before it was paid for", () => {
  // Typed, then pulled away by a notification, and paid for meanwhile
  interruptedEdits.set('gig', { title: 'Paint', description: '', reward: '35' });
  const form = render(
    mockReact.createElement(GigFormSheet, {
      visible: true,
      heading: 'Edit gig',
      submitLabel: 'Save changes',
      busy: false,
      gigId: 'gig',
      initial: { title: 'Paint', rewardAmount: 20 },
      rewardLocked: true,
      onSubmit: async () => true,
      onClose: () => {},
    }),
  );
  expect(form.getByDisplayValue('20')).toBeTruthy();
});

describe('Behind the screens', () => {
  beforeEach(() => {
    jest.resetModules();
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
  });
  afterEach(async () => {
    jest.useRealTimers();
    await storage().clear();
  });

  it('says a gig is paid when only asking the server again shows it', async () => {
    const api = service('api').default;
    let lookedUp = 0;
    jest.spyOn(api, 'post').mockImplementation(async () => {
      lookedUp += 1;
      return { data: { publishableKey: 'pk' } };
    });
    // Stripe's webhook is late: the server only finds out when asked for the sheet again
    jest.spyOn(api, 'get').mockImplementation(async () => ({
      data: { order: { paymentStatus: lookedUp > 1 ? 'PAID' : 'REQUIRES_PAYMENT' } },
    }));
    expect(await service('payments').payForOrder('gig', () => true, 'Gig')).toBe('paid');
  }, 15000);

  it('sends a message from the reopened chat while the old connection is stuck', () => {
    jest.useFakeTimers();
    const { ChatOutbox } = service('chat-outbox');
    const socket = () => {
      const sent: string[] = [];
      return { sent, connected: true, on: () => {}, emit: (_: string, { message }: any) => void sent.push(message) };
    };
    const [old, reopened] = [socket(), socket()];
    new ChatOutbox(old, 'gig').send('on my way');
    new ChatOutbox(reopened, 'gig').send('two minutes');
    expect(reopened.sent).toEqual(['on my way', 'two minutes']);
  });

  it("never puts an unsent message into another gig's chat", async () => {
    const { unsentMessages } = service('unsent-messages');
    await unsentMessages.keep({ id: '1', orderId: 'sofa', text: 'the door code is 4411' });
    expect(await unsentMessages.take('lawn', () => false)).toEqual([]);
    expect(await unsentMessages.take('sofa', () => false)).toHaveLength(1);
  });

  it('keeps no unsent message or half-posted gig after logging out', async () => {
    jest.spyOn(service('api').default, 'post').mockResolvedValue({ data: { success: true } });
    await service('unsent-messages').unsentMessages.keep({ id: '1', orderId: 'sofa', text: 'hello' });
    await service('unfinished-gig').unfinishedGig.keep({ id: 'g', content: '{}', startedAt: 1 });
    await service('session').clearSession();
    expect(await storage().getItem('unsent_messages')).toBeNull();
    expect(await storage().getItem('unfinished_gig')).toBeNull();
  });

  it('treats a gig left from before the app was closed as one that may have arrived', async () => {
    const { unfinishedGig } = service('unfinished-gig');
    await unfinishedGig.keep({ id: 'g', content: '{}', startedAt: 1 });
    expect(await unfinishedGig.read()).toMatchObject({ id: 'g', mayHaveArrived: true });
  });

  it('does not switch location sharing off for the next person because the last one had', async () => {
    const location = service('location.service').default;
    await location.stopSharing();
    await location.keepChoiceFor('ann');
    await location.settleChoice('ben');
    expect(await location.isSwitchedOff()).toBe(false);
  });

  it('stays switched off on a phone too full to store that', async () => {
    const location = service('location.service').default;
    storage().setItem.mockRejectedValueOnce(new Error('disk full'));
    await location.stopSharing();
    expect(await location.isSwitchedOff()).toBe(true);
  });

  it('tells the server to forget the position once it can be reached', async () => {
    const socket = service('websocket.service').default;
    const forget = jest.spyOn(socket, 'stopSharing').mockResolvedValueOnce(false).mockResolvedValue(true);
    const on = jest.spyOn(socket, 'on');
    await service('location.service').default.stopSharing();
    const whenConnected = on.mock.calls.filter(([event]) => event === 'connect') as [string, () => Promise<void>][];
    for (const [, listener] of whenConnected) await listener();
    expect(forget).toHaveBeenCalledTimes(2);
  });

  it('does not take the last person for the next one on a phone that cannot store anything', async () => {
    const { me, rememberMe } = service('me');
    storage().setItem.mockRejectedValueOnce(new Error('disk full'));
    await rememberMe({ id: 'ann' });
    service('login').loginChanged();
    expect(await me(false)).toBeNull();
  });

  it.each([[502, 20_000], [429, 70_000]])('keeps trying to stop notifications after logging out while the server answers %i', async (status, ms) => {
    jest.useFakeTimers();
    const post = jest.spyOn(service('api').default, 'post');
    post.mockRejectedValueOnce({ response: { status } }).mockResolvedValue({ data: {} });
    await storage().setItem('push_token', 'ExponentPushToken[this-phone]');
    await service('notification.service').default.forgetThisPhone();
    await jest.advanceTimersByTimeAsync(ms);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('does not forget the phone any more once the next person has registered it', async () => {
    jest.useFakeTimers();
    const post = jest.spyOn(service('api').default, 'post');
    post.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ data: { success: true } });
    const notifications = service('notification.service').default;
    await storage().setItem('push_token', 'ExponentPushToken[this-phone]');
    await notifications.forgetThisPhone();
    await jest.advanceTimersByTimeAsync(100);
    await service('api').authApi.saveToken('the next login');
    await notifications.registerForPushNotifications();
    await jest.advanceTimersByTimeAsync(60000);
    expect(post.mock.calls.map(([url]) => url)).toEqual(['/auth/forget-phone', '/users/push-token']);
  });

  it('stops distance alerts for a gig that was given up on another phone', () => {
    const stop = jest.spyOn(geofencing(), 'stopMonitoring');
    require('../src/utils/followGig').followMyGigs([], 'ann', ['gig'], 1);
    expect(stop).toHaveBeenCalledWith('gig', 1);
  });

  it('measures east and west as well as north and south', () => {
    const { distanceBetween } = require('../src/utils/distance');
    // A hundredth of a degree of longitude at 60° north is 556 m
    expect(distanceBetween({ latitude: 60, longitude: 10 }, { latitude: 60, longitude: 10.01 })).toBeCloseTo(556, -1);
  });

  it('adds no pop-up of its own when the login has ended', () => {
    const alert = jest.spyOn(require('react-native').Alert as typeof Alert, 'alert').mockImplementation(() => {});
    require('../src/utils/showError').showError('Could not save', {
      response: { status: 401, data: { message: 'Unauthorized' } },
      config: { headers: { Authorization: 'Bearer old' } },
    });
    expect(alert).not.toHaveBeenCalled();
  });
});
