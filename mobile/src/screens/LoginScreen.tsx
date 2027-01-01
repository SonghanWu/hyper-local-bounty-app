import React, { useEffect, useRef, useState } from 'react';
import {
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useIsFocused } from '@react-navigation/native';
import { StatusBar } from 'expo-status-bar';
import { rememberMe } from '../services/me';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/types';
import api, { authApi } from '../services/api';
import { takeDraftsBack } from '../services/chat-drafts';
import { newGigWords } from '../services/interrupted-edits';
import { inWords } from '../utils/showError';
import { justSentOne } from '../utils/verifyEmail';
import notificationService from '../services/notification.service';
import StreetMap from '../components/StreetMap';
import { Button, Field, FormError, goOn, useFormError } from '../components/ui';
import { colors, fonts, radius, type } from '../theme';

type LoginScreenNavigationProp = NativeStackNavigationProp<RootStackParamList, 'Login'>;

interface Props {
  navigation: LoginScreenNavigationProp;
}

export default function LoginScreen({ navigation }: Props) {
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [isPastHero, setIsPastHero] = useState(false);
  const heroBottom = useRef(Infinity);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useFormError();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const heroHeight = Math.max(260, Math.round(useWindowDimensions().height * 0.4));

  /** The keyboard's "go" gets past the busy button, and each extra try counts against them. */
  const trying = useRef(false);
  const passwordField = useRef<TextInput>(null);

  // Back from "Forgot password?": what was wrong before says nothing about the new one
  useEffect(() => {
    if (!focused || !error) return;
    setError(null);
    setPassword('');
  }, [focused]);

  const handleLogin = async () => {
    if (trying.current) return;
    if (!identifier || !password) {
      setError('Enter your email or phone and your password.');
      return;
    }

    setError(null);
    setLoading(true);
    trying.current = true;
    try {
      const response = await authApi.login({ identifier, password });

      // The token is already saved by api.ts
      await rememberMe(response.user);
      takeDraftsBack(response.user.id);
      newGigWords.takeBack(response.user.id);

      // Register for push notifications (non-blocking)
      notificationService.registerForPushNotifications().catch((error) => {
        console.error('Failed to register for push notifications:', error);
        // Don't block login if push notification registration fails
      });

      // Unverified accounts go to the code screen first
      if (response.user.emailVerified === false && response.user.email) {
        // One sent less than a minute ago is still valid
        const codeSent = await api.post('/auth/resend-verification').then(() => true, justSentOne);
        navigation.reset({
          index: 0,
          routes: [{ name: 'VerifyEmail', params: { email: response.user.email, codeSent } }],
        });
        return;
      }

      navigation.reset({
        index: 0,
        routes: [{ name: 'Home' }],
      });
    } catch (error: any) {
      console.log('✗ Login failed:', error.response?.data?.message || error.message);
      console.log('Error details:', JSON.stringify(error.response?.data, null, 2));
      setError(inWords(error));
    } finally {
      trying.current = false;
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      {focused && <StatusBar style={isPastHero ? 'dark' : 'light'} />}
      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
        bounces={false}
        // The clock stands on the white form then
        scrollEventThrottle={50}
        onScroll={({ nativeEvent }) => setIsPastHero(nativeEvent.contentOffset.y > heroBottom.current - insets.top)}
      >
        <View
          onLayout={({ nativeEvent }) => (heroBottom.current = nativeEvent.layout.height)}
          style={[styles.hero, { minHeight: heroHeight, paddingTop: insets.top + 16 }]}>
          <StreetMap />
          <View style={styles.brand}>
            <Image source={require('../../assets/logo.png')} style={styles.logo} />
            <Text style={styles.wordmark}>PinGig</Text>
          </View>
          <Text accessibilityRole="header" style={styles.headline}>Local help,{'\n'}on the map</Text>
        </View>

        <View style={[styles.form, { paddingBottom: insets.bottom + 16 }]}>
          <Field
            label="Email or phone"
            value={identifier}
            onChangeText={setIdentifier}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="username"
            textContentType="username"
            keyboardType="email-address"
            {...goOn(passwordField)}
          />
          <Field
            label="Password"
            value={password}
            onChangeText={setPassword}
            secret
            autoComplete="current-password"
            textContentType="password"
            onSubmitEditing={handleLogin}
            returnKeyType="go"
            ref={passwordField}
          />
          <FormError message={error} />
          <Button label="Log in" onPress={handleLogin} loading={loading} />
          <Button
            kind="link"
            label="Forgot password?"
            style={styles.forgot}
            onPress={() =>
              navigation.navigate('ForgotPassword', {
                email: identifier.includes('@') ? identifier.trim() : undefined,
              })
            }
          />
          <View style={styles.signUp}>
            <Text style={[type.small, styles.signUpText]}>New to PinGig?</Text>
            <Button
              kind="secondary"
              label="Create account"
              onPress={() => navigation.navigate('Register')}
            />
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.navy },
  scroll: { flexGrow: 1 },
  hero: { paddingHorizontal: 24, paddingBottom: 48, justifyContent: 'space-between' },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  logo: { width: 44, height: 44, borderRadius: 11, backgroundColor: colors.white },
  wordmark: { fontFamily: fonts.bold, fontSize: 22, lineHeight: 28, color: colors.white },
  headline: { fontFamily: fonts.bold, fontSize: 38, lineHeight: 42, color: colors.white },
  form: {
    flexGrow: 1,
    marginTop: -radius.sheet,
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    backgroundColor: colors.white,
    paddingHorizontal: 24,
    paddingTop: 28,
  },
  forgot: { marginTop: 8 },
  signUp: { marginTop: 'auto', paddingTop: 24, gap: 10 },
  signUpText: { textAlign: 'center' },
});
