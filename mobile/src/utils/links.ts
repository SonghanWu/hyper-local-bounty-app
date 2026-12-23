import { Alert, Linking, Platform } from 'react-native';

const SITE = 'https://pin-gig.com';

export const TERMS_URL = `${SITE}/terms`;
export const PRIVACY_URL = `${SITE}/privacy`;
export const SUPPORT_URL = `${SITE}/support`;

export function openLink(url: string) {
  Linking.openURL(url).catch(() => Alert.alert('Could not open the link', url));
}

/** Show a task's location in the phone's maps app. */
export function openInMaps(latitude: number, longitude: number) {
  const point = `${latitude},${longitude}`;
  openLink(
    Platform.OS === 'ios'
      ? `https://maps.apple.com/?daddr=${point}`
      : `https://www.google.com/maps/dir/?api=1&destination=${point}`,
  );
}
