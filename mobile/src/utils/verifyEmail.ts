import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';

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
        await api.post('/auth/resend-verification').catch(() => {});
        navigation.navigate('VerifyEmail', { email });
      },
    },
  ]);
  return true;
}
