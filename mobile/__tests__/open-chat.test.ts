jest.mock('expo-notifications', () => ({ setNotificationHandler: jest.fn() }));
jest.mock('expo-device', () => ({ isDevice: false }));
jest.mock('../src/services/api', () => ({ __esModule: true, default: {}, authApi: {} }));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import * as Notifications from 'expo-notifications';
import '../src/services/notification.service';
import { openChat } from '../src/services/open-chat';

const shows = async (data: object | null) => {
  const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
  const answer = await handleNotification({ request: { content: { data } } });
  return new Set(Object.values(answer));
};

afterEach(() => (openChat.orderId = ''));

test('a message for the chat on screen makes no noise, everything else does', async () => {
  const message = { type: 'CHAT_MESSAGE', orderId: 'a' };
  expect(await shows(message)).toEqual(new Set([true]));
  openChat.orderId = 'a';
  expect(await shows(message)).toEqual(new Set([false]));
  expect(await shows({ type: 'CHAT_MESSAGE', orderId: 'b' })).toEqual(new Set([true]));
  expect(await shows({ type: 'ORDER_UPDATE', orderId: 'a' })).toEqual(new Set([true]));
  expect(await shows(null)).toEqual(new Set([true]));
});
