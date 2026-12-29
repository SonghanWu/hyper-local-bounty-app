/**
 * Demo accounts: accounts that try the whole flow (post, accept, chat,
 * complete) without a real card or a real bank account. Orders they post are
 * demo orders: no payment is taken and nothing is paid out.
 *
 * There are two separate groups, and each sees only its own orders:
 *  - `review`: the App Store / Google Play reviewers (REVIEW_DEMO_EMAILS).
 *  - `tester`: shared accounts for pre-release testers (TESTER_DEMO_EMAILS, by
 *    default team+tester<number>@pin-gig.com). Testers can be anywhere in the
 *    world, so they see every tester order whatever the distance, and since
 *    several people share one account they can't change its password, delete
 *    it, or set up payouts.
 * Real users never see demo orders and demo accounts never see real ones.
 */
export type DemoGroup = 'review' | 'tester';

const DEFAULT_REVIEW_DEMO_EMAILS = 'team+appreview@pin-gig.com,team+appreview2@pin-gig.com';
const DEFAULT_TESTER_PATTERN = /^team\+tester\d{1,3}@pin-gig\.com$/;

const emailList = (raw: string): Set<string> =>
  new Set(
    raw
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );

export function reviewDemoEmails(): Set<string> {
  return emailList(process.env.REVIEW_DEMO_EMAILS ?? DEFAULT_REVIEW_DEMO_EMAILS);
}

function isTesterEmail(email: string): boolean {
  const list = process.env.TESTER_DEMO_EMAILS;
  return list === undefined ? DEFAULT_TESTER_PATTERN.test(email) : emailList(list).has(email);
}

export function demoGroupOf(email: string | null | undefined): DemoGroup | null {
  if (!email) return null;
  const e = email.trim().toLowerCase();
  if (reviewDemoEmails().has(e)) return 'review';
  if (isTesterEmail(e)) return 'tester';
  return null;
}

export function isReviewDemoEmail(email: string | null | undefined): boolean {
  return demoGroupOf(email) === 'review';
}

/** A shared tester account, which nobody may lock the others out of. */
export function isTesterDemoEmail(email: string | null | undefined): boolean {
  return demoGroupOf(email) === 'tester';
}

/** The demo group an order belongs to, or null for a real order. */
export function demoGroupOfOrder(order: { isDemo: boolean; demoGroup?: string | null }): DemoGroup | null {
  if (!order.isDemo) return null;
  return order.demoGroup === 'tester' ? 'tester' : 'review';
}
