import React, { useEffect, useRef, useState } from 'react';
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import LoginScreen from './src/screens/LoginScreen';
import RegisterScreen from './src/screens/RegisterScreen';
import ForgotPasswordScreen from './src/screens/ForgotPasswordScreen';
import VerifyEmailScreen from './src/screens/VerifyEmailScreen';
import MainTabs from './src/navigation/MainTabs';
import OrderDetailScreen from './src/screens/OrderDetailScreen';
import ChatScreen from './src/screens/ChatScreen';
import { RootStackParamList } from './src/navigation/types';
import notificationService from './src/services/notification.service';
import { Alert, AppState, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useFonts } from 'expo-font';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Figtree_400Regular } from '@expo-google-fonts/figtree/400Regular';
import { Figtree_600SemiBold } from '@expo-google-fonts/figtree/600SemiBold';
import { Figtree_800ExtraBold } from '@expo-google-fonts/figtree/800ExtraBold';
import { StartScene } from './src/components/loading/LoadingScene';
import { colors, fonts } from './src/theme';
import { authApi, setSessionExpiredHandler } from './src/services/api';
import { clearSession, forgetPreviousInstall } from './src/services/session';
import { rememberMe } from './src/services/me';
import { untilReadable } from './src/utils/untilReadable';
import { alertsOneAtATime } from './src/utils/alerts';

/** How long the first screen waits for the server to confirm the saved login. */
const CHECK_LOGIN_MS = 1000;

const Stack = createNativeStackNavigator<RootStackParamList>();

export default function App() {
  const navigationRef = useNavigationContainerRef<RootStackParamList>();
  // A tapped notification waits here until the app has finished starting
  const tapped = useRef<{ orderId: string } | 'Wallet' | null>(null);
  const handledTap = useRef<string | null>(null);
  const notificationListener = useRef<any>(null);
  const responseListener = useRef<any>(null);
  // null while we check whether the user is still signed in
  const [initialRoute, setInitialRoute] = useState<'Login' | 'Home' | null>(null);

  const [fontsLoaded, fontError] = useFonts({
    Figtree_400Regular,
    Figtree_600SemiBold,
    Figtree_800ExtraBold,
    ...Ionicons.font,
  });

  // Before anything here has something to say
  useEffect(alertsOneAtATime, []);

  /** The login ended before there was a screen to leave. */
  const endedTooEarly = useRef(false);

  const sendToLogin = async () => {
    await clearSession({ expired: true });
    navigationRef.reset({ index: 0, routes: [{ name: 'Login' }] });
    Alert.alert('Please log in again', 'Your login has expired.');
  };

  const handleReady = () => {
    if (endedTooEarly.current) sendToLogin();
    else openWhatWasTapped();
  };

  const openTapped = (response: Notifications.NotificationResponse | null) => {
    const { identifier, content } = response?.notification.request ?? {};
    // The next distance warning about the same gig has the same identifier
    const tap = `${identifier} ${response?.notification.date}`;
    if (!identifier || tap === handledTap.current) return;
    handledTap.current = tap;
    // Or it is opened again when Android starts the screens over, as after a change of the text size
    notificationService.forgetLastResponse();
    const { orderId, type } = content?.data ?? {};
    if (typeof orderId === 'string') tapped.current = { orderId };
    // Payout news, which also says "Open Wallet" when something is wrong
    else if (typeof type === 'string' && /^PAYOUTS?_/.test(type)) tapped.current = 'Wallet';
    else return;
    openWhatWasTapped();
  };

  const openWhatWasTapped = () => {
    const target = tapped.current;
    if (!target || !navigationRef.isReady()) return;
    tapped.current = null;
    // pop: back to an open gig page rather than a second one on top.
    // Not from the sign-in screens: there is nobody to show it to
    if (navigationRef.getRootState().routes[0].name !== 'Home') return;
    if (target === 'Wallet') navigationRef.navigate('Home', { screen: 'Wallet' }, { pop: true });
    else {
      navigationRef.navigate('OrderDetail', { ...target, tappedAt: Date.now() }, { pop: true });
    }
  };

  useEffect(() => {
    // Stay signed in between launches while the saved token is still valid
    const restoreSession = async () => {
      await untilReadable(forgetPreviousInstall);
      const token = await untilReadable(authApi.getToken);
      if (!token) {
        notificationService.finishLoggingOut().catch(() => {});
        return setInitialRoute('Login');
      }
      const hasEnded = authApi
        .getProfile()
        .then(rememberMe)
        .then(() => false)
        // Offline or server trouble: keep the session, screens show their own errors
        .catch((error) => error.response?.status === 401);
      // On a slow network, don't make them look at a spinner: a login that turns
      // out to have ended later is handled as at any other time
      const isKnown = !!(await AsyncStorage.getItem('user').catch(() => null));
      const patience = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), CHECK_LOGIN_MS));
      if (await (isKnown ? Promise.race([hasEnded, patience]) : hasEnded)) {
        await clearSession({ expired: true });
        endedTooEarly.current = false;
        return setInitialRoute('Login');
      }
      setInitialRoute('Home');
      await notificationService.registerForPushNotifications();
    };

    restoreSession().catch((error) => {
      console.error('Failed to restore session:', error);
      setInitialRoute((route) => route ?? 'Login');
    });

    // Listen for notifications received while app is in foreground
    notificationListener.current =
      notificationService.addNotificationReceivedListener((notification) => {
        console.log('Notification received:', notification);
      });

    // Listen for user tapping on notifications
    responseListener.current =
      notificationService.addNotificationResponseReceivedListener(
        (response) => {
          console.log('Notification tapped:', response);
          openTapped(response);
        },
      );
    // The tap that started the app may have come before the listener
    openTapped(notificationService.getLastResponse());

    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') notificationService.registerIfAllowed().catch(() => {});
    });

    setSessionExpiredHandler(() => {
      // At launch, restoreSession decides where to go, unless it has just stopped waiting
      if (navigationRef.isReady()) sendToLogin();
      else endedTooEarly.current = true;
    });

    // Cleanup listeners on unmount
    return () => {
      if (notificationListener.current) {
        notificationListener.current.remove();
      }
      if (responseListener.current) {
        responseListener.current.remove();
      }
      appState.remove();
      setSessionExpiredHandler(null);
    };
  }, []);

  // A font that fails to load falls back to the system font
  const isReady = !!initialRoute && (fontsLoaded || !!fontError);

  return (
    <View style={{ flex: 1, backgroundColor: colors.white }}>
      {isReady && (
        <NavigationContainer ref={navigationRef} onReady={handleReady}>
          <StatusBar style="dark" />
          <Stack.Navigator
            initialRouteName={initialRoute}
            screenOptions={{
              headerStyle: { backgroundColor: colors.paper },
              headerShadowVisible: false,
              headerTintColor: colors.navy,
              headerTitleStyle: { fontFamily: fonts.bold, fontSize: 17 },
              headerBackTitle: 'Back',
              contentStyle: { backgroundColor: colors.paper },
            }}
          >
            <Stack.Screen name="Login" component={LoginScreen} options={{ headerShown: false }} />
            <Stack.Screen name="Register" component={RegisterScreen} options={{ title: '' }} />
            <Stack.Screen name="ForgotPassword" component={ForgotPasswordScreen} options={{ title: '' }} />
            <Stack.Screen
              name="VerifyEmail"
              component={VerifyEmailScreen}
              options={{ title: '', headerBackVisible: false }}
            />
            <Stack.Screen name="Home" component={MainTabs} options={{ headerShown: false }} />
            <Stack.Screen name="OrderDetail" component={OrderDetailScreen} options={{ title: 'Gig' }} />
            <Stack.Screen name="Chat" component={ChatScreen} options={{ title: 'Chat' }} />
          </Stack.Navigator>
        </NavigationContainer>
      )}
      <StartScene ready={isReady} />
    </View>
  );
}
