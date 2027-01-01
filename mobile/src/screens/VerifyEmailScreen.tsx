import React, { useEffect, useRef, useState } from 'react';
import { Alert, AppState, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@react-navigation/elements';
import { me, rememberMe } from '../services/me';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/types';
import api, { authApi, whileLoginChanges } from '../services/api';
import { clearSession } from '../services/session';
import { Button, Field, FormError, useAnnounce, useFormError } from '../components/ui';
import { colors, fonts, type } from '../theme';
import { inWords, isAnswerLost, showError } from '../utils/showError';
import { plainDigits } from '../utils/digits';

/** A mail can fail after the server has answered: it gives up after 20 seconds. */
const ASK_AGAIN_MS = [5_000, 25_000];

interface Props {
  navigation: NativeStackNavigationProp<RootStackParamList, 'VerifyEmail'>;
  route: RouteProp<RootStackParamList, 'VerifyEmail'>;
}

export default function VerifyEmailScreen({ navigation, route }: Props) {
  const { email } = route.params;
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(route.params.codeSent !== false);
  const [verifying, setVerifying] = useState(false);
  /** Deleting the account with the wrong address. */
  const [leaving, setLeaving] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useFormError();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();

  /** Counts up with each new code, so an answer about the one before is ignored. */
  const newCodes = useRef(0);
  const [asking, setAsking] = useState(0);
  useEffect(() => {
    if (!codeSent) return;
    const about = newCodes.current;
    let left = false;
    const ask = () =>
      api.get('/users/me').then(
        ({ data }) => {
          if (!left && about === newCodes.current && data.user.codeSent === false) setCodeSent(false);
        },
        () => undefined,
      );
    const timers = ASK_AGAIN_MS.map((ms) => setTimeout(ask, ms));
    const appState = AppState.addEventListener('change', (state) => state === 'active' && ask());
    return () => {
      left = true;
      timers.forEach(clearTimeout);
      appState.remove();
    };
  }, [codeSent, asking]);

  const steps = codeSent
    ? `We sent a 6-digit code to ${email}. Enter it to start posting and accepting gigs.`
    : `We couldn't send a code to ${email} just now. Enter the last one you got if it is less than 15 minutes old, or tap "Send a new code".`;
  // It changes while they wait for the mail
  useAnnounce(!codeSent && steps);

  // Asked for while posting or accepting: back to that gig, with what was typed
  const leave = () => {
    // They may have moved on while the answer took its time
    if (!navigation.isFocused()) return;
    if (navigation.getState().routes[0].name === 'Home') navigation.goBack();
    else navigation.reset({ index: 0, routes: [{ name: 'Home' }] });
  };

  const verify = async () => {
    if (!/^\d{6}$/.test(code)) {
      setError('Enter the 6-digit code from the email.');
      return;
    }
    setError(null);
    setVerifying(true);
    try {
      await api.post('/auth/verify-email', { code });
      await me().then(
        (user) => rememberMe({ ...user, emailVerified: true }),
        () => undefined,
      );
      Alert.alert('Email verified', "You're all set.");
      leave();
    } catch (error: any) {
      setError(inWords(error));
    } finally {
      setVerifying(false);
    }
  };

  const resend = async () => {
    setResending(true);
    newCodes.current += 1;
    try {
      await api.post('/auth/resend-verification');
      setCodeSent(true);
      // The complaint was about the code before this one
      setError(null);
      setCode('');
      Alert.alert('Code sent', `We sent a new code to ${email}.`);
    } catch (error: any) {
      showError('Could not resend', error);
    } finally {
      // Also after a refusal: the code before this one can still turn out unsent
      setAsking((n) => n + 1);
      setResending(false);
    }
  };

  // A mistyped address never gets the code and can't be edited: the account goes, and they sign up again
  const startAgain = async () => {
    setLeaving(true);
    try {
      await whileLoginChanges(async () => {
        await api.delete('/users/me?unverifiedOnly=true', { changesLogin: true }).catch(async (error) => {
          // It may be gone although the answer never came
          if (!isAnswerLost(error) || !(await authApi.hasEnded())) throw error;
        });
        await clearSession();
      });
    } catch (error: any) {
      showError('Could not start again', error);
      // Verified on another phone: nothing left to wait for here
      if (error.response?.status === 409) {
        await me().then(rememberMe, () => undefined);
        leave();
      }
      setLeaving(false);
      return;
    }
    navigation.reset({ index: 1, routes: [{ name: 'Login' }, { name: 'Register' }] });
  };

  const askToStartAgain = () =>
    Alert.alert('Start again?', `This deletes the account for ${email}, so you can create it with the right address.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Start again', style: 'destructive', onPress: startAgain },
    ]);

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={headerHeight}
    >
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
        keyboardShouldPersistTaps="handled"
      >
        <Text accessibilityRole="header" style={type.title}>Check your email</Text>
        <Text style={[type.body, styles.subtitle]} accessibilityLiveRegion="polite">{steps}</Text>

        <Field
          label="6-digit code"
          style={styles.code}
          // All six have to fit
          maxFontSizeMultiplier={1.3}
          value={code}
          onChangeText={(t) => setCode(plainDigits(t).replace(/\D/g, '').slice(0, 6))}
          keyboardType="number-pad"
          textContentType="oneTimeCode"
          autoComplete="one-time-code"
          autoFocus
        />

        <FormError message={error} />
        <Button label="Verify email" onPress={verify} loading={verifying} disabled={leaving} />
        <Button
          kind="secondary"
          label="Send a new code"
          style={styles.next}
          onPress={resend}
          loading={resending}
          disabled={leaving}
        />
        <Button kind="link" label="I'll do this later" style={styles.next} onPress={leave} disabled={leaving} />
        <Button kind="link" label="Wrong email address?" style={styles.next} onPress={askToStartAgain} loading={leaving} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  content: { paddingHorizontal: 24, paddingTop: 8 },
  subtitle: { color: colors.muted, marginTop: 4, marginBottom: 24 },
  code: {
    fontFamily: fonts.bold,
    fontSize: 28,
    letterSpacing: 10,
    textAlign: 'center',
    minHeight: 64,
  },
  next: { marginTop: 8 },
});
