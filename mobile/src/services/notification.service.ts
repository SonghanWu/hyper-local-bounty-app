import Constants from 'expo-constants';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import api, { authApi } from './api';
import { currentLogin } from './login';
import { openChat } from './open-chat';
import websocketService from './websocket.service';
import locationService from './location.service';

/**
 * Configure how notifications are handled when the app is in the foreground
 */
Notifications.setNotificationHandler({
  handleNotification: async ({ request }) => {
    const { type, orderId } = request.content.data ?? {};
    const show = type !== 'CHAT_MESSAGE' || orderId !== openChat.orderId;
    if (!show) openChat.missed?.();
    return {
      shouldShowAlert: show, // Deprecated but kept for backward compatibility
      shouldShowBanner: show, // New way: show notification banner
      shouldShowList: show, // New way: add to notification list
      shouldPlaySound: show,
      shouldSetBadge: show,
    };
  },
});

/**
 * Android 13+ only shows the permission prompt, and only hands out a push
 * token, once a notification channel exists. Call before asking for either.
 */
export async function ensureNotificationChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync('default', {
    // Shown in the phone's settings
    name: 'Gigs and messages',
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: '#FF231F7C',
  });
}

/** Android can switch off this one kind of notification, which leaves the permission as it was and nothing to be seen. */
async function isChannelOff(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const channel = await Notifications.getNotificationChannelAsync('default');
  return channel?.importance === Notifications.AndroidImportance.NONE;
}

/** This phone's push token as the server knows it. */
const REGISTERED = 'push_token';
/** The same after logging out, until the server has heard of it. */
const LOGGED_OUT = 'push_token_logged_out';
const RETRY_MS = 15000;
const LONGEST_RETRY_MS = 10 * 60 * 1000;
/** They have been asked, whatever they said. */
const ASKED = 'notifications_asked';

class NotificationService {
  private expoPushToken: string | null = null;
  private retry?: ReturnType<typeof setTimeout>;
  private registerAgain?: ReturnType<typeof setTimeout>;
  /** Times in a row that there was no token to register. */
  private failures = 0;
  /** One request about this phone at a time: a late "forget" must not undo a new registration. */
  private talking: Promise<unknown> = Promise.resolve();
  /** Whether the server has this phone's token for the current login. */
  private registered = false;
  /** Logged out, for a phone that couldn't store LOGGED_OUT. */
  private toForget: string | null = null;

  /** The one question of this run of the app. */
  private question?: Promise<boolean>;
  private isAsking = false;

  /** Whether this person has refused notifications. Not while they still have to be asked. */
  async isRefused(): Promise<boolean> {
    try {
      const { status, canAskAgain } = await Notifications.getPermissionsAsync();
      if (status === 'granted') return await isChannelOff();
      // Android says 'denied' before it has ever asked, too
      if (status !== 'denied' || this.isAsking) return false;
      return !canAskAgain || !!(await AsyncStorage.getItem(ASKED));
    } catch {
      return false;
    }
  }

  /**
   * Allowed, asking if need be. Logging in and Home both want to know, and Android
   * would show a second question right after a refusal, which is its last one.
   */
  async askToAllow(): Promise<boolean> {
    const isAllowed = (await Notifications.getPermissionsAsync()).status === 'granted';
    if (!isAllowed) return (this.question ??= this.ask());
    // Turned off in Settings later, it counts as refused
    await AsyncStorage.setItem(ASKED, '1').catch(() => undefined);
    return true;
  }

  private async ask(): Promise<boolean> {
    this.isAsking = true;
    try {
      const { status } = await Notifications.requestPermissionsAsync();
      await AsyncStorage.setItem(ASKED, '1').catch(() => undefined);
      return status === 'granted';
    } catch (error) {
      // Never shown, so it can still be asked
      this.question = undefined;
      throw error;
    } finally {
      this.isAsking = false;
    }
  }

  /**
   * Back in the app: notifications may have been allowed in Settings meanwhile,
   * or another phone with this account took them over.
   */
  async registerIfAllowed(): Promise<void> {
    const login = currentLogin();
    if (!(await authApi.getToken()) || login !== currentLogin()) return;
    if (await this.isRefused()) return this.tellTurnedOff();
    if (this.registered && this.expoPushToken) return this.savePushTokenToBackend(this.expoPushToken);
    const { status } = await Notifications.getPermissionsAsync();
    if (status === 'granted') await this.registerForPushNotifications();
  }

  /** Turned off in Settings: pushes would still be taken for delivered, so the server has to know. */
  private tellTurnedOff(): Promise<void> {
    const login = currentLogin();
    return this.inTurn(async () => {
      const token = await AsyncStorage.getItem(REGISTERED);
      if (!token || login !== currentLogin()) return;
      try {
        await api.delete('/users/push-token', { data: { expoPushToken: token }, forAnyone: true });
      } catch (error) {
        console.warn('Could not say that notifications are off:', error);
        this.tryAgainLater(login);
        return;
      }
      this.failures = 0;
      if (login !== currentLogin()) return;
      this.registered = false;
      await AsyncStorage.removeItem(REGISTERED);
    });
  }

  /** Logged out: this phone must not show that account's notifications any more. */
  async forgetThisPhone(): Promise<void> {
    this.stopWaiting();
    this.registered = false;
    const token = await AsyncStorage.getItem(REGISTERED).catch(() => this.expoPushToken);
    if (token) {
      this.toForget = token;
      try {
        await AsyncStorage.setItem(LOGGED_OUT, token);
        await AsyncStorage.removeItem(REGISTERED);
      } catch (error) {
        console.warn('Could not note that this phone is to be forgotten:', error);
      }
    }
    this.finishForgetting().catch(() => undefined);
  }

  /** Opened with nobody logged in: the app may have been closed in the middle of logging out. */
  async finishLoggingOut(): Promise<void> {
    const login = currentLogin();
    const token = await AsyncStorage.getItem(REGISTERED);
    // A phone set up from a backup of another one has that one's token
    const isOurs = !!token && token === (await this.thisPhone().catch(() => null));
    if (login !== currentLogin()) return;
    if (isOurs) await this.forgetThisPhone();
    else await this.finishForgetting();
  }

  private async thisPhone(): Promise<string | null> {
    const { status } = await Notifications.getPermissionsAsync();
    if (status !== 'granted') return null;
    const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
    return this.askForToken(projectId);
  }

  private async askForToken(projectId?: string): Promise<string> {
    try {
      return (await Notifications.getExpoPushTokenAsync({ projectId })).data;
    } catch (error) {
      // After one failure (no signal, Google's or Apple's service down) the library repeats
      // it until the app is closed (getDevicePushTokenAsync.js), so ask the phone itself
      const phone = requireOptionalNativeModule('ExpoPushTokenManager');
      if (!phone) throw error;
      const devicePushToken = { type: Platform.OS as 'ios' | 'android', data: await phone.getDevicePushTokenAsync() };
      return (await Notifications.getExpoPushTokenAsync({ projectId, devicePushToken })).data;
    }
  }

  /** Those on the lock screen name people and gigs, which are not for whoever logs in next. */
  async clearShown(): Promise<void> {
    await Notifications.dismissAllNotificationsAsync();
  }

  /** They have seen it in the app: what the phone's list still says of it is no news. */
  async clearShownAbout(orderId: string, what: 'chat' | 'gig'): Promise<void> {
    try {
      const shown = await Notifications.getPresentedNotificationsAsync();
      const seen = shown.filter(({ request }) => {
        const data = request.content.data;
        return data?.orderId === orderId && (data.type === 'CHAT_MESSAGE') === (what === 'chat');
      });
      await Promise.all(seen.map(({ request }) => Notifications.dismissNotificationAsync(request.identifier)));
    } catch (error) {
      console.warn('Could not clear notifications:', error);
    }
  }

  /** Works without a login. Offline, it tries again until it gets through or someone logs in. */
  finishForgetting(): Promise<void> {
    return this.inTurn(() => this.tellForget());
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    const mine = this.talking.then(work);
    this.talking = mine.catch(() => undefined);
    return mine;
  }

  private async tellForget(): Promise<void> {
    clearTimeout(this.retry);
    const token = this.toForget ?? (await AsyncStorage.getItem(LOGGED_OUT));
    if (!token) return;
    try {
      await api.post('/auth/forget-phone', { expoPushToken: token }, { forAnyone: true });
    } catch (error: any) {
      const status = error.response?.status;
      // Too many from one address, e.g. a campus: not heard either
      if (!status || status >= 500 || status === 429) {
        this.retry = setTimeout(() => this.finishForgetting(), status === 429 ? 4 * RETRY_MS : RETRY_MS);
        return;
      }
    }
    this.toForget = null;
    await AsyncStorage.removeItem(LOGGED_OUT);
    // With it went where that account was. It may be back on this phone already, and have said so before
    await locationService.reportLatest();
  }

  /**
   * Register for push notifications and save token to backend
   */
  async registerForPushNotifications(): Promise<string | null> {
    const login = currentLogin();
    // Check if running on physical device
    if (!Device.isDevice) {
      console.log('Push notifications only work on physical devices');
      return null;
    }

    try {
      await ensureNotificationChannel();

      if (!(await this.askToAllow()) || (await isChannelOff())) {
        console.log('Push notification permission denied');
        await this.tellTurnedOff();
        return null;
      }

      // Get Expo push token
      // Note: For demo purposes, we skip push token registration if projectId is not configured
      // For production, get your project ID from: https://expo.dev/accounts/[account]/projects/[project]
      try {
        const projectId =
          Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
        this.expoPushToken = await this.askForToken(projectId);
        this.failures = 0;
        console.log('Expo Push Token:', this.expoPushToken);
      } catch (error: any) {
        if (error.message?.includes('projectId')) {
          console.log(
            'Push notifications require projectId configuration. Skipping for demo.',
          );
          return null;
        }
        throw error;
      }

      // Save token to backend (only if we got a token)
      if (this.expoPushToken && login === currentLogin() && (await authApi.getToken())) {
        await this.savePushTokenToBackend(this.expoPushToken);
      }

      return this.expoPushToken;
    } catch (error) {
      console.error('Error registering for push notifications:', error);
      this.tryAgainLater(login);
      return null;
    }
  }

  private tryAgainLater(login: ReturnType<typeof currentLogin>) {
    if (login !== currentLogin()) return;
    this.stopWaiting();
    const wait = Math.min(RETRY_MS * 2 ** this.failures++, LONGEST_RETRY_MS);
    this.waitToRegister(wait);
  }

  /** At the latest. As soon as the signal is back, if that is what was missing. */
  private waitToRegister(ms: number) {
    this.stopWaiting();
    this.registerAgain = setTimeout(this.registerNow, ms);
    websocketService.on('connect', this.signalIsBack);
  }

  private stopWaiting() {
    clearTimeout(this.registerAgain);
    websocketService.off('connect', this.signalIsBack);
  }

  private readonly signalIsBack = () => {
    // What failed without it says little about the next time
    this.failures = 0;
    this.registerNow();
  };

  private readonly registerNow = () => {
    this.stopWaiting();
    this.registerIfAllowed().catch(() => {});
  };

  /**
   * Save push token to backend
   */
  private savePushTokenToBackend(token: string): Promise<void> {
    const login = currentLogin();
    return this.inTurn(async () => {
      if (login === currentLogin()) await this.tellRegister(token, login);
    });
  }

  private async tellRegister(token: string, login: ReturnType<typeof currentLogin>): Promise<void> {
    this.stopWaiting();
    try {
      // Before the answer, which may get lost: logging out has to undo it then
      await AsyncStorage.setItem(REGISTERED, token);
      // Answered even if they log out meanwhile, as forgetting the phone waits its turn
      const response = await api.post('/users/push-token', { expoPushToken: token }, { forAnyone: true });
      if (login !== currentLogin()) return;

      if (response.data.success) {
        this.registered = true;
        // From here on the phone belongs to this login. Until then, the one before still has to be forgotten.
        clearTimeout(this.retry);
        this.toForget = null;
        await AsyncStorage.removeItem(LOGGED_OUT);
        console.log('Push token saved to backend successfully');
      }
    } catch (error: any) {
      console.error('Failed to save push token to backend:', error);
      if (login === currentLogin() && !(error.response?.status < 500)) {
        this.waitToRegister(RETRY_MS);
      }
    }
  }

  /**
   * Add listener for notifications received while app is in foreground
   */
  addNotificationReceivedListener(
    callback: (notification: Notifications.Notification) => void,
  ) {
    return Notifications.addNotificationReceivedListener(callback);
  }

  /**
   * Add listener for when user taps on a notification
   */
  addNotificationResponseReceivedListener(
    callback: (response: Notifications.NotificationResponse) => void,
  ) {
    return Notifications.addNotificationResponseReceivedListener(callback);
  }

  /**
   * The notification whose tap started the app, if any (not available on the web)
   */
  getLastResponse(): Notifications.NotificationResponse | null {
    try {
      return Notifications.getLastNotificationResponse();
    } catch {
      return null;
    }
  }

  forgetLastResponse(): void {
    try {
      Notifications.clearLastNotificationResponse();
    } catch {
      // Not on the web either
    }
  }

  /**
   * Get the current push token
   */
  getToken(): string | null {
    return this.expoPushToken;
  }
}

export default new NotificationService();
