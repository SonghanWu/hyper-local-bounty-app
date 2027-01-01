export interface TypedGig {
  title: string;
  description: string;
  reward: string;
}

/** Only what the person changed: the rest may be changed on another phone before they come back. */
export type KeptEdit = Partial<TypedGig>;

/** Changes to gigs whose form went away without the person closing it, e.g. for a tapped notification. */
export const interruptedEdits = new Map<string, KeptEdit>();

/** What is in the form for a new gig, and the same of someone whose login expired, until they are back. */
let words: TypedGig | null = null;
let aside: { owner: string; words: TypedGig } | null = null;

export const newGigWords = {
  keep(typed: TypedGig): void {
    words = typed.title || typed.description || typed.reward ? typed : null;
  },
  get: () => words,
  /** `owner`: whose login expired. Without one they logged out, and nothing stays. */
  setAside(owner?: string | null): void {
    aside = owner && words ? { owner, words } : null;
    words = null;
  },
  /** Someone has logged in: theirs again if they are the same person, gone for good if not. */
  takeBack(userId: string): void {
    if (aside?.owner === userId) words = aside.words;
    aside = null;
  },
};
