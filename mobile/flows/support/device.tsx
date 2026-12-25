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
}

export interface DeviceState {
  location: { latitude: number; longitude: number };
  locationAllowed: boolean;
  /** How long a fresh GPS fix takes. Indoors, often several seconds. */
  gpsMs: number;
  /** Where the system last saw this phone, if it remembers. */
  lastKnown: { latitude: number; longitude: number } | null;
  /** What the person does on Stripe's sheet. */
  card: 'pay' | 'cancel' | 'decline';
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
  /** The gig of the notification whose tap started the app. */
  startedFrom: string | null;
  /** Tap a notification while the app is running. */
  tapNotification: (orderId: string) => void;
  /** Stripe's id of the newest payment. */
  lastPayment: string;
  /** Stripe's side of a payment. Set by phone.tsx. */
  onPaid: (clientSecret: string) => void;
}

jest.mock('./device-state', () => ({
  device: {
    location: { latitude: 0, longitude: 0 },
    locationAllowed: true,
    gpsMs: 0,
    lastKnown: null,
    card: 'pay',
    dialogs: [],
    openedLinks: [],
    sheetsShown: 0,
    modalOnScreen: false,
    modalStuck: false,
    notificationsAllowed: true,
    startedFrom: null,
    tapNotification: () => undefined,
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
  const store = new Map<string, string>();
  return {
    getItemAsync: async (key: string) => store.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => void store.set(key, value),
    deleteItemAsync: async (key: string) => void store.delete(key),
  };
});

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

jest.mock('expo-location', () => {
  const { device } = require('./device-state');
  const position = () => ({ coords: { ...device.location, accuracy: 5 }, timestamp: Date.now() });
  const fix = async () => {
    if (device.gpsMs) await new Promise((resolve) => setTimeout(resolve, device.gpsMs));
    return position();
  };
  return {
    Accuracy: { Balanced: 3, High: 4 },
    requestForegroundPermissionsAsync: async () => ({
      status: device.locationAllowed ? 'granted' : 'denied',
    }),
    getCurrentPositionAsync: fix,
    getLastKnownPositionAsync: async () =>
      device.lastKnown && { coords: { ...device.lastKnown, accuracy: 20 }, timestamp: Date.now() - 60_000 },
    watchPositionAsync: async (_: unknown, onLocation: (p: unknown) => void) => {
      onLocation(position());
      return { remove: () => undefined };
    },
  };
});

jest.mock('expo-device', () => ({ isDevice: false }));
jest.mock('expo-notifications', () => {
  const { device } = require('./device-state');
  const permission = async () => ({ status: device.notificationsAllowed ? 'granted' : 'denied' });
  let taps = 0;
  const tapOn = (orderId: string) => ({
    notification: { request: { identifier: `tap-${++taps}`, content: { data: { orderId } } } },
  });
  return {
    setNotificationHandler: () => undefined,
    getPermissionsAsync: permission,
    requestPermissionsAsync: permission,
    scheduleNotificationAsync: async () => 'id',
    getLastNotificationResponse: () => (device.startedFrom ? tapOn(device.startedFrom) : null),
    addNotificationReceivedListener: () => ({ remove: () => undefined }),
    addNotificationResponseReceivedListener: (onTap: (response: unknown) => void) => {
      device.tapNotification = (orderId: string) => onTap(tapOn(orderId));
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
jest.mock('react-native/Libraries/Modal/Modal', () => {
  const React = require('react');
  const { device } = require('./device-state');
  const { View } = require('react-native');
  const Modal = ({ visible = true, onDismiss, children }: any) => {
    const wasVisible = React.useRef(false);
    const dismissed = React.useRef(onDismiss);
    dismissed.current = onDismiss;
    React.useEffect(() => {
      if (visible) {
        device.modalOnScreen = true;
      } else if (wasVisible.current) {
        setTimeout(() => {
          device.modalOnScreen = false;
          dismissed.current?.();
        }, SLIDE_MS);
      }
      wasVisible.current = visible;
    }, [visible]);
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
      if (device.modalOnScreen) device.modalStuck = true;
      device.sheetsShown += 1;
      if (device.card === 'cancel') return { error: { code: 'Canceled', message: 'Canceled' } };
      if (device.card === 'decline') {
        return { error: { code: 'Failed', message: 'Your card was declined.' } };
      }
      device.onPaid(clientSecret);
      return {};
    },
  };
});
