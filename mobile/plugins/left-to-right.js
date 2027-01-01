const { withAndroidManifest } = require('expo/config-plugins');

/**
 * The app is in English only. On an Android phone set to Arabic, Hebrew or Persian, React Native
 * would swap every `left` and `right`, which tears the loading scene apart and turns the arrows
 * around. An iPhone asks which languages the app has, so there it stays as it is.
 */
module.exports = (config) =>
  withAndroidManifest(config, (c) => {
    c.modResults.manifest.application[0].$['android:supportsRtl'] = 'false';
    return c;
  });
