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

// The app logs every request and refusal; a failing step prints the screen instead
for (const level of ['log', 'warn', 'error'] as const) console[level] = () => undefined;

export interface Dialog {
  title: string;
  message?: string;
  buttons: Array<{ text?: string; onPress?: () => unknown }>;
  /** Android only: may it be dismissed with the back button or a tap outside? */
  cancelable?: boolean;
}

/** The gig a notification is about, or all of its data. */
export type Tapped = string | Record<string, unknown>;

export interface DeviceState {
  os: 'ios' | 'android';
  /** Android stops asking after a second refusal. */
  locationCanAskAgain: boolean;
  /** The phone's location switch. */
  locationOn: boolean;
  /** Apps following the phone as it moves. */
  watchers: Set<(position: unknown) => void>;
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
  /** How long a fresh GPS fix takes. Indoors, often several seconds. */
  gpsMs: number;
  /** The same for a rough position, which Wi-Fi can give sooner. Null: no sooner. */
  roughMs: number | null;
  /** Where the system last saw this phone, if it remembers. */
  lastKnown: { latitude: number; longitude: number } | null;
  /** What the person does on Stripe's sheet. */
  /** 'wait': the sheet stays open, untouched. */
  card: 'pay' | 'cancel' | 'decline' | 'wait';
  /** Dialogs on screen, newest last. */
  dialogs: Dialog[];
  openedLinks: string[];
  /** Payment sheets shown so far. */
  sheetsShown: number;
  /** One of the app's own modals is on screen, or still sliding away. */
  modalOnScreen: boolean;
  /** iOS gave up on the app's modals; see the Modal mock below. */
  modalStuck: boolean;
  notificationsAllowed: boolean;
  /** Where pushes reach this phone. Null is a simulator, which gets none. */
  pushToken: string | null;
  /** Expo hands the token out only once this resolves, as on a slow network. */
  pushTokenHeld: Promise<void> | null;
  /** The gig of the notification whose tap started the app. */
  startedFrom: Tapped | null;
  /** Tap a notification while the app is running. */
  tapNotification: (what: Tapped) => void;
  /** Whether a notification that arrives while the app is on screen is shown. */
  showsNotification: (data: object) => Promise<boolean>;
  /** The Keychain's entries, and the app's AsyncStorage (its methods are jest.fn). */
  keychain: Map<string, string>;
  storage: any;
  /** This many reads of the Keychain fail, as while the phone is locked. */
  keychainFailures: number;
  /** Stripe's id of the newest payment. */
  lastPayment: string;
  /** Stripe's side of a payment. Set by phone.tsx. */
  onPaid: (clientSecret: string) => void;
}

jest.mock('./device-state', () => ({
  device: {
    os: 'ios',
    locationCanAskAgain: true,
    locationOn: true,
    watchers: new Set(),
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
    dialogs: [],
    openedLinks: [],
    sheetsShown: 0,
    modalOnScreen: false,
    modalStuck: false,
    notificationsAllowed: true,
    pushToken: null,
    pushTokenHeld: null,
    startedFrom: null,
    tapNotification: () => undefined,
    showsNotification: async () => true,
    keychain: new Map(),
    storage: null,
    keychainFailures: 0,
    lastPayment: '',
    onPaid: () => undefined,
  },
}));

jest.mock('../../config/api.config', () => {
  const url = process.env.PHONE_URL;
  if (!url?.startsWith('http://localhost:')) throw new Error('These tests only run against a local backend');
  return { API_BASE_URL: url };
});

jest.mock('expo-secure-store', () => {
  const { device } = require('./device-state');
  const store: Map<string, string> = device.keychain;
  return {
    getItemAsync: async (key: string) => {
      if (device.keychainFailures > 0 && device.keychainFailures--) {
        throw new Error('User interaction is not allowed');
      }
      return store.get(key) ?? null;
    },
    setItemAsync: async (key: string, value: string) => void store.set(key, value),
    deleteItemAsync: async (key: string) => void store.delete(key),
  };
});

jest.mock('@react-native-async-storage/async-storage', () => {
  const storage = require('@react-native-async-storage/async-storage/jest/async-storage-mock');
  require('./device-state').device.storage = storage;
  return storage;
});

jest.mock('expo-location', () => {
  const { device } = require('./device-state');
  const position = () => ({ coords: { ...device.location, accuracy: device.accuracy }, timestamp: Date.now() });
  const fix = async ({ accuracy }: { accuracy?: number } = {}) => {
    if (!device.locationOn) throw new Error('Location services are turned off');
    // As iOS: without permission there is no position to be had
    if (!device.locationAllowed) throw new Error('Location permission is not granted');
    const ms = accuracy === 3 ? (device.roughMs ?? device.gpsMs) : device.gpsMs;
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
    return position();
  };
  return {
    Accuracy: { Balanced: 3, High: 4 },
    requestForegroundPermissionsAsync: async () => ({
      status: device.locationAllowed ? 'granted' : 'denied',
      granted: device.locationAllowed,
      canAskAgain: device.locationAllowed || device.locationCanAskAgain,
    }),
    getForegroundPermissionsAsync: async () => ({
      status: device.locationAllowed ? 'granted' : 'denied',
    }),
    getCurrentPositionAsync: fix,
    getLastKnownPositionAsync: async () =>
      device.locationOn &&
      device.locationAllowed &&
      // The app asks for nothing vaguer than 500 m
      device.accuracy <= 500 &&
      device.lastKnown && { coords: { ...device.lastKnown, accuracy: 20 }, timestamp: Date.now() - 60_000 },
    watchPositionAsync: async (_: unknown, onLocation: (p: unknown) => void) => {
      if (device.locationOn && device.locationAllowed) onLocation(position());
      device.watchers.add(onLocation);
      return { remove: () => void device.watchers.delete(onLocation) };
    },
  };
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
  const permission = async () => ({ status: device.notificationsAllowed ? 'granted' : 'denied' });
  let taps = 0;
  const tapOn = (what: string | object) => ({
    notification: { request: { identifier: `tap-${++taps}`, content: { data: typeof what === 'string' ? { orderId: what } : what } } },
  });
  return {
    setNotificationHandler: ({ handleNotification }: any) => {
      device.showsNotification = async (data: object) =>
        (await handleNotification({ request: { content: { data } } })).shouldShowBanner;
    },
    getPermissionsAsync: permission,
    requestPermissionsAsync: permission,
    getExpoPushTokenAsync: async () => {
      await device.pushTokenHeld;
      return { data: device.pushToken };
    },
    scheduleNotificationAsync: async ({ content }: any) => (device.notified.push(content), 'id'),
    AndroidImportance: { MAX: 5 },
    setNotificationChannelAsync: async (id: string) => void device.channels.push(id),
    getLastNotificationResponse: () => (device.startedFrom ? tapOn(device.startedFrom) : null),
    addNotificationReceivedListener: () => ({ remove: () => undefined }),
    addNotificationResponseReceivedListener: (onTap: (response: unknown) => void) => {
      device.tapNotification = (what: Tapped) => onTap(tapOn(what));
      return { remove: () => undefined };
    },
  };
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

jest.mock('react-native-reanimated', () => require('react-native-reanimated/mock'));

jest.mock('react-native-maps', () => {
  const React = require('react');
  const { Pressable, View } = require('react-native');
  const MapView = React.forwardRef(({ children }: any, ref: any) => {
    React.useImperativeHandle(ref, () => ({ animateToRegion: () => undefined }));
    return <View testID="map">{children}</View>;
  });
  const Marker = ({ onPress }: any) => <Pressable accessibilityLabel="Map pin" onPress={onPress} />;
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
  const showAlert = (config: any, _: unknown, onAction: (action: string, key?: number) => void) => {
    const button = (text: string | undefined, key: number) =>
      text === undefined ? [] : [{ text, onPress: () => onAction(constants.buttonClicked, key) }];
    // Alert.js loads this while running, outside the phone's copy of the app, so
    // phone.tsx says whose dialog it is
    (globalThis as any).showingOn.dialogs.push({
      title: config.title,
      message: config.message || undefined,
      cancelable: config.cancelable,
      buttons: [
        ...button(config.buttonNeutral, constants.buttonNeutral),
        ...button(config.buttonNegative, constants.buttonNegative),
        ...button(config.buttonPositive, constants.buttonPositive),
      ],
    });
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
  return {
    initStripe: async () => undefined,
    initPaymentSheet: async (options: { paymentIntentClientSecret: string }) => {
      clientSecret = options.paymentIntentClientSecret;
      return {};
    },
    presentPaymentSheet: async () => {
      if (device.modalOnScreen && device.os === 'ios') device.modalStuck = true;
      device.sheetsShown += 1;
      if (device.card === 'wait') return new Promise(() => undefined);
      if (device.card === 'cancel') return { error: { code: 'Canceled', message: 'Canceled' } };
      if (device.card === 'decline') {
        return { error: { code: 'Failed', message: 'Your card was declined.' } };
      }
      device.onPaid(clientSecret);
      return {};
    },
  };
});
