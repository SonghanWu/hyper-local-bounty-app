import { Alert } from 'react-native';

/** The login ended, which App.tsx already explains on the login screen. */
export const isLoginExpired = (error: any): boolean =>
  error?.response?.status === 401 && !!error.config?.headers?.Authorization;

/** The server may have done what was asked, although its answer never came. */
export const isAnswerLost = (error: any): boolean => !error?.response || error.response.status >= 502;

/** Say what went wrong, in the server's words if it answered. */
export function showError(title: string, error: any, fallback = 'Please try again.') {
  if (!isLoginExpired(error)) Alert.alert(title, inWords(error, fallback));
}

export function inWords(error: any, fallback = 'Please try again.'): string {
  const { status, data } = error?.response ?? {};
  // A crashed server only says "Internal server error"
  return (status !== 500 && data?.message) || fallback;
}
