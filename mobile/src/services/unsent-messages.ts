import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'unsent_messages';

interface Unsent {
  id: string;
  orderId: string;
  text: string;
  /** Whom it was written to. Older versions of the app didn't keep this. */
  to?: string;
  /** Set when their login expired: only they get it back. */
  owner?: string;
}

/** What can be read of it: the stored text may be damaged or from another version of the app. */
function read(stored: string | null): Unsent[] {
  try {
    const all = JSON.parse(stored ?? '[]');
    return Array.isArray(all) ? all.filter((each) => each?.id && each.orderId && typeof each.text === 'string') : [];
  } catch {
    return [];
  }
}

/** One change at a time, so none undoes another. */
let last: Promise<unknown> = Promise.resolve();

function change(edit: (messages: Unsent[]) => Unsent[]): Promise<Unsent[]> {
  const next = last.then(async () => {
    const stored = await AsyncStorage.getItem(KEY);
    const before = read(stored);
    const after = edit(before);
    if (after.length) await AsyncStorage.setItem(KEY, JSON.stringify(after));
    else if (stored) await AsyncStorage.removeItem(KEY);
    return before;
  });
  last = next.catch(() => undefined);
  return next.catch(() => []);
}

/**
 * Chat messages between "Send" and the server's answer. On the phone, because
 * the app can be closed meanwhile, and the field looks as if they were sent.
 */
export const unsentMessages = {
  keep: (message: Unsent) => change((all) => [...all, message]),
  settled: (id: string) => change((all) => all.filter((message) => message.id !== id)),
  /** What this gig's chat still has here, oldest first; the caller looks after them from now on. */
  take: async (orderId: string, isWaiting: (id: string) => boolean): Promise<Unsent[]> => {
    const isLeft = (message: Unsent) => message.orderId === orderId && !isWaiting(message.id);
    return (await change((all) => all.filter((message) => !isLeft(message)))).filter(isLeft);
  },
  all: () => change((all) => all),
  /** Their login expired. They may close the app before they log in again. */
  keepFor: (owner: string, messages: Unsent[]) => change(() => messages.map((message) => ({ ...message, owner }))),
  forgetOthers: (owner: string) => change((all) => all.filter((message) => !message.owner || message.owner === owner)),
  forget: () => change(() => []),
};
