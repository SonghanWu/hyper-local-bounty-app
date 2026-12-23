import React, { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/types';
import api from '../services/api';

interface Props {
  navigation: NativeStackNavigationProp<RootStackParamList, 'ForgotPassword'>;
  route: RouteProp<RootStackParamList, 'ForgotPassword'>;
}

export default function ForgotPasswordScreen({ navigation, route }: Props) {
  const [email, setEmail] = useState(route.params?.email ?? '');
  const [codeSent, setCodeSent] = useState(false);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (request: () => Promise<void>) => {
    setBusy(true);
    try {
      await request();
    } catch (error: any) {
      const message = error.response?.data?.message;
      Alert.alert('Error', (Array.isArray(message) ? message[0] : message) || 'Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const sendCode = () => {
    if (!email.trim()) {
      Alert.alert('Error', 'Enter the email of your account');
      return;
    }
    run(async () => {
      await api.post('/auth/forgot-password', { email: email.trim() });
      setCodeSent(true);
    });
  };

  const resetPassword = () => {
    if (!/^\d{8}$/.test(code)) {
      Alert.alert('Enter the code', 'The code is 8 digits.');
      return;
    }
    run(async () => {
      await api.post('/auth/reset-password', { email: email.trim(), code, newPassword: password });
      Alert.alert('Password changed', 'Log in with your new password.');
      navigation.goBack();
    });
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Reset your password</Text>
        <Text style={styles.subtitle}>
          {codeSent
            ? `If ${email.trim()} has an account, we sent it an 8-digit code. Check your spam folder too.`
            : 'Enter the email of your account and we will send you a code.'}
        </Text>

        {!codeSent ? (
          <TextInput
            style={styles.input}
            placeholder="Email"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            autoComplete="email"
            keyboardType="email-address"
          />
        ) : (
          <>
            <TextInput
              style={styles.input}
              placeholder="8-digit code"
              value={code}
              onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 8))}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="one-time-code"
            />
            <TextInput
              style={styles.input}
              placeholder="New password"
              value={password}
              onChangeText={setPassword}
              textContentType="newPassword"
              secureTextEntry
            />
            <Text style={styles.hint}>
              Min 8 characters, must include uppercase, lowercase, and number
            </Text>
          </>
        )}

        <TouchableOpacity
          style={[styles.button, busy && styles.buttonDisabled]}
          onPress={codeSent ? resetPassword : sendCode}
          disabled={busy}
        >
          {busy ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.buttonText}>{codeSent ? 'Change Password' : 'Send Code'}</Text>
          )}
        </TouchableOpacity>

        {codeSent && (
          <TouchableOpacity onPress={() => setCodeSent(false)} style={styles.linkButton}>
            <Text style={styles.linkText}>Didn't get a code?</Text>
          </TouchableOpacity>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f5f5f5' },
  content: { flexGrow: 1, padding: 20, justifyContent: 'center' },
  title: { fontSize: 28, fontWeight: 'bold', color: '#333', marginBottom: 8 },
  subtitle: { fontSize: 16, color: '#666', marginBottom: 24, lineHeight: 22 },
  input: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 8,
    padding: 16,
    fontSize: 16,
    marginBottom: 12,
  },
  hint: { fontSize: 12, color: '#999', marginBottom: 12 },
  button: { backgroundColor: '#007AFF', borderRadius: 8, padding: 16, alignItems: 'center' },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  linkButton: { marginTop: 18, alignItems: 'center' },
  linkText: { color: '#007AFF', fontSize: 15 },
});
