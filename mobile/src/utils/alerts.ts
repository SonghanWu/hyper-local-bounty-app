import { Alert, AppState, Platform } from 'react-native';

// Android has room for one dialog: a new Alert.alert removes the one on screen,
// with its question or the only copy of someone's words. So they take turns here.
// iPhones stack them by themselves, but lose one raised while the app is not on screen.

/** The first button of news that leads back to what it is about. */
export const LATER = { text: 'Not now', style: 'cancel' as const };

type Args = Parameters<typeof Alert.alert>;

/** What the alert is about, and whether it has to be read even when there is newer. */
type About = { key?: string; lasting?: boolean };
type Item = About & { args: Args };

let show: typeof Alert.alert | undefined;
let open: Item | null = null;
let waiting: Item[] = [];
/** Goes up when a login ends: what waits then is not put back. */
let logins = 0;
/** iPhone: warnings not yet put away */
const up = new Set<string>();

function display(item: Item) {
  const [title, message, buttons, options] = item.args;
  // Android's back button says no to a question. News stays until it is put away
  const no = buttons?.find((button) => button.style === 'cancel' && button !== LATER);
  const shown = (open = { ...item });
  const answered = (then?: () => unknown) => {
    // From a copy that was shown again since
    if (open !== shown) return;
    const older = waiting;
    const login = logins;
    waiting = [];
    try {
      then?.();
    } finally {
      // What the button itself opened comes first: the next page of a question
      if (login === logins) waiting.push(...older);
      open = null;
      const next = waiting.shift();
      if (next) display(next);
    }
  };
  show!.call(
    Alert,
    title,
    message,
    (buttons?.length ? buttons : [{ text: 'OK' }]).map((button) => ({
      ...button,
      onPress: () => answered(button.onPress),
    })),
    { cancelable: !!no, ...options, onDismiss: () => answered(options?.onDismiss ?? no?.onPress) },
  );
}

/** iPhone: what was raised in the background waits until they are back. */
let unseen: Args[] = [];
let raise: typeof Alert.alert | undefined;
function alertsOnScreen() {
  if (!raise) {
    raise = Alert.alert;
    Alert.alert = (...args: Args) => {
      if (AppState.currentState === 'background') unseen.push(args);
      else raise!.apply(Alert, args);
    };
  }
  const listener = AppState.addEventListener('change', (state) => {
    if (state !== 'active') return;
    const missed = unseen;
    unseen = [];
    missed.forEach((args) => raise!.apply(Alert, args));
  });
  return () => listener.remove();
}

/** Call when the app's screens start. Returns what undoes the listening. */
export function alertsOneAtATime() {
  if (Platform.OS !== 'android') return alertsOnScreen();
  if (!show) {
    show = Alert.alert;
    Alert.alert = (...args: Args) => {
      if (open) waiting.push({ args });
      else display({ args });
    };
  }
  // A new activity took the old one's dialog with it. News and people's words are
  // shown again; questions are not, as their buttons belong to screens that are gone
  const news = ({ args: [, , buttons] }: Item) => (buttons?.length ?? 0) < 2 || buttons![0] === LATER;
  const kept = (open ? [open, ...waiting] : [])
    .filter(news)
    // So does the way back to what it is about
    .map((item) => (item.args[2]?.[0] === LATER ? { ...item, args: item.args.slice(0, 2) as unknown as Args } : item));
  open = null;
  waiting = kept.slice(1);
  if (kept.length) display(kept[0]);
  // RN drops a dialog asked for while there is no activity, without a word. Showing
  // it again on return replaces any copy that is still there
  const again = () => open && display(open);
  const listener = AppState.addEventListener('change', (state) => state === 'active' && again());
  return () => listener.remove();
}

/**
 * News that a newer one with the same key makes old. An iPhone can't take an
 * alert back, so there `single` keeps a second one from piling on the first.
 */
export function keyedAlert(title: string, message: string, { key, lasting, single }: About & { key: string; single?: boolean }) {
  if (Platform.OS !== 'android' || !show) {
    if (!single) return Alert.alert(title, message);
    if (up.has(key)) return;
    up.add(key);
    return Alert.alert(title, message, [{ text: 'OK', onPress: () => up.delete(key) }]);
  }
  const item = { args: [title, message] as Args, key, lasting };
  dropAlerts(key);
  if (!open || (open.key === key && !open.lasting)) display(item);
  else waiting.push(item);
}

/** What waits about this is not true any more. */
export function dropAlerts(key: string) {
  waiting = waiting.filter((item) => item.key !== key || item.lasting);
}

/** The login it was for is over. What is on screen already stays until it is put away. */
export function dropAllAlerts() {
  logins += 1;
  waiting = [];
  unseen = [];
  // One that was never shown can't be put away either
  up.clear();
}

/** For tests: what is still to come. */
export const alertsWaiting = () => waiting.map(({ args: [title, message] }) => ({ title, message }));

/** For tests, where a closed app keeps its memory. */
export function forgetAlerts() {
  open = null;
  waiting = [];
  unseen = [];
  up.clear();
}
