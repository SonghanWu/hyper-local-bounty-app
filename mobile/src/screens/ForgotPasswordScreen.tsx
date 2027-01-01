import React, { useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@react-navigation/elements';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/types';
import api from '../services/api';
import { isAnswerLost, inWords } from '../utils/showError';
import { Button, Field, FormError, useAnnounce, useFormError } from '../components/ui';
import { colors, type } from '../theme';
import { plainDigits } from '../utils/digits';

interface Props {
  navigation: NativeStackNavigationProp<RootStackParamList, 'ForgotPassword'>;
  route: RouteProp<RootStackParamList, 'ForgotPassword'>;
}

export default function ForgotPasswordScreen({ navigation, route }: Props) {
  const [email, setEmail] = useState(route.params?.email ?? '');
  const [codeSent, setCodeSent] = useState(false);
  /** They came with a code from before, e.g. after the app was closed. */
  const [hadCode, setHadCode] = useState(false);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useFormError();
  /** A new password was sent, but the answer never came. */
  const mayBeChanged = useRef(false);
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();

  /** `failed` names a failure for someone who didn't wait for it. */
  const run = async (request: () => Promise<void>, failed?: (error: any) => string) => {
    // The keyboard's "go" gets past the busy button
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await request();
    } catch (error: any) {
      setError(inWords(error));
      // Or they go on thinking that it worked
      if (failed && !navigation.isFocused()) Alert.alert(failed(error), inWords(error));
    } finally {
      setBusy(false);
    }
  };

  const sendCode = () => {
    if (!email.trim()) {
      setError('Enter the email of your account.');
      return;
    }
    run(async () => {
      await api.post('/auth/forgot-password', { email: email.trim() }, { signedOut: true });
      // A refusal of the new code says nothing about the old one
      mayBeChanged.current = false;
      setHadCode(false);
      // Only the newest one works
      setCode('');
      setCodeSent(true);
    });
  };

  const enterCode = () => {
    if (!email.trim()) {
      setError('Enter the email of your account.');
      return;
    }
    setError(null);
    setHadCode(true);
    setCodeSent(true);
  };

  const resetPassword = () => {
    if (!/^\d{8}$/.test(code)) {
      setError('Enter the 8-digit code from the email.');
      return;
    }
    run(async () => {
      try {
        await api.post('/auth/reset-password', { email: email.trim(), code, newPassword: password }, { signedOut: true });
      } catch (error: any) {
        if (isAnswerLost(error)) mayBeChanged.current = true;
        // A code works once, so this one may have done its work already
        else if (mayBeChanged.current && error.response.status === 400) {
          setError('Your password may already be changed. Try to log in with the new one first.');
          return;
        }
        throw error;
      }
      Alert.alert('Password changed', 'Log in with your new password.');
      // They may have moved on while it took its time
      if (navigation.isFocused()) navigation.goBack();
    }, (error) => (isAnswerLost(error) ? 'Your password may not be changed' : 'Password not changed'));
  };

  const steps =
    codeSent && hadCode
      ? `Enter the code from the newest email we sent to ${email.trim()}.`
      : codeSent
      ? `If ${email.trim()} has an account, we sent it an 8-digit code. Check your spam folder too.`
      : 'Enter the email of your account and we will send you a code.';
  // New fields appear above the button they just pressed
  useAnnounce(codeSent && steps);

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
        <Text accessibilityRole="header" style={type.title}>Reset your password</Text>
        <Text style={[type.body, styles.subtitle]} accessibilityLiveRegion="polite">{steps}</Text>

        {!codeSent ? (
          <Field
            key="email"
            label="Email"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="email"
            keyboardType="email-address"
            returnKeyType="go"
            onSubmitEditing={sendCode}
          />
        ) : (
          <>
            <Field
              key="code"
              label="8-digit code"
              value={code}
              onChangeText={(t) => setCode(plainDigits(t).replace(/\D/g, '').slice(0, 8))}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="one-time-code"
            />
            <Field
              label="New password"
              hint="At least 8 characters, with an uppercase letter, a lowercase letter and a number."
              value={password}
              onChangeText={setPassword}
              textContentType="newPassword"
              autoComplete="new-password"
              returnKeyType="go"
              onSubmitEditing={resetPassword}
              secret
            />
          </>
        )}

        <FormError message={error} />
        <Button
          label={codeSent ? 'Change password' : 'Send code'}
          onPress={codeSent ? resetPassword : sendCode}
          loading={busy}
        />
        {!codeSent && <Button kind="link" label="I have a code" style={styles.again} onPress={enterCode} disabled={busy} />}
        {codeSent && (
          <Button
            kind="link"
            label="Didn't get a code?"
            style={styles.again}
            onPress={() => {
              setError(null);
              setCodeSent(false);
            }}
          />
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  content: { paddingHorizontal: 24, paddingTop: 8 },
  subtitle: { color: colors.muted, marginTop: 4, marginBottom: 24 },
  again: { marginTop: 8 },
});
