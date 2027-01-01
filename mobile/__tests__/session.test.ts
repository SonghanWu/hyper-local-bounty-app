import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { AxiosError } from 'axios';
import api, { authApi, setSessionExpiredHandler } from '../src/services/api';
import { clearSession, forgetPreviousInstall } from '../src/services/session';
import geofencingService from '../src/services/geofencing.service';
import { chatDrafts, draftKey, dropDraftsAside, takeDraftsBack } from '../src/services/chat-drafts';
import { interruptedEdits, newGigWords } from '../src/services/interrupted-edits';
import { rememberMe } from '../src/services/me';
import { unsentMessages } from '../src/services/unsent-messages';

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
jest.mock('expo-notifications', () => ({ setNotificationHandler: jest.fn(), dismissNotificationAsync: async () => undefined }));
jest.mock('expo-location', () => ({}));
jest.mock('@stripe/stripe-react-native', () => ({ resetPaymentSheetCustomer: jest.fn(async () => null) }));
jest.mock('socket.io-client', () => ({ io: jest.fn() }));

let mine = '';
let logins = 0;
const token = () => SecureStore.getItemAsync('token');
const expired = jest.fn();
beforeEach(async () => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  await AsyncStorage.clear();
  mine = `login ${++logins}`;
  await SecureStore.setItemAsync('token', mine);
  setSessionExpiredHandler(expired);
});

const refuseWith = (status: number, before?: () => Promise<unknown>) => {
  api.defaults.adapter = async (config) => {
    await before?.();
    throw new AxiosError('refused', 'ERR', config, {}, { status, data: {}, config, statusText: '', headers: {} } as any);
  };
};

describe('A login the server no longer accepts', () => {
  it('is dropped and reported once, however many requests notice', async () => {
    refuseWith(401);
    await Promise.all(Array.from({ length: 5 }, () => api.get('/users/me').catch(() => {})));
    expect(await token()).toBeNull();
    expect(expired).toHaveBeenCalledTimes(1);
  });
  it('is reported too when the phone has no room left to take it away', async () => {
    jest.spyOn(SecureStore, 'deleteItemAsync').mockRejectedValueOnce(new Error('Could not delete the value'));
    refuseWith(401);
    await api.get('/users/me').catch(() => {});
    expect(expired).toHaveBeenCalledTimes(1);
  });
  it.each([400, 403, 404, 429, 500, 502, 503])('is kept on %d', async (status) => {
    refuseWith(status);
    await api.get('/users/me').catch(() => {});
    expect(await token()).toBe(mine);
    expect(expired).not.toHaveBeenCalled();
  });
  it('does not end a newer login, which gets the answer instead', async () => {
    api.defaults.adapter = async (config) => {
      const status = config.headers.Authorization === 'Bearer newer' ? 200 : 401;
      await authApi.saveToken('newer');
      const response = { status, data: { success: true }, config, statusText: '', headers: {} } as any;
      if (status === 401) throw new AxiosError('refused', 'ERR', config, {}, response);
      return response;
    };
    expect((await api.get('/users/me')).data).toEqual({ success: true });
    expect(await token()).toBe('newer');
    expect(expired).not.toHaveBeenCalled();
  });
  it('is not what a wrong password means', async () => {
    await authApi.logout();
    refuseWith(401);
    await expect(authApi.login({ identifier: 'a', password: 'b' })).rejects.toThrow();
    expect(expired).not.toHaveBeenCalled();
  });
});

describe('Installing', () => {
  it('a new installation forgets the login left in the Keychain', async () => {
    await forgetPreviousInstall();
    expect(await token()).toBeNull();
  });
  it('an update from a version without the mark stays signed in', async () => {
    await AsyncStorage.setItem('user', '{"id":"ann"}');
    await forgetPreviousInstall();
    expect(await token()).toBe(mine);
  });
  it('later launches keep the login, even without a saved user', async () => {
    await AsyncStorage.setItem('user', '{}');
    await forgetPreviousInstall();
    await AsyncStorage.removeItem('user');
    await forgetPreviousInstall();
    expect(await token()).toBe(mine);
  });
});

it('logging out leaves nothing running or stored', async () => {
  geofencingService.startMonitoring('o1', { latitude: 1, longitude: 1 }, 'Gig');
  await AsyncStorage.setItem('user', '{"id":"ann"}');
  await clearSession();
  expect(await token()).toBeNull();
  expect(await AsyncStorage.getItem('user')).toBeNull();
  expect(geofencingService.getMonitoredOrders()).toEqual([]);
});

// The app was closed while one was being sent, and opened again after the login had ended
it('an expired login gives back what was never sent, to the same person only', async () => {
  const leftOnThePhone = async () => {
    await AsyncStorage.setItem('user', '{"id":"ann"}');
    await unsentMessages.keep({ id: 'm1', orderId: 'o1', to: 'bob', text: 'At the door' });
    await clearSession({ expired: true });
  };
  await leftOnThePhone();
  takeDraftsBack('ann');
  expect(chatDrafts.get(draftKey('o1', 'bob'))).toBe('At the door');

  await clearSession();
  await leftOnThePhone();
  await rememberMe({ id: 'eve' } as any);
  takeDraftsBack('eve');
  expect(chatDrafts.size).toBe(0);
  expect(await AsyncStorage.getItem('unsent_messages')).toBeNull();
});

it('an expired login gives back what was never sent also after the app was closed, once', async () => {
  const left = async () => {
    await AsyncStorage.setItem('user', '{"id":"ann"}');
    await unsentMessages.keep({ id: 'm1', orderId: 'o1', to: 'bob', text: 'At the door' });
    await clearSession({ expired: true });
    dropDraftsAside(); // The app was closed: memory is gone
  };
  await left();
  await rememberMe({ id: 'ann' } as any);
  takeDraftsBack('ann');
  expect(await unsentMessages.take('o1', () => false)).toEqual([expect.objectContaining({ id: 'm1', to: 'bob', text: 'At the door' })]);
  expect(await unsentMessages.all()).toEqual([]);

  await clearSession();
  await left();
  await rememberMe({ id: 'eve' } as any);
  expect(await unsentMessages.all()).toEqual([]);

  // Still open: it is in the field already
  await clearSession();
  await AsyncStorage.setItem('user', '{"id":"ann"}');
  await unsentMessages.keep({ id: 'm1', orderId: 'o1', to: 'bob', text: 'At the door' });
  await clearSession({ expired: true });
  await rememberMe({ id: 'ann' } as any);
  takeDraftsBack('ann');
  expect(await unsentMessages.all()).toEqual([]);
});

it('changes to a gig that were not saved come back after an expired login, to the same person only', async () => {
  for (const [who, kept] of [['ann', { reward: '30' }], ['eve', undefined]] as const) {
    await AsyncStorage.setItem('user', '{"id":"ann"}');
    interruptedEdits.set('g1', { reward: '30' });
    await clearSession({ expired: true });
    expect(interruptedEdits.size).toBe(0);
    newGigWords.takeBack(who);
    expect(interruptedEdits.get('g1')).toEqual(kept);
    await clearSession();
  }
});

it("the phone's clock set back three hours: they are still warned when they walk away again", async () => {
  const warn = jest.spyOn(geofencingService as any, 'triggerWarning').mockImplementation(() => undefined);
  const gig = { latitude: 40, longitude: -73 };
  const away = { latitude: 40.1, longitude: -73 };
  const clock = jest.spyOn(Date, 'now');
  const fast = new Date().getTime() + 3 * 3_600_000;
  clock.mockReturnValue(fast);
  geofencingService.startMonitoring('o1', gig, 'Lawn');
  geofencingService.checkLocation(gig);
  geofencingService.checkLocation(away);
  geofencingService.checkLocation(away);
  expect(warn).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(fast - 3 * 3_600_000);
  geofencingService.checkLocation(gig);
  geofencingService.checkLocation(away);
  expect(warn).toHaveBeenCalledTimes(2);
  warn.mockRestore();
  clock.mockRestore();
  geofencingService.stopAllMonitoring();
});

it.each([true, false])("the next person does not find the last one's sign-in in Stripe's sheet (login expired: %s)", async (expired) => {
  await clearSession({ expired });
  expect(require('@stripe/stripe-react-native').resetPaymentSheetCustomer).toHaveBeenCalledTimes(1);
});
