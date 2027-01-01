import AsyncStorage from '@react-native-async-storage/async-storage';
import { me } from './me';
import { unfinishedGig } from './unfinished-gig';

export interface TypedGig {
  title: string;
  description: string;
  reward: string;
}

/** Only what the person changed: the rest may be changed on another phone before they come back. */
export type KeptEdit = Partial<TypedGig>;

/** Changes to gigs whose form went away without the person closing it, e.g. for a tapped notification. */
export const interruptedEdits = new Map<string, KeptEdit>();

/** What is in the form for a new gig, and that and the changes of someone whose login expired, until they are back. */
let words: TypedGig | null = null;
let aside: { owner: string; words: TypedGig | null; edits: [string, KeptEdit][] } | null = null;

const KEY = 'new_gig_words';

/** The same on the phone, which may close the app while they look something up in another one. */
let saving = false;
let isOld = false;
async function save(): Promise<void> {
  isOld = true;
  if (saving) return;
  saving = true;
  try {
    while (isOld) {
      isOld = false;
      const typed = words ?? aside?.words;
      const owner = words ? (await me(false))?.id : aside?.owner;
      // Logged out or posted meanwhile
      if (isOld) continue;
      if (typed && owner) await AsyncStorage.setItem(KEY, JSON.stringify({ ...typed, owner }));
      else await AsyncStorage.removeItem(KEY);
    }
  } catch (error) {
    console.warn('Could not save what was typed:', error);
  } finally {
    saving = false;
  }
}

export const newGigWords = {
  keep(typed: TypedGig): void {
    words = typed.title || typed.description || typed.reward ? typed : null;
    void save();
  },
  get: () => words,
  /** As when the app starts. */
  reset(): void {
    words = aside = null;
  },
  /** From before the app was closed, if it was them. */
  async restore(): Promise<void> {
    try {
      const { owner, title, description, reward } = JSON.parse((await AsyncStorage.getItem(KEY)) ?? 'null') ?? {};
      const isText = [title, description, reward].every((text) => typeof text === 'string');
      if (!isText || !owner || owner !== (await me(false))?.id) return;
      // That one was sent, and is under My gigs unless it never arrived
      const sent = JSON.parse((await unfinishedGig.read())?.content ?? '{}');
      if (sent.title === title.trim() && sent.description === description.trim()) return;
      if (!words && !aside) words = { title, description, reward };
    } catch (error) {
      console.warn('Could not read what was typed:', error);
    }
  },
  /** `owner`: whose login expired. Without one they logged out, and nothing stays. */
  setAside(owner?: string | null): void {
    // With nothing here, what is on the phone may not have been read yet
    const isKnown = !owner || !!words;
    aside = owner ? { owner, words, edits: [...interruptedEdits] } : null;
    words = null;
    if (isKnown) void save();
  },
  /** Someone has logged in: theirs again if they are the same person, gone for good if not. */
  takeBack(userId: string): void {
    if (aside?.owner === userId) {
      words = aside.words;
      // A form that was open when the login expired has kept its changes since
      for (const [gigId, edit] of aside.edits) if (!interruptedEdits.has(gigId)) interruptedEdits.set(gigId, edit);
    }
    aside = null;
  },
};
