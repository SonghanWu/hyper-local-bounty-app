// Dynamic Expo config.
//
// Keeps the Google Maps Android API key OUT of the committed app.json (this
// repo is public, and a hardcoded key trips GitHub secret scanning). The key
// is injected at config-evaluation time from an environment variable:
//   - Local builds (expo run / prebuild): mobile/.env.local (gitignored)
//   - EAS builds: an EAS environment variable / secret named the same
//
// Everything else still lives in app.json, which Expo passes in as `config`.
//
// GOOGLE_SERVICES_JSON is the path of Firebase's google-services.json, an EAS file
// variable. Without it, Android phones get no push notifications.
module.exports = ({ config }) => {
  const { EAS_BUILD_PLATFORM, EAS_BUILD_PROFILE, GOOGLE_MAPS_ANDROID_API_KEY, GOOGLE_SERVICES_JSON } = process.env;
  if (EAS_BUILD_PLATFORM === 'android' && EAS_BUILD_PROFILE === 'production' && !GOOGLE_MAPS_ANDROID_API_KEY) {
    throw new Error('GOOGLE_MAPS_ANDROID_API_KEY is not set: the app would crash when the map opens');
  }
  if (EAS_BUILD_PLATFORM === 'android' && EAS_BUILD_PROFILE === 'production' && !GOOGLE_SERVICES_JSON) {
    throw new Error('GOOGLE_SERVICES_JSON is not set: no notification would reach an Android phone');
  }
  return {
    ...config,
    android: {
      ...config.android,
      ...(GOOGLE_SERVICES_JSON && { googleServicesFile: GOOGLE_SERVICES_JSON }),
      config: {
        ...(config.android && config.android.config),
        googleMaps: { apiKey: GOOGLE_MAPS_ANDROID_API_KEY },
      },
    },
  };
};
