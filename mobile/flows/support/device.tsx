/**
 * Stand-ins for the parts of a phone that Jest doesn't have: storage, GPS, the
 * map, Stripe's payment sheet and system dialogs. Everything else is the real
 * app. Each simulated phone loads its own copy (see phone.tsx), so two phones
 * never share a login, a location or a dialog.
 */
process.env.RNTL_SKIP_AUTO_CLEANUP = 'true';

// Libraries check this to tell a phone from a web server
Object.defineProperty(globalThis, 'navigator', { value: { product: 'ReactNative' } });

// Let React update by itself, as on a phone. Two phones can't take turns in act()
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;

// Node gives up a connection nobody has used for 5 seconds, by the same signal as a request that
// takes too long. The app tries again after just 5 seconds, and then that failed at once. Not so on phones
const http = require('http');
http.globalAgent = new http.Agent({ keepAlive: true, timeout: 60_000 });

// The app logs every request and refusal; a failing step prints the screen instead
for (const level of ['log', 'warn'] as const) console[level] = () => undefined;

/** What nobody would see on a phone, but is a mistake in the app. Each test ends by looking here. */
export const mistakes: string[] = [];
console.error = (format: unknown, ...rest: unknown[]) => {
  // Only React writes its warnings this way: a missing key, a state set while drawing
  if (typeof format === 'string' && /%s|^Warning: /.test(format)) mistakes.push([format, ...rest].join(' ').slice(0, 600));
};

export interface Dialog {
  title: string;
  message?: string;
  buttons: Array<{ text?: string; onPress?: () => unknown }>;
  /** Android only: may it be dismissed with the back button or a tap outside? */
  cancelable?: boolean;
  /** Android only: another alert took its place. */
  dismiss?: () => void;
}

/** The gig a notification is about, or all of its data. */
export type Tapped = string | Record<string, unknown>;

/** Where a permission stands when not allowed. 'once': refused once, and Android may ask again. */
export type Asked = 'never' | 'once' | 'blocked';

export interface DeviceState {
  os: 'ios' | 'android';
  /** Unset: refused for good for notifications; for location a request just answers. */
  notificationsAsked?: Asked;
  /** The phone is busy: it says whether notifications are allowed once this is over. */
  notificationsBusy?: Promise<void>;
  locationAsked?: Asked;
  /** Permission questions shown, in order. */
  questions: string[];
  /** Android stops asking after a second refusal. */
  locationCanAskAgain: boolean;
  /** The phone's location switch. */
  locationOn: boolean;
  /** Android: "Gigs and messages" switched off in the phone's settings. */
  channelOff?: boolean;
  /** Android: Google's better accuracy, which the phone asks to switch on. GPS works without. */
  betterAccuracy: boolean;
  /** Apps following the phone as it moves. */
  watchers: Set<(position: unknown) => void>;
  /** Milliseconds until a watch is running, as on a phone that is busy. */
  watchStartsAfter: number;
  /** Notification channels made (Android). */
  channels: string[];
  /** Notifications the app showed by itself. */
  notified: Array<{ title: string; body: string }>;
  /** Times the back button left the app. */
  exits: number;
  /** What the back button does to the app's own modal. */
  closeModal: () => void;
  location: { latitude: number; longitude: number };
  /** Meters. A few thousand when only the approximate location is shared. */
  accuracy: number;
  locationAllowed: boolean;
  /** How long a fresh GPS fix takes. Indoors, often several seconds. Infinity: the phone never answers. */
  gpsMs: number;
  /** The same for a rough position, which Wi-Fi can give sooner. Null: no sooner. */
  roughMs: number | null;
  /** Where the system last saw this phone, if it remembers. */
  lastKnown: { latitude: number; longitude: number } | null;
  /** What the person does on Stripe's sheet. */
  /** 'wait': the sheet stays open, untouched. */
  /** 'redirect': pays on a web page that comes back to the app by its returnURL. */
  card: 'pay' | 'cancel' | 'decline' | 'wait' | 'redirect' | 'no connection';
  /** Send the app to the background or back. Set by phone.tsx. */
  appState: (state: 'background' | 'inactive' | 'active') => void;
  /** A link that opens the app, as from a web page. Set by phone.tsx. */
  openedWith: (url: string) => void;
  /** Times the app asked Android for the location permission. */
  locationRequests: number;
  /** Dialogs on screen, newest last. */
  dialogs: Dialog[];
  /** Android's alerts that haven't reported how they ended. */
  unreported: Dialog[];
  openedLinks: string[];
  /** Handed to the phone's own share sheet, where Copy is too. */
  shared: string[];
  /** No app on the phone can open a link, e.g. the browser is switched off. */
  noBrowser: boolean;
  /** Payment sheets shown so far. */
  sheetsShown: number;
  /** Stripe's sheet has cookies of someone who used it. */
  payerKnown: boolean;
  /** One of the app's own modals is on screen, or still sliding away. */
  modalOnScreen: boolean;
  /** iOS gave up on the app's modals; see the Modal mock below. */
  modalStuck: boolean;
  notificationsAllowed: boolean;
  /** Where pushes reach this phone. Null is a simulator, which gets none. */
  pushToken: string | null;
  /** What the lock screen shows. */
  tray: Array<string | { identifier: string; data: object }>;
  /** Who hears of a push that arrives while the app is open. */
  pushListeners: Set<(notification: object) => void>;
  /** Calling these is the phone losing its position for a moment. */
  watchFailures: Set<() => void>;
  /** The text size in the phone's settings. Android's largest is 2, the iPhone's 3.57. */
  fontScale: number;
  /** Google's or Apple's push service can't be reached. */
  pushServiceDown: boolean;
  /** Expo hands the token out only once this resolves, as on a slow network. */
  pushTokenHeld: Promise<void> | null;
  /** The gig of the notification whose tap started the app. */
  startedFrom: Tapped | null;
  /** The tap expo-notifications remembers until it is cleared or the process ends. */
  lastTap: unknown;
  /** Tap a notification while the app is running. */
  tapNotification: (what: Tapped) => void;
  /** Whether a notification that arrives while the app is on screen is shown. */
  showsNotification: (data: object) => Promise<boolean>;
  /** The Keychain's entries, and the app's AsyncStorage (its methods are jest.fn). */
  keychain: Map<string, string>;
  storage: any;
  /** This many reads of the Keychain fail, as while the phone is locked. */
  keychainFailures: number;
  /** Android: entries that can't be decrypted. Reads throw until written over or deleted. */
  keychainUnreadable: Set<string>;
  /** Called for each answer of the phone to the app, which gets it once this is over. */
  slowStep?: (what: string) => Promise<void> | void;
  /** Called before each thing the app asks of the phone, which refuses it on true. */
  failStep?: (what: string) => boolean;
  /** Stripe's id of the newest payment. */
  lastPayment: string;
  /** Stripe's side of a payment. Set by phone.tsx. */
  onPaid: (clientSecret: string) => void;
  /** The person closes the sheet that 'wait' left open. */
  closeSheet?: () => void;
  /** Android takes the sheet down with PinGig's other screens when the app is opened by its icon or a notification (singleTask). */
  dropSheet?: () => void;
}

jest.mock('./device-state', () => ({
  device: {
    os: 'ios',
    questions: [],
    locationCanAskAgain: true,
    locationOn: true,
    betterAccuracy: true,
    watchers: new Set(),
    watchStartsAfter: 0,
    channels: [],
    notified: [],
    exits: 0,
    closeModal: () => undefined,
    location: { latitude: 0, longitude: 0 },
    locationAllowed: true,
    accuracy: 5,
    gpsMs: 0,
    roughMs: null,
    lastKnown: null,
    card: 'pay',
    appState: () => undefined,
    openedWith: () => undefined,
    locationRequests: 0,
    dialogs: [],
    unreported: [],
    openedLinks: [],
    shared: [],
    noBrowser: false,
    sheetsShown: 0,
    payerKnown: false,
    modalOnScreen: false,
    modalStuck: false,
    notificationsAllowed: true,
    pushToken: null,
    fontScale: 1,
    watchFailures: new Set(),
    tray: [],
    pushListeners: new Set(),
    pushServiceDown: false,
    pushTokenHeld: null,
    startedFrom: null,
    lastTap: null,
    tapNotification: () => undefined,
    showsNotification: async () => true,
    keychain: new Map(),
    storage: null,
    keychainFailures: 0,
    keychainUnreadable: new Set(),
    lastPayment: '',
    onPaid: () => undefined,
  },
}));

jest.mock('../../config/api.config', () => {
  const url = process.env.PHONE_URL;
  if (!url?.startsWith('http://localhost:')) throw new Error('These tests only run against a local backend');
  return { API_BASE_URL: url };
});

// Used with FLOW_NET=phone, see index.ts
jest.mock('react-native/Libraries/Network/RCTNetworking', () => {
  const network = require('./native-network').nativeNetwork();
  return { __esModule: true, default: network };
});

jest.mock('react-native/Libraries/WebSocket/NativeWebSocketModule', () => ({
  __esModule: true,
  default: require('./native-network').nativeWebSockets(require('react-native/Libraries/EventEmitter/RCTDeviceEventEmitter').default),
}));

jest.mock('expo-secure-store', () => {
  const { device } = require('./device-state');
  const store: Map<string, string> = device.keychain;
  return require('./slowly').slowly('keychain', {
    getItemAsync: async (key: string) => {
      if (device.keychainFailures > 0 && device.keychainFailures--) {
        throw new Error('User interaction is not allowed');
      }
      if (device.keychainUnreadable.has(key)) throw new Error('Could not decrypt the value');
      return store.get(key) ?? null;
    },
    // Neither decrypts what was there before
    setItemAsync: async (key: string, value: string) => {
      device.keychainUnreadable.delete(key);
      store.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      device.keychainUnreadable.delete(key);
      store.delete(key);
    },
  });
});

jest.mock('@react-native-async-storage/async-storage', () => {
  const storage = require('@react-native-async-storage/async-storage/jest/async-storage-mock');
  require('./device-state').device.storage = storage;
  return require('./slowly').slowly('storage', storage);
});

jest.mock('expo-location', () => {
  const { device } = require('./device-state');
  const { askPermission } = require('./permission');
  const position = () => ({ coords: { ...device.location, accuracy: device.accuracy }, timestamp: Date.now() });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

  /**
   * Android with location switched off: Google Play services asks to switch it on,
   * in an activity over the app, unless mayShowUserSettingsDialog is false
   * (LocationModule.kt getCurrentPositionAsync and watchPositionImplAsync).
   * The answer reaches the app before it is resumed.
   */
  let waiting: Array<(on: boolean) => void> = [];
  let shown: unknown;
  const answer = (on: boolean) => {
    if (on) device.locationOn = device.betterAccuracy = true;
    waiting.splice(0).forEach((done) => done(on));
    setTimeout(() => device.appState('active'), 10);
  };
  const askToSwitchOn = () =>
    new Promise<void>((resolve, reject) => {
      if (!device.dialogs.includes(shown)) {
        waiting = [];
        shown = {
          title: 'Turn on device location?',
          buttons: [
            { text: 'No thanks', onPress: () => answer(false) },
            { text: 'Turn on', onPress: () => answer(true) },
          ],
        };
        device.dialogs.push(shown);
        setTimeout(() => device.appState('background'), 0);
      }
      waiting.push((on) =>
        on ? resolve() : reject(new Error('Location request failed due to unsatisfied device settings')),
      );
    });
  const switchedOn = async (options: { mayShowUserSettingsDialog?: boolean }) => {
    const android = device.os === 'android';
    if (device.locationOn && (!android || device.betterAccuracy || options.mayShowUserSettingsDialog === false)) return;
    if (android && options.mayShowUserSettingsDialog !== false) return askToSwitchOn();
    throw new Error('Location services are turned off');
  };

  const fix = async (options: { accuracy?: number; mayShowUserSettingsDialog?: boolean } = {}) => {
    const { accuracy } = options;
    // As iOS: without permission there is no position to be had
    if (!device.locationAllowed) throw new Error('Location permission is not granted');
    await switchedOn(options);
    const ms = accuracy === 3 ? (device.roughMs ?? device.gpsMs) : device.gpsMs;
    if (ms === Infinity) await new Promise(() => undefined);
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
    return position();
  };
  const locationPermission = () => {
    // An iPhone with Location Services off answers "denied" to every app (CLLocationManager.authorizationStatus)
    if (device.os === 'ios' && !device.locationOn) return { status: 'denied', granted: false, canAskAgain: false };
    const { locationAllowed: granted, locationAsked: asked } = device;
    return {
      status: granted ? 'granted' : asked === 'never' ? 'undetermined' : 'denied',
      granted,
      canAskAgain: granted || (asked ? asked !== 'blocked' : device.locationCanAskAgain),
    };
  };
  return require('./slowly').slowly('location', {
    Accuracy: { Balanced: 3, High: 4 },
    requestForegroundPermissionsAsync: async () => {
      // Android starts its permission activity on every request, granted or not
      // (PermissionsService.kt delegateRequestToActivity has no shortcut). The app is
      // paused and resumed, and hears the answer after 'active'
      // (ReactActivityDelegate.onResume). Capped, so a loop can't hang a test
      if (device.os === 'ios' ? device.locationOn : ++device.locationRequests <= 40) await askPermission(device, 'location');
      return locationPermission();
    },
    getForegroundPermissionsAsync: async () => locationPermission(),
    getCurrentPositionAsync: fix,
    hasServicesEnabledAsync: async () => device.locationOn,
    getLastKnownPositionAsync: async () =>
      device.gpsMs === Infinity && !device.lastKnown ? new Promise(() => undefined) :
      device.locationOn &&
      device.locationAllowed &&
      // The app asks for nothing vaguer than 500 m
      device.accuracy <= 500 &&
      device.lastKnown && { coords: { ...device.lastKnown, accuracy: 20 }, timestamp: Date.now() - 60_000 },
    watchPositionAsync: async (
      options: { mayShowUserSettingsDialog?: boolean },
      onLocation: (p: unknown) => void,
      onError?: (reason: string) => void,
    ) => {
      // No watch without permission (LocationModule.kt watchPositionImplAsync, EXPermissionsMethodsDelegate on iOS)
      if (!device.locationAllowed) throw new Error('Location permission is not granted');
      if (device.os === 'android') await switchedOn(options);
      if (device.watchStartsAfter) await new Promise((resolve) => setTimeout(resolve, device.watchStartsAfter));
      if (device.locationOn && device.gpsMs !== Infinity) onLocation(position());
      device.watchers.add(onLocation);
      // One error ends the watch, and only who asked hears of it (LocationsStreamer.swift)
      const fail = () => {
        device.watchers.delete(onLocation);
        device.watchFailures.delete(fail);
        onError?.('The operation couldn’t be completed. (kCLErrorDomain error 0.)');
      };
      device.watchFailures.add(fail);
      return { remove: () => void (device.watchers.delete(onLocation), device.watchFailures.delete(fail)) };
    },
  });
});

jest.mock('expo-device', () => {
  const { device } = require('./device-state');
  return {
    get isDevice() {
      return !!device.pushToken;
    },
  };
});
jest.mock('expo-notifications', () => {
  const { device } = require('./device-state');
  const { askPermission } = require('./permission');
  // Android 13+ reads 'denied' until allowed, also before anybody was asked
  // (NotificationPermissionsModule.kt: notifications are not enabled then)
  const permission = async () => {
    await device.notificationsBusy;
    const { notificationsAllowed: granted, notificationsAsked: asked = 'blocked' } = device;
    const unasked = asked === 'never' && device.os === 'ios';
    return {
      status: granted ? 'granted' : unasked ? 'undetermined' : 'denied',
      granted,
      canAskAgain: granted || (device.os === 'ios' ? unasked : asked !== 'blocked'),
    };
  };
  let taps = 0;
  /** One from the tray keeps its own identifier; a push gets a new one each time. */
  const tapOn = (what: string | object) => {
    const shown = device.tray.find((s: unknown) => s === what && typeof s === 'object') as { identifier: string; data: object } | undefined;
    const identifier = shown?.identifier ?? `tap-${++taps}`;
    const data = shown?.data ?? (typeof what === 'string' ? { orderId: what } : what);
    return { notification: { date: Date.now(), request: { identifier, content: { data } } } };
  };
  // The library keeps a failed answer and repeats it (getDevicePushTokenAsync.js)
  let stuck = false;
  const askGoogleOrApple = async () => {
    if (device.pushServiceDown) throw new Error('SERVICE_NOT_AVAILABLE');
    return 'device-token';
  };
  const { modules } = (globalThis as any).expo;
  modules.ExpoPushTokenManager = { ...modules.ExpoPushTokenManager, getDevicePushTokenAsync: askGoogleOrApple };
  return require('./slowly').slowly('notifications', {
    setNotificationHandler: ({ handleNotification }: any) => {
      device.showsNotification = async (data: object) =>
        (await handleNotification({ request: { content: { data } } })).shouldShowBanner;
    },
    getPermissionsAsync: permission,
    requestPermissionsAsync: async () => {
      await askPermission(device, 'notifications');
      return permission();
    },
    getExpoPushTokenAsync: async ({ devicePushToken }: { devicePushToken?: object } = {}) => {
      if (!devicePushToken) {
        if (stuck) throw new Error('SERVICE_NOT_AVAILABLE');
        stuck = true;
        await askGoogleOrApple();
        stuck = false;
      }
      await device.pushTokenHeld;
      return { data: device.pushToken };
    },
    scheduleNotificationAsync: async ({ content, trigger, identifier = `id${Math.random()}` }: any) => {
      device.notified.push({ ...content, channel: trigger?.channelId });
      // One with the same identifier takes the place of the one before
      device.tray = device.tray.filter((shown: string | { identifier: string }) => (typeof shown === 'string' ? shown : shown.identifier) !== identifier);
      device.tray.push({ identifier, data: content.data ?? {} });
      return identifier;
    },
    AndroidImportance: { NONE: 2, MAX: 7 },
    // Creating it again doesn't switch it back on (NotificationManager.createNotificationChannel)
    getNotificationChannelAsync: async () => ({ importance: device.channelOff ? 2 : 7 }),
    setNotificationChannelAsync: async (id: string) => void device.channels.push(id),
    // The same response, with the same identifier, on every call until it is cleared
    // (NotificationsEmitter.kt, EmitterModule.swift)
    getLastNotificationResponse: () => {
      if (device.startedFrom) {
        device.lastTap = tapOn(device.startedFrom);
        device.startedFrom = null;
      }
      return device.lastTap;
    },
    clearLastNotificationResponse: () => void (device.lastTap = null),
    addNotificationReceivedListener: (listener: (notification: object) => void) => {
      device.pushListeners.add(listener);
      return { remove: () => void device.pushListeners.delete(listener) };
    },
    dismissAllNotificationsAsync: async () => void (device.tray.length = 0),
    getPresentedNotificationsAsync: async () =>
      device.tray.map((shown: any) => ({
        request: typeof shown === 'string' ? { identifier: shown, content: {} } : { identifier: shown.identifier, content: { data: shown.data } },
      })),
    dismissNotificationAsync: async (identifier: string) => {
      const at = device.tray.findIndex((shown: any) => (typeof shown === 'string' ? shown : shown.identifier) === identifier);
      if (at >= 0) device.tray.splice(at, 1);
    },
    addNotificationResponseReceivedListener: (onTap: (response: unknown) => void) => {
      device.tapNotification = (what: Tapped) => onTap((device.lastTap = tapOn(what)));
      return { remove: () => undefined };
    },
  });
});

// The native renderer. Animations driven by native scrolling ask it for a view
jest.mock('react-native/Libraries/ReactNative/RendererProxy', () => ({
  findNodeHandle: () => null,
  findHostInstance_DEPRECATED: () => null,
  dispatchCommand: () => undefined,
  unstable_batchedUpdates: (run: (arg: unknown) => void, arg: unknown) => run(arg),
}));

jest.mock('expo-font', () => ({ useFonts: () => [true, null] }));
jest.mock('@expo/vector-icons/Ionicons', () => Object.assign(() => null, { font: {} }));

jest.mock('react-native-keyboard-controller', () => require('react-native-keyboard-controller/jest'));

jest.mock('react-native-reanimated', () => {
  const mock = require('react-native-reanimated/mock');
  const { useState } = require('react');
  // The real one is the same object every time, and its mock a new one: whatever depends on it was drawn anew
  const useSharedValue = (first: unknown) => useState(() => mock.useSharedValue(first))[0];
  return new Proxy(mock, { get: (target, name) => (name === 'useSharedValue' ? useSharedValue : target[name]) });
});

jest.mock('react-native-maps', () => {
  const React = require('react');
  const { Pressable, View } = require('react-native');
  const MapView = React.forwardRef(({ children }: any, ref: any) => {
    React.useImperativeHandle(ref, () => ({ animateToRegion: () => undefined }));
    return <View testID="map">{children}</View>;
  });
  const Marker = ({ onPress, accessibilityLabel, title }: any) => (
    <Pressable accessibilityLabel={accessibilityLabel} {...{ title }} onPress={onPress} />
  );
  return { __esModule: true, default: MapView, Marker, PROVIDER_GOOGLE: 'google' };
});

/**
 * iOS shows one full-screen thing at a time. If Stripe's sheet is asked for
 * while the app's own modal is up or still sliding away, the modal gets stuck
 * and never opens again. That is how "Post a gig" once stopped responding
 * after a cancelled payment, so this Modal behaves the same way.
 */
const SLIDE_MS = 300;
// Android's back button, as React Native handles it there
jest.mock('react-native/Libraries/Utilities/BackHandler', () =>
  jest.requireActual('react-native/Libraries/Utilities/BackHandler.android.js'),
);
jest.mock('react-native/Libraries/NativeModules/specs/NativeDeviceEventManager', () => {
  const { device } = require('./device-state');
  return { __esModule: true, default: { invokeDefaultBackPressHandler: () => (device.exits += 1) } };
});

// The real Alert.js runs on an Android phone, so it keeps at most three buttons
jest.mock('react-native/Libraries/NativeModules/specs/NativeDialogManagerAndroid', () => {
  const constants = {
    buttonClicked: 'buttonClicked',
    dismissed: 'dismissed',
    buttonPositive: -1,
    buttonNegative: -2,
    buttonNeutral: -3,
  };
  const showAlert = (config: any, _: unknown, report: (action: string, key?: number) => void) => {
    // Android reports one ending for each dialog
    let ended = false;
    const onAction = (action: string, key?: number) => {
      if (ended) return;
      ended = true;
      report(action, key);
    };
    const button = (text: string | undefined, key: number) =>
      text === undefined ? [] : [{ text, onPress: () => onAction(constants.buttonClicked, key) }];
    // Alert.js loads this while running, outside the phone's copy of the app, so
    // phone.tsx says whose dialog it is
    const { dialogs, unreported } = (globalThis as any).showingOn;
    // One at a time: a new alert dismisses the one that is up (DialogModule.kt dismissExisting).
    // The phone's own dialogs are other windows and stay
    const up = dialogs.findIndex((d: any) => d.cancelable !== undefined);
    if (up >= 0) dialogs.splice(up, 1)[0].dismiss();
    const dialog = {
      dismiss: () => onAction(constants.dismissed),
      title: config.title,
      message: config.message || undefined,
      cancelable: config.cancelable,
      buttons: [
        ...button(config.buttonNeutral, constants.buttonNeutral),
        ...button(config.buttonNegative, constants.buttonNegative),
        ...button(config.buttonPositive, constants.buttonPositive),
      ],
    };
    dialogs.push(dialog);
    unreported.push(dialog);
  };
  return { __esModule: true, default: { getConstants: () => constants, showAlert } };
});
jest.mock('react-native/Libraries/Modal/Modal', () => {
  const React = require('react');
  const { device } = require('./device-state');
  const { View } = require('react-native');
  const Modal = ({ visible = true, onDismiss, onRequestClose, children }: any) => {
    const requestClose = React.useRef(onRequestClose);
    requestClose.current = onRequestClose;
    const wasVisible = React.useRef(false);
    const dismissed = React.useRef(onDismiss);
    dismissed.current = onDismiss;
    React.useEffect(() => {
      if (visible) {
        device.modalOnScreen = true;
        device.closeModal = () => requestClose.current?.();
      } else if (wasVisible.current) {
        setTimeout(() => {
          device.modalOnScreen = false;
          // onDismiss is iOS only
          if (device.os === 'ios') dismissed.current?.();
        }, SLIDE_MS);
      }
      wasVisible.current = visible;
    }, [visible]);
    // Leaving the screen takes an open modal with it
    React.useEffect(() => () => void (wasVisible.current && (device.modalOnScreen = false)), []);
    return visible && !device.modalStuck ? <View testID="modal">{children}</View> : null;
  };
  return { __esModule: true, default: Modal };
});

jest.mock('@stripe/stripe-react-native', () => {
  const { device } = require('./device-state');
  let clientSecret = '';
  let returnURL: string | undefined;
  let comeBack: (url: string) => boolean = () => false;
  return require('./slowly').slowly('stripe', {
    // iOS only; on Android the library always answers false (functions.ts)
    handleURLCallback: async (url: string) => device.os === 'ios' && comeBack(url),
    initStripe: async () => undefined,
    resetPaymentSheetCustomer: async () => {
      device.payerKnown = false;
      return null;
    },
    initPaymentSheet: async (options: { paymentIntentClientSecret: string; returnURL?: string }) => {
      // StripeSdkImpl+PaymentSheet.swift lets go of the sheet that is up, so nobody hears how it ends
      if (device.os === 'ios') device.closeSheet = undefined;
      returnURL = options.returnURL;
      clientSecret = options.paymentIntentClientSecret;
      return {};
    },
    presentPaymentSheet: async () => {
      if (device.modalOnScreen && device.os === 'ios') device.modalStuck = true;
      device.sheetsShown += 1;
      device.payerKnown = true;
      if (device.card === 'wait') {
        return new Promise((resolve) => {
          const end = (code: string, message: string) => () => {
            device.closeSheet = device.dropSheet = undefined;
            resolve({ error: { code, message } });
          };
          device.closeSheet = end('Canceled', 'Canceled');
          // PaymentSheetContract.kt, parseResult without a result
          if (device.os === 'android') device.dropSheet = end('Failed', 'Failed to retrieve a PaymentSheetResult.');
        });
      }
      if (device.card === 'cancel') return { error: { code: 'Canceled', message: 'Canceled' } };
      if (device.card === 'decline') {
        // Errors.swift and Errors.kt: both keep them apart, and only an iPhone's differ
        const words = 'Your card was declined.';
        return { error: { code: 'Failed', message: device.os === 'ios' ? 'card_declined: see the API docs' : words, localizedMessage: words } };
      }
      if (device.card === 'no connection') {
        // APIConnectionException.kt and STPError: the sheet fails to load and closes
        const message =
          device.os === 'ios'
            ? 'The Internet connection appears to be offline.'
            : 'IOException during API request to Stripe (https://api.stripe.com/v1/elements/sessions): Unable to resolve host "api.stripe.com": No address associated with hostname. Please check your internet connection and try again. If this problem persists, let us know at support@stripe.com.';
        return { error: { code: 'Failed', message, localizedMessage: message } };
      }
      if (device.card === 'redirect' && device.os === 'ios') {
        // The library closes its web page once the app hands it the returnURL
        return new Promise((resolve) => {
          comeBack = (url) => {
            if (url !== returnURL) return false;
            device.onPaid(clientSecret);
            resolve({});
            return true;
          };
          setTimeout(() => device.openedWith(returnURL!), 50);
        });
      }
      device.onPaid(clientSecret);
      return {};
    },
  });
});
