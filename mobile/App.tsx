import React, { useEffect, useRef, useState } from 'react';
import { NavigationContainer } from '@react-navigation/native';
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
import AsyncStorage from '@react-native-async-storage/async-storage';
import { View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useFonts } from 'expo-font';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Figtree_400Regular } from '@expo-google-fonts/figtree/400Regular';
import { Figtree_600SemiBold } from '@expo-google-fonts/figtree/600SemiBold';
import { Figtree_800ExtraBold } from '@expo-google-fonts/figtree/800ExtraBold';
import { Loading } from './src/components/ui';
import { colors, fonts } from './src/theme';
import { authApi } from './src/services/api';

const Stack = createNativeStackNavigator<RootStackParamList>();

export default function App() {
  const navigationRef = useRef<any>(null);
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

  useEffect(() => {
    // Stay signed in between launches while the saved token is still valid
    const restoreSession = async () => {
      const token = await authApi.getToken();
      if (!token) return setInitialRoute('Login');
      try {
        const user = await authApi.getProfile();
        await AsyncStorage.setItem('user', JSON.stringify(user));
      } catch (error: any) {
        if (error.response?.status === 401) {
          await authApi.logout();
          await AsyncStorage.removeItem('user');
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

          // Navigate to order detail if notification contains orderId
          const data = response.notification.request.content.data;
          if (data.orderId && navigationRef.current) {
            navigationRef.current.navigate('OrderDetail', {
              orderId: data.orderId,
            });
          }
        },
      );

    // Cleanup listeners on unmount
    return () => {
      if (notificationListener.current) {
        notificationListener.current.remove();
      }
      if (responseListener.current) {
        responseListener.current.remove();
      }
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
    <NavigationContainer ref={navigationRef}>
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
