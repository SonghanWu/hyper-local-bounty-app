import React, { useEffect, useRef, useState } from 'react';
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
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
import { Loading } from './src/components/ui';
import { colors, fonts } from './src/theme';
import { authApi, setSessionExpiredHandler } from './src/services/api';
import { clearSession, forgetPreviousInstall } from './src/services/session';
import { rememberMe } from './src/services/me';
import { untilReadable } from './src/utils/untilReadable';

const Stack = createNativeStackNavigator<RootStackParamList>();

export default function App() {
  const navigationRef = useNavigationContainerRef<RootStackParamList>();
  // A tapped notification waits here until the app has finished starting
  const tappedOrder = useRef<string | null>(null);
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

  const openTapped = (response: Notifications.NotificationResponse | null) => {
    const { identifier, content } = response?.notification.request ?? {};
    if (!identifier || identifier === handledTap.current) return;
    handledTap.current = identifier;
    if (typeof content?.data?.orderId !== 'string') return;
    tappedOrder.current = content.data.orderId;
    openTappedOrder();
  };

  const openTappedOrder = () => {
    const orderId = tappedOrder.current;
    if (!orderId || !navigationRef.isReady()) return;
    tappedOrder.current = null;
    // pop: back to an open gig page rather than a second one on top.
    // Not from the sign-in screens: there is nobody to show it to
    if (navigationRef.getRootState().routes[0].name === 'Home') {
      navigationRef.navigate('OrderDetail', { orderId, tappedAt: Date.now() }, { pop: true });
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
      try {
        await rememberMe(await authApi.getProfile());
      } catch (error: any) {
        if (error.response?.status === 401) {
          await clearSession();
          return setInitialRoute('Login');
        }
        // Offline or server trouble: keep the session, screens show their own errors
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

    setSessionExpiredHandler(async () => {
      // At launch, restoreSession decides where to go
      if (!navigationRef.isReady()) return;
      await clearSession();
      navigationRef.reset({ index: 0, routes: [{ name: 'Login' }] });
      Alert.alert('Please log in again', 'Your login has expired.');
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
  if (!initialRoute || (!fontsLoaded && !fontError)) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.white }}>
        <Loading />
      </View>
    );
  }

  return (
    <NavigationContainer ref={navigationRef} onReady={openTappedOrder}>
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
  );
}
