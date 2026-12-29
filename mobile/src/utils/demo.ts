import AsyncStorage from '@react-native-async-storage/async-storage';

/** Accounts for app reviewers and testers: everything works, but no money moves. */
export async function isDemoAccount(): Promise<boolean> {
  const user = await AsyncStorage.getItem('user').catch(() => null);
  return !!user && !!JSON.parse(user).demo;
}
