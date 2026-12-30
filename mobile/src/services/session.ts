import AsyncStorage from '@react-native-async-storage/async-storage';
import geofencingService from './geofencing.service';
import locationService from './location.service';
import websocketService from './websocket.service';
import notificationService from './notification.service';
import { authApi } from './api';
import { chatDrafts } from './chat-drafts';
import { loginChanged } from './login';

const INSTALLED = 'installed';

/** Forget the signed-in user: nothing of theirs keeps running or stays on the phone. */
export async function clearSession() {
  loginChanged();
  await locationService.stopTracking();
  await locationService.forgetChoice();
  geofencingService.stopAllMonitoring();
  websocketService.disconnect();
  chatDrafts.clear();
  await AsyncStorage.removeItem('user');
  await authApi.logout();
  await notificationService.forgetThisPhone();
}

/**
 * The iOS Keychain outlives the app, so a reinstalled app would open signed in
 * as whoever used it before. AsyncStorage goes away with the app; the saved
 * user means this is an update of an app that didn't leave the mark yet.
 */
export async function forgetPreviousInstall() {
  if (await AsyncStorage.getItem(INSTALLED)) return;
  if (!(await AsyncStorage.getItem('user'))) await authApi.logout();
  await AsyncStorage.setItem(INSTALLED, '1');
}
