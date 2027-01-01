/** How far the phone's clock is off the server's, which decides whether a deadline is over. */
let behind = 0;

/** An answer takes a while, and its time is in whole seconds: less than this says nothing. */
const NOTICEABLE_MS = 60_000;

/** The Date header of an answer that just came in. */
export function heardTime(date: unknown) {
  const time = typeof date === 'string' ? Date.parse(date) : NaN;
  if (isNaN(time)) return;
  const difference = time - Date.now();
  behind = Math.abs(difference) < NOTICEABLE_MS ? 0 : difference;
}

export const serverNow = () => Date.now() + behind;
