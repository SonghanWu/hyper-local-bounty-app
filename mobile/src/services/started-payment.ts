import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'started_payment';

interface StartedPayment {
  id: string;
  title: string;
  /** Set when their login expired: only they hear how it ended. */
  owner?: string;
}

/** The gig whose payment sheet is open. */
export const startedPayment = {
  keep: (id: string, title: string): Promise<void> =>
    AsyncStorage.setItem(KEY, JSON.stringify({ id, title })).catch(() => undefined),

  async read(): Promise<StartedPayment | null> {
    try {
      const started = JSON.parse((await AsyncStorage.getItem(KEY)) ?? 'null');
      return started?.id && started.title ? started : null;
    } catch {
      return null;
    }
  },

  /** Their login expired with the sheet open, where they can still pay. */
  async keepFor(owner: string): Promise<void> {
    const started = await this.read();
    if (started) await AsyncStorage.setItem(KEY, JSON.stringify({ ...started, owner })).catch(() => undefined);
  },

  forget: (): Promise<void> => AsyncStorage.removeItem(KEY).catch(() => undefined),
};
