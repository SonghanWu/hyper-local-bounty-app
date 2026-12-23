import { execFileSync } from 'child_process';
import path from 'path';

/** What an app store build asks of a phone. Reads the final native settings, all libraries included. */
const mods = JSON.parse(
  execFileSync('npx', ['expo', 'config', '--type', 'introspect', '--json'], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, EXPO_OFFLINE: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
  }),
)._internal.modResults;
const manifest = mods.android.manifest.manifest;
const plist = mods.ios.infoPlist;

it('Android asks only for the internet, location while in use, notifications and vibration', () => {
  const asked = manifest['uses-permission']
    .filter(({ $ }: any) => $['tools:node'] !== 'remove')
    .map(({ $ }: any) => $['android:name'].replace('android.permission.', ''));
  expect(asked.sort()).toEqual(['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'INTERNET', 'POST_NOTIFICATIONS', 'VIBRATE']);
});

it.each(['SYSTEM_ALERT_WINDOW', 'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE'])("Android's template permission %s is taken out", (name) => {
  expect(manifest['uses-permission']).toContainEqual({ $: { 'android:name': `android.permission.${name}`, 'tools:node': 'remove' } });
});

it('Android does not copy the app data to a backup', () => {
  expect(manifest.application[0].$['android:allowBackup']).toBe('false');
});

it('iOS explains every permission in our words, and none needs the background', () => {
  const reasons = Object.entries(plist).filter(([key]) => key.endsWith('UsageDescription'));
  expect(reasons.map(([key]) => key).sort()).toEqual([
    'NSCameraUsageDescription',
    'NSLocationAlwaysAndWhenInUseUsageDescription',
    'NSLocationAlwaysUsageDescription',
    'NSLocationWhenInUseUsageDescription',
  ]);
  for (const [, reason] of reasons) expect(reason).toMatch(/^PinGig uses/);
  expect(plist.UIBackgroundModes).toEqual(['remote-notification']);
});

describe('Logs', () => {
  const original = { ...console };
  afterEach(() => {
    Object.assign(console, original);
    (globalThis as any).__DEV__ = true;
  });
  it.each([[true, 5], [false, 0]])('with __DEV__ %s, %d of 5 kinds are written', (dev, written) => {
    const write = jest.fn();
    for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) console[level] = write;
    (globalThis as any).__DEV__ = dev;
    jest.isolateModules(() => require('../src/utils/quietRelease'));
    for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) console[level]('secret');
    expect(write).toHaveBeenCalledTimes(written);
  });
});
