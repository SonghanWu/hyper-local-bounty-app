export interface TypedGig {
  title: string;
  description: string;
  reward: string;
}

/** Changes to gigs whose form went away without the person closing it, e.g. for a tapped notification. */
export const interruptedEdits = new Map<string, TypedGig>();
