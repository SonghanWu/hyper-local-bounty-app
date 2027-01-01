export interface TypedGig {
  title: string;
  description: string;
  reward: string;
}

/** Only what the person changed: the rest may be changed on another phone before they come back. */
export type KeptEdit = Partial<TypedGig>;

/** Changes to gigs whose form went away without the person closing it, e.g. for a tapped notification. */
export const interruptedEdits = new Map<string, KeptEdit>();
