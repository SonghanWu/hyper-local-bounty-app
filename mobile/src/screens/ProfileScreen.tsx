import React, { useCallback, useRef, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { currentLogin } from '../services/login';
import { rememberMe } from '../services/me';
import Ionicons from '@expo/vector-icons/Ionicons';
import api, { authApi, whileLoginChanges } from '../services/api';
import { resetToLogin, TabNavigation } from '../navigation/types';
import notificationService from '../services/notification.service';
import websocketService from '../services/websocket.service';
import { clearSession } from '../services/session';
import { isMixed } from '../utils/password';
import { openLink, PRIVACY_URL, SUPPORT_URL, TERMS_URL } from '../utils/links';
import { formatDistance } from '../utils/format';
import { StampRow } from '../components/Stamps';
import { Button, Choices, Field, Loading, Message } from '../components/ui';
import { colors, type } from '../theme';
import { isAnswerLost, mayPass, showError, inWords, isLoginExpired } from '../utils/showError';
import { useReload } from '../utils/useReload';

const RADII = [500, 1000, 2000, 5000];

interface BlockedPerson {
  id: string;
  name: string;
}

export default function ProfileScreen({ navigation }: { navigation: TabNavigation }) {
  const [isDeleting, setIsDeleting] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [notificationRadius, setNotificationRadius] = useState(0);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);
  /** As last seen on the server. */
  const saved = useRef({ name: '', notificationRadius: 0 });
  /** Changes that were sent, but the answer never came: the server may have either. */
  const unsure = useRef({ name: false, notificationRadius: false });
  const isLoaded = useRef(false);
  // An answer that took longer must not replace a newer one, or what was saved since
  const profileAsked = useRef(0);
  const profileShown = useRef(0);
  const blockedAsked = useRef(0);
  const blockedShown = useRef(0);
  const [blocked, setBlocked] = useState<BlockedPerson[]>([]);

  /** False: it failed for now. */
  const loadBlocked = useCallback(async () => {
    const request = ++blockedAsked.current;
    let isDone = true;
    try {
      const response = await api.get('/users/me/blocks');
      if (request < blockedShown.current) return isDone;
      blockedShown.current = request;
      setBlocked(response.data?.blocks ?? []);
    } catch (error: any) {
      // The rest of the profile works without it
      console.error('Failed to load blocked people:', error?.message);
      // but without them it looks as if nobody were blocked
      isDone = !mayPass(error);
    }
    return isDone;
  }, []);

  // People are blocked on other screens
  useReload(
    useCallback((quietly?: boolean) => {
      return Promise.all([loadUserProfile(quietly), loadBlocked()]);
    }, [loadBlocked]),
  );

  const handleUnblock = ({ id, name: who }: BlockedPerson) => {
    Alert.alert(`Unblock ${who}?`, 'Your block no longer hides gigs and messages between you.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Unblock',
        onPress: async () => {
          try {
            await api.delete(`/users/${id}/block`);
          } catch (error: any) {
            if (!isLoginExpired(error)) Alert.alert('Could not unblock', `About ${who}: ${inWords(error)}`);
          }
          await loadBlocked();
        },
      },
    ]);
  };

  /** False: it failed for now. */
  const loadUserProfile = async (quietly = false) => {
    const request = ++profileAsked.current;
    let isDone = true;
    try {
      const response = await api.get('/users/me');
      if (response.data.success && request >= profileShown.current) {
        profileShown.current = request;
        const user = response.data.user;
        const before = saved.current;
        const now = { name: user.name, notificationRadius: user.notificationRadius || 2000 };
        saved.current = now;
        unsure.current = { name: false, notificationRadius: false };
        isLoaded.current = true;
        setFailed(null);
        // Whatever is being changed here stays
        setName((name) => (name === before.name ? now.name : name));
        setEmail(user.email ?? '');
        setNotificationRadius((radius) =>
          radius === before.notificationRadius ? now.notificationRadius : radius,
        );
        setIsLoading(false);
      }
    } catch (error: any) {
      console.error('Failed to load profile:', error);
      if (!isLoaded.current) setFailed(inWords(error));
      if (!isLoaded.current && !quietly) showError("Couldn't load your profile", error);
      isDone = !mayPass(error);
    }
    // Until the newest answer is here there is nothing to fill the form with
    if (request === profileAsked.current) setIsLoading(false);
    return isDone;
  };

  /** They changed their mind, or never wanted to. */
  const keepPassword = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setChangingPassword(false);
  };

  const handleSave = async () => {
    if (!name.trim()) {
      Alert.alert('Name missing', 'Enter your name.');
      return;
    }

    // Validate password change if attempted
    if (currentPassword || newPassword || confirmPassword) {
      if (!currentPassword || !newPassword || !confirmPassword) {
        Alert.alert('Password not changed', 'Fill in all three password fields.');
        return;
      }

      if (newPassword !== confirmPassword) {
        Alert.alert('Password not changed', "The two new passwords don't match.");
        return;
      }

      if (newPassword.length < 8 || !isMixed(newPassword)) {
        Alert.alert(
          'Choose a stronger password',
          'New password must be at least 8 characters with an uppercase letter, a lowercase letter and a number',
        );
        return;
      }
    }

    setIsSaving(true);
    const login = currentLogin();
    try {
      // Only what was changed here: the rest may be newer on another phone
      const updateData: any = {
        ...((unsure.current.name || name.trim() !== saved.current.name) && { name: name.trim() }),
        ...((unsure.current.notificationRadius || notificationRadius !== saved.current.notificationRadius) && { notificationRadius }),
      };

      if (currentPassword && newPassword) {
        updateData.currentPassword = currentPassword;
        updateData.newPassword = newPassword;
      }

      let passwordNews: string | undefined;
      const save = () => api.patch('/users/me', updateData, { changesLogin: true }).catch(async (error) => {
        if (!isAnswerLost(error)) throw error;
        unsure.current = { name: 'name' in updateData, notificationRadius: 'notificationRadius' in updateData };
        // A new password ends this login, so find out before it does
        if (!updateData.newPassword || !email) throw error;
        if (!(await authApi.accepts({ identifier: email, password: updateData.newPassword }))) throw error;
        passwordNews = 'Your new password is the one to use from now on.';
        const now = await api.get('/users/me', { changesLogin: true });
        return { data: { ...now.data, token: await authApi.getToken() } };
      });
      const response = await whileLoginChanges(async () => {
        const answer = await save();
        // A new password ends every older login, including the one saved here
        if (answer.data.token) await authApi.saveToken(answer.data.token);
        return answer;
      });
      // Logged out meanwhile: none of this is for whoever is here now
      if (login !== currentLogin()) return;

      if (response.data.success) {
        if (response.data.token) {
          // The server hung up on the old login
          websocketService.connect();
          // and forgot where to send notifications
          notificationService.registerForPushNotifications();
        }

        // Update local storage
        const user = response.data.user;
        await rememberMe(user);
        if (login !== currentLogin()) return;
        // Also newer than any reload still on its way
        profileShown.current = ++profileAsked.current;
        saved.current = { name: user.name, notificationRadius: user.notificationRadius };
        unsure.current = { name: false, notificationRadius: false };
        // Whatever was changed in the meantime stays
        setName((now) => (now === name ? user.name : now));
        setNotificationRadius((now) => (now === notificationRadius ? user.notificationRadius : now));

        Alert.alert('Changes saved', passwordNews);

        if (updateData.newPassword) {
          // Unless they are typing another one already
          setCurrentPassword((now) => (now === currentPassword ? '' : now));
          setNewPassword((now) => (now === newPassword ? '' : now));
          setConfirmPassword((now) => (now === confirmPassword ? '' : now));
          setChangingPassword(false);
        }
      }
    } catch (error: any) {
      console.error('Failed to update profile:', error);
      showError('Could not save your changes', error);
    }
    setIsSaving(false);
  };

  const deleteAccount = async () => {
    setIsDeleting(true);
    try {
      await whileLoginChanges(async () => {
        await api.delete('/users/me', { changesLogin: true }).catch(async (error) => {
          // It may be gone although the answer never came
          if (!isAnswerLost(error) || !(await authApi.hasEnded())) throw error;
        });
        // Same cleanup as logout
        await clearSession();
      });
    } catch (error: any) {
      setIsDeleting(false);
      showError('Could not delete account', error);
      return;
    }

    Alert.alert('Account deleted', 'Your account and personal details have been deleted.');
    resetToLogin(navigation);
  };

  const handleLogout = () => {
    Alert.alert('Log out?', undefined, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Log out',
        style: 'destructive',
        onPress: async () => {
          await clearSession();
          resetToLogin(navigation);
        },
      },
    ]);
  };

  const handleDeleteAccount = () => {
    Alert.alert(
      'Delete account?',
      'This permanently deletes your account and personal details. ' +
        'Gigs, messages and payments are kept without your name. ' +
        'Money you have earned still goes to your bank account on the 1st, so keep that account open. ' +
        'If Wallet says your payouts need something from you, do that first. ' +
        'Open gigs must be completed or cancelled first. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: deleteAccount },
      ],
    );
  };

  if (isLoading) {
    return (
      <SafeAreaView style={styles.screen} edges={['top']}>
        <Loading />
      </SafeAreaView>
    );
  }

  // Not an empty form: saving it would make no sense. Logging out below still does
  const retry = failed !== null && (
    <Message icon="cloud-offline-outline" title="Couldn't load your profile" problem body={failed}>
      <Button
        label="Try again"
        onPress={() => {
          setIsLoading(true);
          loadUserProfile(true);
          loadBlocked();
        }}
      />
    </Message>
  );

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <KeyboardAvoidingView
        style={styles.fill}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={[type.title, styles.title]}>Profile</Text>

          <StampRow />

          {retry || (
            <View style={styles.section}>
              <Field
                label="Name"
                maxLength={50}
                value={name}
                onChangeText={setName}
                autoComplete="name"
                textContentType="name"
              />
              <Field label="Email" value={email} editable={false} textContentType="username" hint="Email can't be changed." />

              <Text style={type.strong}>Tell me about new gigs within</Text>
              <Text style={[type.small, styles.radiusHint]}>
                We send a notification when someone posts that close to you, if alerts for new gigs are on under Nearby.
              </Text>
              <Choices
                options={RADII.map((value) => ({ value, label: formatDistance(value) }))}
                value={notificationRadius}
                onChange={setNotificationRadius}
              />

              {changingPassword ? (
                <View style={styles.password}>
                  <Field
                    label="Current password"
                    value={currentPassword}
                    onChangeText={setCurrentPassword}
                    secret
                    autoComplete="current-password"
                    textContentType="password"
                  />
                  <Field
                    label="New password"
                    hint="At least 8 characters, with an uppercase letter, a lowercase letter and a number."
                    value={newPassword}
                    onChangeText={setNewPassword}
                    secret
                    autoComplete="new-password"
                    textContentType="newPassword"
                  />
                  <Field
                    label="Confirm new password"
                    value={confirmPassword}
                    onChangeText={setConfirmPassword}
                    secret
                    autoComplete="new-password"
                    textContentType="newPassword"
                  />
                  <Button kind="link" label="Keep my password" style={styles.passwordToggle} onPress={keepPassword} disabled={isSaving} />
                </View>
              ) : (
                <Button
                  kind="link"
                  icon="key-outline"
                  label="Change password"
                  style={styles.passwordToggle}
                  onPress={() => setChangingPassword(true)}
                />
              )}
              <Button label="Save changes" onPress={handleSave} loading={isSaving} />
            </View>
          )}

          {blocked.length > 0 && (
            <View style={styles.blocked}>
              <Text accessibilityRole="header" style={[type.strong, styles.section]}>Blocked people</Text>
              {blocked.map((person) => (
                <View key={person.id} style={styles.linkRow}>
                  <Text style={[type.body, styles.fill]}>
                    {person.name}
                  </Text>
                  <Button
                    kind="link"
                    label="Unblock"
                    accessibilityLabel={`Unblock ${person.name}`}
                    onPress={() => handleUnblock(person)}
                  />
                </View>
              ))}
            </View>
          )}

          <View style={styles.links}>
            {[
              { label: 'Help and support', url: SUPPORT_URL },
              { label: 'Terms of Use', url: TERMS_URL },
              { label: 'Privacy Policy', url: PRIVACY_URL },
            ].map(({ label, url }) => (
              <Pressable
                key={url}
                accessibilityRole="link"
                onPress={() => openLink(url)}
                style={({ pressed }) => [
                  styles.linkRow,
                  pressed && { backgroundColor: colors.navyTint },
                ]}
              >
                <Text style={[type.body, styles.fill]}>{label}</Text>
                <Ionicons name="open-outline" size={18} color={colors.muted} />
              </Pressable>
            ))}
          </View>

          <View style={styles.section}>
            <Button kind="secondary" label="Log out" onPress={handleLogout} />
            <Button
              kind="danger"
              label="Delete account"
              style={styles.delete}
              onPress={handleDeleteAccount}
              loading={isDeleting}
            />
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  fill: { flex: 1 },
  content: { paddingBottom: 32 },
  title: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 16 },
  section: { paddingHorizontal: 20 },
  radiusHint: { marginTop: 2, marginBottom: 10 },
  password: { marginTop: 24 },
  passwordToggle: { alignSelf: 'flex-start', paddingHorizontal: 0, marginVertical: 12 },
  links: {
    marginVertical: 28,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.line,
  },
  linkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingVertical: 8,
    paddingHorizontal: 20,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  blocked: { marginTop: 28 },
  delete: { marginTop: 12 },
});
