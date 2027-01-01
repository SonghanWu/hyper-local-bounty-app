import AsyncStorage from '@react-native-async-storage/async-storage';
import geofencingService from './geofencing.service';
import locationService from './location.service';
import websocketService from './websocket.service';
import notificationService from './notification.service';
import { authApi } from './api';
import { dropDraftsAside, forgetDrafts, restoreDrafts, setDraftsAside } from './chat-drafts';
import { stillSending } from './chat-outbox';
import { unfinishedGig } from './unfinished-gig';
import { unsentMessages } from './unsent-messages';
import { loginChanged } from './login';
import { dropAllAlerts } from '../utils/alerts';
import { me } from './me';
import { forgetPayer } from './payments';
import { startedPayment } from './started-payment';
import { interruptedEdits, newGigWords } from './interrupted-edits';

const INSTALLED = 'installed';

/**
 * Forget the signed-in user: nothing of theirs keeps running or stays on the phone.
 * `expired`: they didn't ask to log out and most likely log in again, so if they had
 * switched sharing off, it stays off for them.
 */
export async function clearSession({ expired = false } = {}) {
  const owner = expired && (await me(false).catch(() => null))?.id;
  // With what the app was closed on, which only the phone still has
  if (owner) await Promise.all([restoreDrafts(), newGigWords.restore(false)]);
  const stored = owner ? await unsentMessages.all() : [];
  const sending = [...stored, ...stillSending().filter(({ id }) => !stored.some((message) => message.id === id))];
  loginChanged();
  dropAllAlerts();
  await locationService.stopTracking();
  geofencingService.stopAllMonitoring();
  websocketService.disconnect();
  if (owner) setDraftsAside(owner, sending);
  else if (!expired) dropDraftsAside();
  forgetDrafts();
  if (owner || !expired) newGigWords.setAside(owner || null);
  interruptedEdits.clear();
  // The login first, so whoever closes the app now stays logged out. A storage
  // that is full or fails must not stop the rest
  const steps = [
    () => authApi.logout(),
    () => notificationService.forgetThisPhone(),
    () => notificationService.clearShown(),
    () => (owner ? locationService.keepChoiceFor(owner) : locationService.forgetChoice()),
    () => locationService.forgetShared(),
    () => (owner ? unfinishedGig.keepFor(owner) : unfinishedGig.forget()),
    () => (owner ? unsentMessages.keepFor(owner, sending) : unsentMessages.forget()),
    () => (owner ? startedPayment.keepFor(owner) : startedPayment.forget()),
    () => forgetPayer(),
    // Last: closed before this, the next login can tell whose the rest was
    () => AsyncStorage.removeItem('user'),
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
