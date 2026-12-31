import { Alert } from 'react-native';
import { me } from '../services/me';
import api from '../services/api';
import { showError } from './showError';
import { Elsewhere, leadBack } from './elsewhere';

interface Navigation {
  navigate(screen: 'VerifyEmail', params: { email: string; codeSent: boolean }): void;
}

/**
 * Refused because one was mailed less than a minute ago, so that one still works.
 * The other refusal, too many mails today, says nothing about a code that does.
 */
export const justSentOne = (error: any): boolean =>
  error.response?.status === 429 && /wait a minute/.test(error.response.data?.message);

/**
 * If the server refused because the email isn't verified, offer the code
 * screen (people can skip it at sign-up). Returns false for other errors.
 */
export function handleEmailNotVerified(
  error: any,
  navigation: Navigation,
  elsewhere?: Elsewhere,
  // What is true of the gig they have left
  words = { message: 'you can accept it once your email address is verified.', button: 'Open gig' },
): boolean {
  if (error.response?.data?.error !== 'EMAIL_NOT_VERIFIED') return false;
  if (elsewhere) {
    const { message, buttons } = leadBack(elsewhere, words.message, words.button);
    Alert.alert('Verify your email first', message, buttons);
    return true;
  }
  Alert.alert('Verify your email first', "We'll send a 6-digit code to your email address.", [
    { text: 'Not now', style: 'cancel' },
    {
      text: 'Send code',
      onPress: async () => {
        const email = await me().then((user) => user.email, () => undefined) ?? 'your email';
        let codeSent = true;
        try {
          await api.post('/auth/resend-verification');
        } catch (failure: any) {
          const { status, data } = failure.response ?? {};
          if (data?.message === 'Email is already verified') {
            Alert.alert('Email verified', 'Your email is verified already. Please try again.');
            return;
          }
          if (!(status < 500)) return showError('Could not send a code', failure);
          codeSent = justSentOne(failure);
        }
        navigation.navigate('VerifyEmail', { email, codeSent });
      },
    },
  ]);
  return true;
}
