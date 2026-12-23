/**
 * App Review demo accounts.
 *
 * Apple's reviewers must be able to try the whole flow (post, accept,
 * complete) without a real card or a real bank account. Orders posted by the
 * accounts listed here are demo orders: no payment is taken, nothing is paid
 * out, and they are visible only to other demo accounts, so real users never
 * see them and demo accounts never see real orders.
 */
const DEFAULT_REVIEW_DEMO_EMAILS = 'team+appreview@pin-gig.com,team+appreview2@pin-gig.com';

export function reviewDemoEmails(): Set<string> {
  const raw = process.env.REVIEW_DEMO_EMAILS ?? DEFAULT_REVIEW_DEMO_EMAILS;
  return new Set(
    raw
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isReviewDemoEmail(email: string | null | undefined): boolean {
  return !!email && reviewDemoEmails().has(email.trim().toLowerCase());
}
