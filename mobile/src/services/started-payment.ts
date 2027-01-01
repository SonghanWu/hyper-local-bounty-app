import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'started_payment';

/** The gig whose payment sheet is open. */
export const startedPayment = {
  keep: (id: string, title: string): Promise<void> =>
    AsyncStorage.setItem(KEY, JSON.stringify({ id, title })).catch(() => undefined),

  async read(): Promise<{ id: string; title: string } | null> {
    try {
      const started = JSON.parse((await AsyncStorage.getItem(KEY)) ?? 'null');
      return started?.id && started.title ? started : null;
    } catch {
      return null;
    }
  },

  forget: (): Promise<void> => AsyncStorage.removeItem(KEY).catch(() => undefined),
};
