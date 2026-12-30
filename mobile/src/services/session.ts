import AsyncStorage from '@react-native-async-storage/async-storage';
import geofencingService from './geofencing.service';
import locationService from './location.service';
import websocketService from './websocket.service';
import notificationService from './notification.service';
import { authApi } from './api';
import { chatDrafts } from './chat-drafts';
import { unfinishedGig } from './unfinished-gig';
import { unsentMessages } from './unsent-messages';
import { loginChanged } from './login';
import { interruptedEdits } from './interrupted-edits';

const INSTALLED = 'installed';

/** Forget the signed-in user: nothing of theirs keeps running or stays on the phone. */
export async function clearSession() {
  loginChanged();
  await locationService.stopTracking();
  geofencingService.stopAllMonitoring();
  websocketService.disconnect();
  chatDrafts.clear();
  interruptedEdits.clear();
  // The login first, so whoever closes the app now stays logged out. A storage
  // that is full or fails must not stop the rest
  const steps = [
    () => authApi.logout(),
    () => notificationService.forgetThisPhone(),
    () => AsyncStorage.removeItem('user'),
    () => locationService.forgetChoice(),
    () => unfinishedGig.forget(),
    () => unsentMessages.forget(),
  ];
  for (const step of steps) {
    await step().catch((error) => console.warn('Logging out, a step failed:', error));
  }
}

/**
 * The iOS Keychain outlives the app, so a reinstalled app would open signed in
 * as whoever used it before. AsyncStorage goes away with the app; the saved
 * user means this is an update of an app that didn't leave the mark yet.
 */
export async function forgetPreviousInstall() {
  if (await AsyncStorage.getItem(INSTALLED)) return;
  if (!(await AsyncStorage.getItem('user'))) await authApi.logout();
  await AsyncStorage.setItem(INSTALLED, '1').catch(() => undefined);
}
