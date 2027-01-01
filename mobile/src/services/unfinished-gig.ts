import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'unfinished_gig';

/** A gig on its way to the server. Sent again with the same id, it is posted once. */
export interface UnfinishedGig {
  id: string;
  /** What was typed. */
  content: string;
  startedAt: number;
  /** The server may have it, although its answer never came. */
  mayHaveArrived?: boolean;
  /** Set when their login expired: only they get it back. */
  owner?: string;
}

/** On the phone too, because the app can be closed before the answer comes. */
export const unfinishedGig = {
  async keep(gig: UnfinishedGig): Promise<void> {
    await AsyncStorage.setItem(KEY, JSON.stringify(gig)).catch(() => undefined);
  },

  /** From before the app was closed, so nobody knows whether it arrived. */
  async read(): Promise<UnfinishedGig | null> {
    try {
      const gig = JSON.parse((await AsyncStorage.getItem(KEY)) ?? 'null');
      return gig?.id && gig.content ? { ...gig, mayHaveArrived: true } : null;
    } catch {
      return null;
    }
  },

  async keepFor(owner: string): Promise<void> {
    const gig = await this.read();
    if (gig) await this.keep({ ...gig, owner });
  },

  async forget(): Promise<void> {
    await AsyncStorage.removeItem(KEY);
  },
};
