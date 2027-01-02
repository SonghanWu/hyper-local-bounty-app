import React from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import GigFormSheet from '../src/components/GigFormSheet';
import locationService from '../src/services/location.service';
import websocketService from '../src/services/websocket.service';
import notificationService from '../src/services/notification.service';
import api from '../src/services/api';
import { rememberMe } from '../src/services/me';
import { loginChanged } from '../src/services/login';
import { interruptedEdits } from '../src/services/interrupted-edits';
import { unfinishedGig } from '../src/services/unfinished-gig';
import { unsentMessages } from '../src/services/unsent-messages';
import { clearSession } from '../src/services/session';
import { io } from 'socket.io-client';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(async () => 't'), deleteItemAsync: jest.fn(), setItemAsync: jest.fn() }));
jest.mock('expo-notifications', () => ({ setNotificationHandler: jest.fn() }));
jest.mock('expo-location', () => ({}));
jest.mock('@stripe/stripe-react-native', () => ({ resetPaymentSheetCustomer: jest.fn(async () => null) }));
jest.mock('socket.io-client', () => ({ io: jest.fn() }));
jest.mock('@expo/vector-icons/Ionicons', () => () => null);
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));

const user = (id: string) => ({ id }) as any;
const gig = { id: 'g1', content: '{}', startedAt: 1 };
beforeEach(async () => {
  await AsyncStorage.clear();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(locationService, 'settleChoice').mockResolvedValue(undefined as any);
});

it('a gig left by an expired login is kept for the same person only', async () => {
  for (const [next, kept] of [['ann', true], ['eve', false]] as const) {
    await AsyncStorage.setItem('user', '{"id":"ann"}');
    await unfinishedGig.keep(gig);
    await clearSession({ expired: true });
    await rememberMe(user(next));
    expect(!!(await unfinishedGig.read())).toBe(kept);
    await clearSession();
  }
});

it('what was left by an app closed while logging out does not reach the next person', async () => {
  await AsyncStorage.setItem('user', '{"id":"ann"}');
  await unfinishedGig.keep(gig);
  await unsentMessages.keep({ id: 'm', orderId: 'o', text: 'hi' });
  await rememberMe(user('eve'));
  expect(await unfinishedGig.read()).toBeNull();
  expect(await unsentMessages.all()).toEqual([]);
});

it('a logout while the user is being saved does not write them back', async () => {
  jest.spyOn(locationService, 'settleChoice').mockImplementation(async () => loginChanged());
  await rememberMe(user('ann'));
  expect(await AsyncStorage.getItem('user')).toBeNull();
});

it('a logout while connecting leaves no socket', async () => {
  (SecureStore.getItemAsync as jest.Mock).mockImplementationOnce(async () => (loginChanged(), 't'));
  expect(await websocketService.connect()).toBe(false);
  expect(io).not.toHaveBeenCalled();
});

it('a failing second try to register for push is caught', async () => {
  jest.useFakeTimers();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const caught = jest.fn();
  const again = jest.spyOn(notificationService, 'registerIfAllowed').mockReturnValue({ catch: caught } as any);
  jest.spyOn(api, 'post').mockRejectedValue(new Error('offline'));
  await (notificationService as any).savePushTokenToBackend('p');
  jest.advanceTimersByTime(15000);
  expect(caught).toHaveBeenCalled();
  again.mockRestore();
  jest.useRealTimers();
});

it('a save that fails after the form was taken away keeps what was typed', async () => {
  let answer!: (saved: boolean) => void;
  const props = {
    heading: 'Edit gig',
    submitLabel: 'Save changes',
    busy: false,
    gigId: 'g1',
    initial: { title: 'Old', rewardAmount: 5 } as any,
    onSubmit: () => new Promise<boolean>((resolve) => (answer = resolve)),
    onClose: () => {},
  };
  const view = await render(<GigFormSheet visible {...props} />);
  await fireEvent.changeText(screen.getByDisplayValue('Old'), 'New');
  fireEvent.press(screen.getByText('Save changes')); // resolves only with the save
  await view.rerender(<GigFormSheet visible={false} {...props} />);
  await act(async () => answer(false));
  expect(interruptedEdits.get('g1')?.title).toBe('New');
});

it('an edit cut short comes back with the new reward, and keeps nothing of what was not touched', async () => {
  const props = {
    heading: 'Edit gig',
    submitLabel: 'Save changes',
    busy: false,
    gigId: 'g2',
    initial: { title: 'Walk the dog', description: 'Twice', rewardAmount: 15 } as any,
    onSubmit: async () => true,
    onClose: () => {},
  };
  const first = await render(<GigFormSheet visible {...props} />);
  await fireEvent.changeText(screen.getByDisplayValue('15'), '30');
  await first.unmount(); // the login expired
  expect(interruptedEdits.get('g2')).toEqual({ reward: '30' });

  const second = await render(<GigFormSheet visible {...props} initial={{ ...props.initial, title: 'Walk both dogs' }} />);
  expect(screen.getByDisplayValue('30')).toBeTruthy();
  expect(screen.getByDisplayValue('Walk both dogs')).toBeTruthy();
  await second.unmount();
  // Paid in the meantime: the reward can't change any more
  await render(<GigFormSheet visible {...props} rewardLocked />);
  expect(screen.queryByDisplayValue('30')).toBeNull();
});
