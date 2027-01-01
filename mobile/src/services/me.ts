import AsyncStorage from '@react-native-async-storage/async-storage';
import { User } from '../types/user.types';
import { authApi } from './api';
import locationService from './location.service';
import { currentLogin } from './login';
import { unfinishedGig } from './unfinished-gig';
import { startedPayment } from './started-payment';
import { unsentMessages } from './unsent-messages';

/** For a phone that can't store anything, e.g. because it is full. */
let known: { login: number; user: User } | null = null;

/** What someone else typed, left by an expired login or an app closed while logging out. */
async function forgetOthers(id: string) {
  const before = await AsyncStorage.getItem('user')
    .then((text) => text && JSON.parse(text)?.id)
    .catch(() => null);
  if (before && before !== id) await unsentMessages.forget();
  else await unsentMessages.forgetOthers(id);
  const owner = (await unfinishedGig.read())?.owner ?? before;
  if (owner && owner !== id) await unfinishedGig.forget().catch(() => undefined);
  const payer = (await startedPayment.read())?.owner ?? before;
  if (payer && payer !== id) await startedPayment.forget();
}

/** Never fails: the login itself is saved, and me() can ask the server again. */
export async function rememberMe(user: User): Promise<void> {
  const login = currentLogin();
  known = { login, user };
  await locationService.settleChoice(user.id);
  await forgetOthers(user.id);
  // Logged out meanwhile: they must not be written back
  if (login !== currentLogin()) return;
  await AsyncStorage.setItem('user', JSON.stringify(user)).catch(async (error) => {
    console.warn('Could not save the user:', error);
    // Rather nobody than whoever was here before
    await AsyncStorage.removeItem('user').catch(() => undefined);
  });
}

/** Who is logged in, as last heard. Asks the server if this phone has lost it, so it can fail. */
export async function me(): Promise<User>;
export async function me(mayAsk: false): Promise<User | null>;
export async function me(mayAsk = true): Promise<User | null> {
  const login = currentLogin();
  const stored = await AsyncStorage.getItem('user')
    .then((text) => text && JSON.parse(text))
    .catch(() => null);
  if (stored?.id) return stored;
  if (known?.login === login) return known.user;
  if (!mayAsk) return null;
  const user = await authApi.getProfile();
  await rememberMe(user);
  return user;
}
