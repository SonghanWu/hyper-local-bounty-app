import { useCallback } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

/** Runs `load` each time this screen opens, and when the app comes back while it is open. */
export function useReload(load: () => unknown) {
  useFocusEffect(
    useCallback(() => {
      load();
      const appState = AppState.addEventListener('change', (state) => {
        if (state === 'active') load();
      });
      return () => appState.remove();
    }, [load]),
  );
}
