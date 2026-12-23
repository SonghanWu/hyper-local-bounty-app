import React, { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/types';
import api from '../services/api';

interface Props {
  navigation: NativeStackNavigationProp<RootStackParamList, 'VerifyEmail'>;
  route: RouteProp<RootStackParamList, 'VerifyEmail'>;
}

export default function VerifyEmailScreen({ navigation, route }: Props) {
  const { email } = route.params;
  const [code, setCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [resending, setResending] = useState(false);

  const goHome = () => navigation.reset({ index: 0, routes: [{ name: 'Home' }] });

  const verify = async () => {
    if (!/^\d{6}$/.test(code)) {
      Alert.alert('Enter the code', 'The code is 6 digits.');
      return;
    }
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
      Alert.alert('Could not verify', error.response?.data?.message || 'Please try again.');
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
    <SafeAreaView style={styles.container}>
      <View style={styles.content}>
        <Text style={styles.title}>Verify your email</Text>
        <Text style={styles.subtitle}>
          We sent a 6-digit code to {email}. Enter it below to start posting and accepting tasks.
        </Text>

        <TextInput
          style={styles.codeInput}
          value={code}
          onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 6))}
          keyboardType="number-pad"
          textContentType="oneTimeCode"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="123456"
          autoFocus
        />

        <TouchableOpacity
          style={[styles.button, verifying && styles.buttonDisabled]}
          onPress={verify}
          disabled={verifying}
        >
          {verifying ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.buttonText}>Verify</Text>
          )}
        </TouchableOpacity>

        <TouchableOpacity onPress={resend} disabled={resending} style={styles.linkButton}>
          <Text style={styles.linkText}>{resending ? 'Sending...' : 'Resend code'}</Text>
        </TouchableOpacity>

        <TouchableOpacity onPress={goHome} style={styles.linkButton}>
          <Text style={styles.laterText}>I'll do this later</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  content: { flex: 1, padding: 24, justifyContent: 'center' },
  title: { fontSize: 28, fontWeight: 'bold', color: '#333', marginBottom: 12 },
  subtitle: { fontSize: 16, color: '#666', marginBottom: 32, lineHeight: 22 },
  codeInput: {
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 10,
    padding: 16,
    fontSize: 28,
    letterSpacing: 8,
    textAlign: 'center',
    marginBottom: 20,
  },
  button: {
    backgroundColor: '#007AFF',
    padding: 16,
    borderRadius: 10,
    alignItems: 'center',
  },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: '#fff', fontSize: 18, fontWeight: '600' },
  linkButton: { marginTop: 18, alignItems: 'center' },
  linkText: { color: '#007AFF', fontSize: 16 },
  laterText: { color: '#999', fontSize: 15 },
});
