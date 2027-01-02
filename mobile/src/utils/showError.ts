import { Alert } from 'react-native';

/** The login ended, which App.tsx already explains on the login screen. */
export const isLoginExpired = (error: any): boolean =>
  error?.response?.status === 401 && !!error.config?.headers?.Authorization;

/** The server may have done what was asked, although its answer never came. */
export const isAnswerLost = (error: any): boolean => !error?.response || error.response.status >= 502;

/** No signal, or trouble at the server: the same question may well be answered in a moment. */
export const mayPass = (error: any): boolean => !error?.response || error.response.status >= 500;

/** Say what went wrong, in the server's words if it answered. */
export function showError(title: string, error: any, fallback?: string) {
  if (!isLoginExpired(error)) Alert.alert(title, inWords(error, fallback));
}

export function inWords(error: any, fallback?: string): string {
  const { status, data } = error?.response ?? {};
  // A crashed server only says "Internal server error"
  const said = status !== 500 && [data?.message].flat()[0];
  if (said) return said;
  if (fallback) return fallback;
  if (!error?.isAxiosError) return 'Please try again.';
  // Only without any answer can it be the connection
  return status
    ? 'PinGig has a problem right now. Please try again in a few minutes.'
    : "Can't reach PinGig. Check your connection and try again.";
}
