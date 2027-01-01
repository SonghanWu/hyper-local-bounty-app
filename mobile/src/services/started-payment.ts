import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from './api';
import { currentLogin } from './login';

const KEY = 'started_payment';

/**
 * The gig whose payment sheet is open. A phone short of memory can close the app
 * while they are over at their bank: the sheet is gone then, and so is whoever
 * waited for it, so the next start tells them how it ended.
 */
export const startedPayment = {
  keep: (id: string, title: string): Promise<void> =>
    AsyncStorage.setItem(KEY, JSON.stringify({ id, title })).catch(() => undefined),

  forget: (): Promise<void> => AsyncStorage.removeItem(KEY),

  async tell(): Promise<void> {
    const login = currentLogin();
    try {
      const started = JSON.parse((await AsyncStorage.getItem(KEY)) ?? 'null');
      if (!started?.id) return;
      const { order } = (await api.get(`/orders/${started.id}`)).data;
      if (login !== currentLogin()) return;
      await this.forget();
      if (order.status !== 'PENDING') return;
      if (order.paymentStatus === 'REQUIRES_PAYMENT') {
        Alert.alert(
          'Payment needed',
          `"${started.title}" is saved but hidden until you pay. Open it from My gigs to finish paying.`,
        );
      } else {
        Alert.alert('Gig posted', `Payment received for "${started.title}". Helpers nearby can see it now.`);
      }
    } catch {
      // Offline: the next start asks again
    }
  },
};
