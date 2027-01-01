import AsyncStorage from '@react-native-async-storage/async-storage';
import { me } from './me';

/**
 * What someone is typing, also on the phone, which may close the app while they
 * are in another one. `now`: what there is to keep, and whose it is if not of
 * whoever is logged in.
 */
export function keptOnPhone<T>(key: string, now: () => { of: T; owner?: string } | null) {
  let isSaving = false;
  let isOld = false;
  let isRead = false;
  return {
    /** At most one write at a time, and always the newest. */
    async save(): Promise<void> {
      isOld = true;
      if (isSaving) return;
      isSaving = true;
      try {
        while (isOld) {
          isOld = false;
          const kept = now();
          const owner = kept?.owner ?? (kept && (await me(false))?.id);
          // Logged out or changed meanwhile
          if (isOld) continue;
          if (kept && owner) await AsyncStorage.setItem(key, JSON.stringify({ owner, of: kept.of }));
          else await AsyncStorage.removeItem(key);
        }
      } catch (error) {
        console.warn('Could not save what was typed:', error);
        // Rather nothing than something older, which may have been sent since
        await AsyncStorage.removeItem(key).catch(() => undefined);
      } finally {
        isSaving = false;
      }
    },
    /** From before the app was closed, once, if it is theirs. It may be damaged. */
    async read(): Promise<Partial<T> | null> {
      if (isRead) return null;
      isRead = true;
      try {
        const { owner, of } = JSON.parse((await AsyncStorage.getItem(key)) ?? 'null') ?? {};
        const who = (await me(false))?.id;
        if (owner && owner === who && of && typeof of === 'object') return of;
        if (owner && who) await AsyncStorage.removeItem(key);
      } catch (error) {
        console.warn('Could not read what was typed:', error);
      }
      return null;
    },
    /** As when the app starts. */
    reset(): void {
      isRead = false;
    },
  };
}
