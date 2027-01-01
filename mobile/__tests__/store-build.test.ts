/**
 * What goes into the store build: configuration, assets and packages.
 * The final permissions are in release-build.test.ts.
 */
import fs from 'fs';
import path from 'path';
const semver = require('semver');

const Jimp = require('jimp-compact');

const root = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const json = (file: string) => JSON.parse(read(file));

const sources = (dir: string): string[] =>
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sources(file);
    return /\.tsx?$/.test(file) ? [file] : [];
  });
const appFiles = ['App.tsx', 'index.ts', ...sources('src'), ...sources('config')];
const appCode = appFiles.map(read).join('\n');

const pkg = json('package.json');
const eas = json('eas.json');
const privacyPage = read('../website/privacy.html');

/** The app config as evaluated on the build machine with these variables. */
function configWith(env: Record<string, string | undefined>) {
  const before = { ...process.env };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    // app.config.js on top of app.json, as Expo does it
    return require('../app.config.js')({ config: json('app.json').expo });
  } finally {
    process.env = before;
  }
}
const config = configWith({
  GOOGLE_MAPS_ANDROID_API_KEY: 'made-up-maps-key',
  GOOGLE_SERVICES_JSON: './google-services.json',
});

const androidStoreBuild = { EAS_BUILD: 'true', EAS_BUILD_PROFILE: 'production', EAS_BUILD_PLATFORM: 'android' };

const image = (file: string) => Jimp.read(path.resolve(root, file));
/** PNG colour types 4 and 6 carry an alpha channel. */
const hasAlphaChannel = (file: string) => [4, 6].includes(fs.readFileSync(path.resolve(root, file))[25]);

describe('Addresses, keys and logs', () => {
  it('the app talks to the production server over https', () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    expect(require('../config/api.config').API_BASE_URL).toBe('https://api.pin-gig.com');
    log.mockRestore();
  });

  it('no Stripe or Google key is written into the app code (the server and the build machine supply them)', () => {
    expect(appCode).not.toMatch(/\b(pk|sk|rk)_(test|live)_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{30}/);
  });

  it('logs are silenced before any other module runs', () => {
    expect(read('index.ts').match(/^import .*$/m)![0]).toContain('./src/utils/quietRelease');
  });

  it('the maps key of the build machine reaches the Android app', () => {
    expect(config.android.config.googleMaps.apiKey).toBe('made-up-maps-key');
  });

  it('a phone set to Arabic does not turn the English screens around, and unfolding one does not start them over', async () => {
    expect(config.plugins).toContain('./plugins/android-manifest');
    const { mods } = require('../plugins/android-manifest')({ name: 'PinGig', slug: 'pingig' });
    const activity = {
      $: { 'android:name': '.MainActivity', 'android:configChanges': 'keyboard|screenSize' },
      'intent-filter': [{ action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }], category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }] }],
    };
    const application = { $: { 'android:name': '.MainApplication', 'android:supportsRtl': 'true' }, activity: [activity] };
    await mods.android.manifest({ modRequest: {}, modResults: { manifest: { application: [application] } } });
    expect(application.$['android:supportsRtl']).toBe('false');
    expect(activity.$['android:configChanges']).toBe('keyboard|screenSize|smallestScreenSize');
  });

  it('an Android store build without a maps key stops instead of shipping a map that crashes', () => {
    expect(() => configWith({ ...androidStoreBuild, GOOGLE_MAPS_ANDROID_API_KEY: undefined })).toThrow(/maps/i);
  });
});

describe('Notifications and links', () => {
  it('the Android app has the Firebase file without which it gets no push token', () => {
    expect(config.android.googleServicesFile).toBeTruthy();
    const without = { ...androidStoreBuild, GOOGLE_MAPS_ANDROID_API_KEY: 'k', GOOGLE_SERVICES_JSON: undefined };
    expect(() => configWith(without)).toThrow(/notification/);
    expect(configWith({ ...without, EAS_BUILD_PLATFORM: 'ios' }).android.googleServicesFile).toBeUndefined();
  });

  it('the Android notification icon is white on a transparent background', async () => {
    const plugin = config.plugins.find((p: any) => Array.isArray(p) && p[0] === 'expo-notifications');
    const { bitmap } = await image(plugin?.[1].icon ?? config.notification.icon);
    let transparent = 0;
    let coloured = 0;
    for (let i = 0; i < bitmap.data.length; i += 4) {
      const [r, g, b, a] = bitmap.data.subarray(i, i + 4);
      if (a < 10) transparent++;
      else if (Math.min(r, g, b) < 240) coloured++;
    }
    expect({ hasTransparency: transparent > 0, colouredPixels: coloured }).toEqual({ hasTransparency: true, colouredPixels: 0 });
  });

  it('the scheme Stripe returns to is the one the app registers', () => {
    expect(config.scheme).toBe('pingig');
    expect(appCode).toContain("urlScheme: 'pingig'");
    expect(appCode).toContain("returnURL: 'pingig://");
  });
});

describe('Store listing and versions', () => {
  it('the iOS icon is 1024 square without an alpha channel', async () => {
    const { bitmap } = await image(config.icon);
    expect([bitmap.width, bitmap.height, hasAlphaChannel(config.icon)]).toEqual([1024, 1024, false]);
  });

  it('the Android adaptive icon and the splash image are 1024 square', async () => {
    for (const file of [config.android.adaptiveIcon.foregroundImage, config.splash.image]) {
      const { bitmap } = await image(file);
      expect([file, bitmap.width, bitmap.height]).toEqual([file, 1024, 1024]);
    }
  });

  it('the app is an upright, light, phone app under its store identifiers', () => {
    expect(config).toMatchObject({
      orientation: 'portrait',
      userInterfaceStyle: 'light',
      ios: { bundleIdentifier: 'com.pingig.app', supportsTablet: false },
      android: { package: 'com.pingig.app' },
    });
    expect(semver.valid(config.version)).toBeTruthy();
  });

  it('store builds are release builds whose build number goes up by itself', () => {
    expect(eas.cli.appVersionSource).toBe('remote');
    expect(eas.build.production).toMatchObject({ autoIncrement: true, android: { buildType: 'app-bundle' } });
    expect(eas.build.production.developmentClient).toBeFalsy();
    expect(eas.build.production.distribution).not.toBe('internal');
  });

  it('an update finds what the version before stored under the same names', () => {
    for (const name of ['token', 'user', 'installed', 'push_token', 'push_token_logged_out', 'location_sharing_off', 'unfinished_gig', 'started_payment', 'unsent_messages', 'notifications_asked', 'new_gig_words', 'chat_drafts']) {
      expect(appCode).toContain(`'${name}'`);
    }
  });
});

describe('Privacy', () => {
  const manifest = config.ios.privacyManifests;

  it('the privacy manifest gives every API reason that the installed libraries give', () => {
    const declared: Record<string, string[]> = Object.fromEntries(
      manifest.NSPrivacyAccessedAPITypes.map((t: any) => [t.NSPrivacyAccessedAPIType, t.NSPrivacyAccessedAPITypeReasons]),
    );
    const missing: string[] = [];
    for (const name of Object.keys(pkg.dependencies).concat('expo-application', 'expo-file-system')) {
      const file = path.join(root, 'node_modules', name, name === 'react-native' ? 'React/Resources' : 'ios', 'PrivacyInfo.xcprivacy');
      if (!fs.existsSync(file)) continue;
      const xml = fs.readFileSync(file, 'utf8');
      // Each category is followed by its reasons, or the other way round
      for (const [dict] of xml.matchAll(/<dict>(?:(?!<dict>)[\s\S])*?NSPrivacyAccessedAPICategory(?:(?!<dict>)[\s\S])*?<\/dict>/g)) {
        const category = dict.match(/NSPrivacyAccessedAPICategory\w+/)![0];
        for (const [, reason] of dict.matchAll(/<string>([0-9A-F]{4}\.\d)<\/string>/g)) {
          if (!declared[category]?.includes(reason)) missing.push(`${name}: ${category} ${reason}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('the privacy manifest lists the data the app collects', () => {
    const listed = (manifest.NSPrivacyCollectedDataTypes ?? []).map((t: any) => t.NSPrivacyCollectedDataType);
    expect(listed).toEqual(
      expect.arrayContaining(
        // As answered in App Store Connect; change both together
        ['Name', 'EmailAddress', 'PhoneNumber', 'PaymentInfo', 'PreciseLocation', 'OtherUserContent', 'UserID', 'PurchaseHistory'].map(
          (type) => `NSPrivacyCollectedDataType${type}`,
        ),
      ),
    );
  });

  it('the privacy page says what the camera is used for', () => {
    expect(config.ios.infoPlist.NSCameraUsageDescription).toBeTruthy();
    expect(/camera/i.test(privacyPage)).toBe(true);
  });

  it('the privacy page speaks of location in use only and of push notifications', () => {
    expect(privacyPage).toMatch(/do not collect location in the background/i);
    expect(privacyPage).toMatch(/push notification/i);
    expect(config.ios.infoPlist.UIBackgroundModes).not.toContain('location');
  });
});

describe('Packages', () => {
  const installed = (name: string) => {
    const file = path.join(root, 'node_modules', name, 'package.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };

  it('every package the app imports is a dependency', () => {
    const imported = [...appCode.matchAll(/(?:from |require\(|^import )'([^.'][^']*)'/gm)].map(([, from]) =>
      from.split('/').slice(0, from.startsWith('@') ? 2 : 1).join('/'),
    );
    expect([...new Set(imported)].filter((name) => !pkg.dependencies[name])).toEqual([]);
  });

  it('native packages have the versions this Expo SDK was built with', () => {
    const bundled: Record<string, string> = json('node_modules/expo/bundledNativeModules.json');
    const excluded: string[] = pkg.expo.install.exclude;
    const wrong = Object.keys(pkg.dependencies)
      .filter((name) => bundled[name] && !excluded.includes(name))
      .filter((name) => !semver.satisfies(installed(name).version, bundled[name]));
    expect(wrong).toEqual([]);
  });

  it('every required peer dependency is installed in a fitting version', () => {
    const trouble = Object.keys(pkg.dependencies).flatMap((name) => {
      const { peerDependencies = {}, peerDependenciesMeta = {} } = installed(name);
      return Object.entries(peerDependencies as Record<string, string>)
        .filter(([peer, range]) => {
          const found = installed(peer);
          if (!found) return !(peerDependenciesMeta as any)[peer]?.optional;
          return range !== '*' && !semver.satisfies(found.version, range, { includePrerelease: true });
        })
        .map(([peer, range]) => `${name} needs ${peer} ${range}`);
    });
    expect(trouble).toEqual([]);
  });
});
