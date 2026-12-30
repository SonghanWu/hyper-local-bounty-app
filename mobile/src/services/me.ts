import AsyncStorage from '@react-native-async-storage/async-storage';
import { User } from '../types/user.types';
import { authApi } from './api';
import locationService from './location.service';
import { currentLogin } from './login';

/** For a phone that can't store anything, e.g. because it is full. */
let known: { login: number; user: User } | null = null;

/** Never fails: the login itself is saved, and me() can ask the server again. */
export async function rememberMe(user: User): Promise<void> {
  known = { login: currentLogin(), user };
  await locationService.settleChoice(user.id);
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
