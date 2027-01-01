const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

module.exports = (config) =>
  withAndroidManifest(config, (c) => {
    // The app is in English only. On a phone set to Arabic, Hebrew or Persian, React Native would
    // swap every `left` and `right`, which tears the loading scene apart and turns the arrows
    // around. An iPhone asks which languages the app has, so there it stays as it is
    c.modResults.manifest.application[0].$['android:supportsRtl'] = 'false';
    // As in React Native's own template. Without it, unfolding a phone starts every screen over
    const { $: activity } = AndroidConfig.Manifest.getMainActivityOrThrow(c.modResults);
    const handled = (activity['android:configChanges'] || '').split('|').filter(Boolean);
    activity['android:configChanges'] = [...new Set([...handled, 'smallestScreenSize'])].join('|');
    return c;
  });
