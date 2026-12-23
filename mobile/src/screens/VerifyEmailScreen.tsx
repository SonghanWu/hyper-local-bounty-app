import React, { useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@react-navigation/elements';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/types';
import api from '../services/api';
import { Button, Field, FormError } from '../components/ui';
import { colors, fonts, type } from '../theme';

interface Props {
  navigation: NativeStackNavigationProp<RootStackParamList, 'VerifyEmail'>;
  route: RouteProp<RootStackParamList, 'VerifyEmail'>;
}

export default function VerifyEmailScreen({ navigation, route }: Props) {
  const { email } = route.params;
  const [code, setCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();

  const goHome = () => navigation.reset({ index: 0, routes: [{ name: 'Home' }] });

  const verify = async () => {
    if (!/^\d{6}$/.test(code)) {
      setError('Enter the 6-digit code from the email.');
      return;
    }
    setError(null);
    setVerifying(true);
    try {
      await api.post('/auth/verify-email', { code });
      const stored = await AsyncStorage.getItem('user');
      if (stored) {
        await AsyncStorage.setItem(
          'user',
          JSON.stringify({ ...JSON.parse(stored), emailVerified: true }),
        );
      }
      Alert.alert('Email verified', "You're all set.");
      goHome();
    } catch (error: any) {
      setError(error.response?.data?.message || 'Could not verify the code. Please try again.');
    } finally {
      setVerifying(false);
    }
  };

  const resend = async () => {
    setResending(true);
    try {
      await api.post('/auth/resend-verification');
      Alert.alert('Code sent', `We sent a new code to ${email}.`);
    } catch (error: any) {
      Alert.alert('Could not resend', error.response?.data?.message || 'Please try again.');
    } finally {
      setResending(false);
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
        <Text style={type.title}>Check your email</Text>
        <Text style={[type.body, styles.subtitle]}>
          We sent a 6-digit code to {email}. Enter it to start posting and accepting gigs.
        </Text>

        <Field
          label="6-digit code"
          style={styles.code}
          value={code}
          onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 6))}
          keyboardType="number-pad"
          textContentType="oneTimeCode"
          autoComplete="one-time-code"
          maxLength={6}
          autoFocus
        />

        <FormError message={error} />
        <Button label="Verify email" onPress={verify} loading={verifying} />
        <Button
          kind="secondary"
          label="Send a new code"
          style={styles.next}
          onPress={resend}
          loading={resending}
        />
        <Button kind="link" label="I'll do this later" style={styles.next} onPress={goHome} />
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
