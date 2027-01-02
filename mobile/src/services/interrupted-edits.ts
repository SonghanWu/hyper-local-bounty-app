import api from './api';
import { keptOnPhone } from './kept-on-phone';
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

const onPhone = keptOnPhone<TypedGig>('new_gig_words', () => {
  if (words) return { of: words };
  return aside?.words ? { of: aside.words, owner: aside.owner } : null;
});

/** The id these words were sent with, if the answer never came. */
async function sentAs({ title, description }: TypedGig): Promise<string | null> {
  const gig = await unfinishedGig.read();
  const sent = JSON.parse(gig?.content ?? '{}');
  return gig && sent.title === title.trim() && sent.description === description.trim() ? gig.id : null;
}

/** Sent, but the app was closed before the answer: then it is under My gigs already. */
async function hasArrived(typed: TypedGig): Promise<boolean> {
  try {
    const id = await sentAs(typed);
    return !!id && !!(await api.get(`/orders/${id}`)).data.order;
  } catch {
    // It never arrived, or nobody can say: posted again it keeps its id, so it is there once
    return false;
  }
}

export const newGigWords = {
  keep(typed: TypedGig): void {
    words = typed.title || typed.description || typed.reward ? typed : null;
    void onPhone.save();
  },
  get: () => words,
  /** They were told it wasn't posted, found it and paid. Sent again, the same words would be a second gig. */
  async paid(gigId: string): Promise<void> {
    const before = words;
    if (!before || (await sentAs(before).catch(() => null)) !== gigId || words !== before) return;
    words = null;
    void onPhone.save();
  },
  /** As when the app starts. */
  reset(): void {
    words = aside = null;
    onPhone.reset();
  },
  /** From before the app was closed, if it was them. */
  async restore(mayAsk = true): Promise<void> {
    const { title, description, reward } = (await onPhone.read()) ?? {};
    if (typeof title !== 'string' || typeof description !== 'string' || typeof reward !== 'string') return;
    if (words || aside) return;
    const before = (words = { title, description, reward });
    // Here at once, as they may open the form or be logged out while the server is asked
    if (!mayAsk || !(await hasArrived(before)) || words !== before) return;
    words = null;
    void onPhone.save();
  },
  /** `owner`: whose login expired. Without one they logged out, and nothing stays. */
  setAside(owner?: string | null): void {
    aside = owner ? { owner, words, edits: [...interruptedEdits] } : null;
    words = null;
    void onPhone.save();
  },
  /** Someone has logged in: theirs again if they are the same person, gone for good if not. */
  takeBack(userId: string): void {
    // What is on the phone, if anything, is read later
    if (!aside) return;
    const isBack = aside.owner === userId;
    if (isBack) {
      words = aside.words;
      // A form that was open when the login expired has kept its changes since
      for (const [gigId, edit] of aside.edits) if (!interruptedEdits.has(gigId)) interruptedEdits.set(gigId, edit);
    }
    aside = null;
    if (!isBack) void onPhone.save();
  },
};
