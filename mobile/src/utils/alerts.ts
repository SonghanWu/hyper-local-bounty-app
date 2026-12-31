import { Alert, AppState, Platform } from 'react-native';

// Android has room for one dialog: a new Alert.alert removes the one on screen,
// with its question or the only copy of someone's words. So they take turns here.
// iPhones stack them by themselves.

type Args = Parameters<typeof Alert.alert>;

let show: typeof Alert.alert | undefined;
let open: { args: Args } | null = null;
let waiting: Args[] = [];

function display(args: Args) {
  const [title, message, buttons, options] = args;
  const shown = (open = { args });
  const answered = (then?: () => unknown) => {
    // From a copy that was shown again since
    if (open !== shown) return;
    const older = waiting;
    waiting = [];
    try {
      then?.();
    } finally {
      // What the button itself opened comes first: the next page of a question
      waiting.push(...older);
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
    { ...options, onDismiss: () => answered(options?.onDismiss) },
  );
}

/** Call when the app's screens start. Returns what undoes the listening. */
export function alertsOneAtATime() {
  if (Platform.OS !== 'android') return undefined;
  if (!show) {
    show = Alert.alert;
    Alert.alert = (...args: Args) => {
      if (open) waiting.push(args);
      else display(args);
    };
  }
  // A new activity took the old one's dialog with it. News and people's words are
  // shown again; questions are not, as their buttons belong to screens that are gone
  const news = ([, , buttons]: Args) => (buttons?.length ?? 0) < 2;
  const kept = (open ? [open.args, ...waiting] : []).filter(news);
  open = null;
  waiting = kept.slice(1);
  if (kept.length) display(kept[0]);
  // RN drops a dialog asked for while there is no activity, without a word. Showing
  // it again on return replaces any copy that is still there
  const again = () => open && display(open.args);
  const listener = AppState.addEventListener('change', (state) => state === 'active' && again());
  return () => listener.remove();
}

/** For tests: what is still to come. */
export const alertsWaiting = () => waiting.map(([title, message]) => ({ title, message }));

/** For tests, where a closed app keeps its memory. */
export function forgetAlerts() {
  open = null;
  waiting = [];
}
