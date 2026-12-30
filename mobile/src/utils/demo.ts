import { me } from '../services/me';

/** Accounts for app reviewers and testers: everything works, but no money moves. */
export async function isDemoAccount(): Promise<boolean> {
  const user = await me().catch(() => null);
  return !!user?.demo;
}
