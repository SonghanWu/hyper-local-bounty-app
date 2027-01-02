import { useCallback, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import notificationService from '../services/notification.service';
import websocketService from '../services/websocket.service';

/** One may be stuck on a connection that is gone. More would only make a slow network slower. */
const MAX_AT_ONCE = 2;
/** After a load that failed, and twice as long after each further one. */
const RETRY_MS = 5000;
const LONGEST_RETRY_MS = 60_000;

/**
 * Runs `load` each time this screen opens and, while it is open, when the app
 * comes back, a gig changes, one opens nearby or the connection returns. The last three happen
 * without the person doing anything, so `load` is told to be quiet about them.
 * Loads that would be too many at once become a single one afterwards. One that
 * answers `false` failed for now, and is repeated quietly until it works.
 */
export function useReload(load: (quietly?: boolean) => Promise<unknown>) {
  const failures = useRef(0);
  const loads = useRef({ load, running: 0, isWaiting: false, quietly: true, next: () => {} });
  useFocusEffect(
    useCallback(() => {
      if (loads.current.load !== load) loads.current = { load, running: 0, isWaiting: false, quietly: true, next: () => {} };
      const mine = loads.current;
      let hasLeft = false;
      let again: ReturnType<typeof setTimeout> | undefined;
      const run = async (quietly = false) => {
        if (mine.running >= MAX_AT_ONCE) {
          mine.isWaiting = true;
          mine.quietly &&= quietly;
          return;
        }
        mine.running += 1;
        try {
          const isDone = ![await load(quietly)].flat().includes(false);
          failures.current = isDone ? 0 : failures.current + 1;
          clearTimeout(again);
          // Coming back loads anyway
          if (!isDone && !hasLeft && AppState.currentState !== 'background') {
            again = setTimeout(() => run(true), Math.min(RETRY_MS * 2 ** (failures.current - 1), LONGEST_RETRY_MS));
          }
        } finally {
          mine.running -= 1;
          mine.next();
        }
      };
      mine.next = () => {
        if (!mine.isWaiting) return;
        const { quietly } = mine;
        Object.assign(mine, { isWaiting: false, quietly: true });
        run(quietly);
      };
      run();
      const handleNews = () => run(true);
      websocketService.on('order_accepted', handleNews);
      websocketService.on('connect', handleNews);
      // Told by a push only, and the list or the wallet should have what it tells of
      const pushes = notificationService.addNotificationReceivedListener(({ request }) => {
        if (/^(NEW_ORDER|PAYOUT)/.test(String(request.content.data?.type))) handleNews();
      });
      const appState = AppState.addEventListener('change', (state) => {
        if (state === 'active') run();
        else if (state === 'background') clearTimeout(again);
      });
      return () => {
        hasLeft = true;
        clearTimeout(again);
        Object.assign(mine, { isWaiting: false, quietly: true, next: () => {} });
        websocketService.off('order_accepted', handleNews);
        websocketService.off('connect', handleNews);
        pushes.remove();
        appState.remove();
      };
    }, [load]),
  );
}
