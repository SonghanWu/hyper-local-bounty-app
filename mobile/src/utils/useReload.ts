import { useCallback } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import websocketService from '../services/websocket.service';

/**
 * Runs `load` each time this screen opens and, while it is open, when the app
 * comes back, a gig changes or the connection returns. The last two happen
 * without the person doing anything, so `load` is told to be quiet about them.
 */
export function useReload(load: (quietly?: boolean) => unknown) {
  useFocusEffect(
    useCallback(() => {
      load();
      const handleNews = () => load(true);
      websocketService.on('order_accepted', handleNews);
      websocketService.on('connect', handleNews);
      const appState = AppState.addEventListener('change', (state) => {
        if (state === 'active') load();
      });
      return () => {
        websocketService.off('order_accepted', handleNews);
        websocketService.off('connect', handleNews);
        appState.remove();
      };
    }, [load]),
  );
}
