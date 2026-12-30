import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';
import { showError } from './showError';

interface Navigation {
  navigate(screen: 'VerifyEmail', params: { email: string }): void;
}

/**
 * If the server refused because the email isn't verified, offer the code
 * screen (people can skip it at sign-up). Returns false for other errors.
 */
export function handleEmailNotVerified(error: any, navigation: Navigation): boolean {
  if (error.response?.data?.error !== 'EMAIL_NOT_VERIFIED') return false;
  Alert.alert('Verify your email first', "We'll send a 6-digit code to your email address.", [
    { text: 'Not now', style: 'cancel' },
    {
      text: 'Send code',
      onPress: async () => {
        const stored = await AsyncStorage.getItem('user');
        const email = stored ? JSON.parse(stored).email : 'your email';
        // A code sent less than a minute ago is still valid, so ignore the cooldown error
        try {
          await api.post('/auth/resend-verification');
        } catch (failure: any) {
          const { status, data } = failure.response ?? {};
          if (data?.message === 'Email is already verified') {
            Alert.alert('Email verified', 'Your email is verified already. Please try again.');
            return;
          }
          if (!(status < 500)) return showError('Could not send a code', failure);
        }
        navigation.navigate('VerifyEmail', { email });
      },
    },
  ]);
  return true;
}
