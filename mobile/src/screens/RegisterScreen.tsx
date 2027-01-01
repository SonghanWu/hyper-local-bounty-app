import React, { useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@react-navigation/elements';
import { rememberMe } from '../services/me';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/types';
import { authApi } from '../services/api';
import { takeDraftsBack } from '../services/chat-drafts';
import { newGigWords } from '../services/interrupted-edits';
import { inWords } from '../utils/showError';
import notificationService from '../services/notification.service';
import { isMixed } from '../utils/password';
import { openLink, PRIVACY_URL, TERMS_URL } from '../utils/links';
import { Button, Field, FormError, goOn, useFormError } from '../components/ui';
import { colors, fonts, type } from '../theme';

type RegisterScreenNavigationProp = NativeStackNavigationProp<RootStackParamList, 'Register'>;

interface Props {
  navigation: RegisterScreenNavigationProp;
}

export default function RegisterScreen({ navigation }: Props) {
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useFormError();

  const emailField = useRef<TextInput>(null);
  const phoneField = useRef<TextInput>(null);
  const confirmField = useRef<TextInput>(null);

  const handleRegister = async () => {
    // The keyboard's "go" gets past the busy button
    if (loading) return;
    if (!name || !password || !email.trim()) {
      setError('Enter your name, email and a password.');
      return;
    }

    if (password !== confirmPassword) {
      setError("The two passwords don't match.");
      return;
    }

    if (password.length < 8) {
      setError('Use at least 8 characters for your password.');
      return;
    }

    // Password strength validation
    if (!isMixed(password)) {
      setError('Your password needs an uppercase letter, a lowercase letter and a number.');
      return;
    }

    setError(null);
    setLoading(true);
    try {
      const response = await authApi.register({
        name,
        email: email.trim(),
        phone: phone || undefined,
        password,
      });

      // The token is already saved by api.ts
      await rememberMe(response.user);
      takeDraftsBack(response.user.id);
      newGigWords.takeBack(response.user.id);

      notificationService.registerForPushNotifications().catch((error) => {
        console.error('Failed to register for push notifications:', error);
      });

      // Ask for the code we just emailed
      navigation.reset({
        index: 0,
        routes: [
          { name: 'VerifyEmail', params: { email: response.user.email || email.trim(), codeSent: response.codeSent } },
        ],
      });
    } catch (error: any) {
      setError(inWords(error));
    } finally {
      setLoading(false);
    }
  };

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
        <Text accessibilityRole="header" style={type.title}>Create your account</Text>
        <Text style={[type.body, styles.subtitle]}>
          Post gigs, or pick them up and get paid.
        </Text>

        <Field
          label="Name"
          maxLength={50}
          value={name}
          onChangeText={setName}
          autoComplete="name"
          textContentType="name"
          {...goOn(emailField)}
        />
        <Field
          label="Email"
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="email"
          // The name an iPhone saves the new password under. Otherwise it takes the field above it, the phone number
          textContentType="username"
          keyboardType="email-address"
          ref={emailField}
          {...goOn(phoneField)}
        />
        <Field
          label="Phone (optional)"
          value={phone}
          onChangeText={setPhone}
          autoComplete="tel"
          textContentType="telephoneNumber"
          keyboardType="phone-pad"
          ref={phoneField}
        />
        <Field
          label="Password"
          hint="At least 8 characters, with an uppercase letter, a lowercase letter and a number."
          value={password}
          onChangeText={setPassword}
          secret
          autoComplete="new-password"
          textContentType="newPassword"
          {...goOn(confirmField)}
        />
        <Field
          label="Confirm password"
          value={confirmPassword}
          onChangeText={setConfirmPassword}
          secret
          autoComplete="new-password"
          textContentType="newPassword"
          ref={confirmField}
          returnKeyType="go"
          onSubmitEditing={handleRegister}
        />

        <Text style={[type.small, styles.terms]}>
          By tapping Create account you confirm that you are at least 18 and agree to our{' '}
          Terms of Use and Privacy Policy.
          PinGig has zero tolerance for objectionable content or abusive users.
        </Text>
        <View style={styles.legal}>
          {[
            { label: 'Terms of Use', url: TERMS_URL },
            { label: 'Privacy Policy', url: PRIVACY_URL },
          ].map(({ label, url }) => (
            <Pressable key={url} accessibilityRole="link" style={styles.legalLink} onPress={() => openLink(url)}>
              <Text style={[type.small, styles.link]}>{label}</Text>
            </Pressable>
          ))}
        </View>

        <FormError message={error} />
        <Button label="Create account" onPress={handleRegister} loading={loading} />
        <Button
          kind="link"
          label="I already have an account"
          style={styles.toLogin}
          onPress={() => navigation.popTo('Login')}
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  content: { paddingHorizontal: 24, paddingTop: 8 },
  subtitle: { color: colors.muted, marginTop: 4, marginBottom: 24 },
  terms: { marginBottom: 4 },
  legal: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 24, marginBottom: 12 },
  legalLink: { minHeight: 44, justifyContent: 'center' },
  link: { fontFamily: fonts.semibold, color: colors.navy, textDecorationLine: 'underline' },
  toLogin: { marginTop: 8 },
});
