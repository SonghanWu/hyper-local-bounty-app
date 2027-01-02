import { mistakes } from './device';
import type { Phone } from './phone';

export type { Phone };
export { Network } from './network';
export { ServerTrouble } from './server-trouble';
export { database, mailedCode, mailsTo, pushedTo, sentToHelper, stripeEvent } from './backend';

const phones: Phone[] = [];
afterEach(async () => {
  for (const phone of phones.splice(0)) await phone.closeApp();
  expect(mistakes.splice(0)).toEqual([]);
});

let handingOut = false;
jest.doMock('react', () => {
  // A second React would make the app fail in odd ways, so say what happened
  if (!handingOut) throw new Error('Part of the app was loaded outside the phone it belongs to');
  return jest.requireActual('react');
});

/**
 * Give someone a phone of their own: a separate copy of the app and its state.
 * It reaches the backend directly, or through a Network that can fail.
 */
export function phoneFor(owner: string, network?: { url: string }, os: 'ios' | 'android' = process.env.FLOW_OS === 'android' ? 'android' : 'ios'): Phone {
  let phone: Phone;
  process.env.PHONE_URL = network?.url ?? process.env.FLOW_URL;
  handingOut = true;
  jest.isolateModules(() => {
    const reactNative = require('react-native');
    loadNow(reactNative);
    loadNow(reactNative.Animated);
    if (process.env.FLOW_NET === 'phone') {
      // What the network library finds on a phone, and looks for as it loads
      const { default: XMLHttpRequest } = require('react-native/Libraries/Network/XMLHttpRequest');
      const { default: WebSocket } = require('react-native/Libraries/WebSocket/WebSocket');
      Object.assign(globalThis, { XMLHttpRequest, WebSocket });
      Object.defineProperty(globalThis, 'navigator', { value: { product: 'ReactNative' }, configurable: true });
    }
    // An address of its own, since the server counts some requests per address
    const address = ['10', ...[0, 0, 0].map(() => Math.floor(Math.random() * 256))].join('.');
    require('axios').defaults.headers.common['X-Forwarded-For'] = address;
    // Before the app loads: some of it looks at the platform right away
    if (os === 'android') becomeAndroid(reactNative.Platform);
    require('./device-state').device.os = os;
    phone = new (require('./phone').Phone)(owner);
  });
  handingOut = false;
  phones.push(phone!);
  return phone!;
}

function becomeAndroid(platform: object) {
  Object.defineProperties(platform, {
    OS: { value: 'android' },
    select: {
      value: (choices: Record<string, unknown>) =>
        'android' in choices ? choices.android : 'native' in choices ? choices.native : choices.default,
    },
  });
}

/** React Native looks its parts up on every use, which would be outside this copy. */
function loadNow(library: Record<string, unknown>) {
  for (const part of Object.keys(library)) {
    try {
      Object.defineProperty(library, part, { value: library[part] });
    } catch {
      // Needs native code that Jest doesn't have, so the app can't be using it here
    }
  }
}
