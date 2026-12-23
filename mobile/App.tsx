import React, { useEffect, useRef, useState } from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import * as Notifications from 'expo-notifications';
import LoginScreen from './src/screens/LoginScreen';
import RegisterScreen from './src/screens/RegisterScreen';
import ForgotPasswordScreen from './src/screens/ForgotPasswordScreen';
import VerifyEmailScreen from './src/screens/VerifyEmailScreen';
import HomeScreen from './src/screens/HomeScreen';
import MapScreen from './src/screens/MapScreen';
import OrderDetailScreen from './src/screens/OrderDetailScreen';
import MyOrdersScreen from './src/screens/MyOrdersScreen';
import WalletScreen from './src/screens/WalletScreen';
import ProfileScreen from './src/screens/ProfileScreen';
import ChatScreen from './src/screens/ChatScreen';
import { RootStackParamList } from './src/navigation/types';
import notificationService from './src/services/notification.service';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ActivityIndicator, View } from 'react-native';
import { authApi } from './src/services/api';

const Stack = createNativeStackNavigator<RootStackParamList>();

export default function App() {
  const navigationRef = useRef<any>(null);
  const notificationListener = useRef<any>(null);
  const responseListener = useRef<any>(null);
  // null while we check whether the user is still signed in
  const [initialRoute, setInitialRoute] = useState<'Login' | 'Home' | null>(null);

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

  if (!initialRoute) {
    return (
      <View style={{ flex: 1, justifyContent: 'center' }}>
        <ActivityIndicator size="large" color="#007AFF" />
      </View>
    );
  }

  return (
    <NavigationContainer ref={navigationRef}>
      <Stack.Navigator
        initialRouteName={initialRoute}
        screenOptions={{
          headerStyle: {
            backgroundColor: '#007AFF',
          },
          headerTintColor: '#fff',
          headerTitleStyle: {
            fontWeight: 'bold',
          },
        }}
      >
        <Stack.Screen
          name="Login"
          component={LoginScreen}
          options={{ headerShown: false }}
        />
        <Stack.Screen
          name="Register"
          component={RegisterScreen}
          options={{
            title: 'Create Account',
            headerBackTitle: 'Back',
          }}
        />
        <Stack.Screen
          name="ForgotPassword"
          component={ForgotPasswordScreen}
          options={{ title: 'Reset Password', headerBackTitle: 'Back' }}
        />
        <Stack.Screen
          name="VerifyEmail"
          component={VerifyEmailScreen}
          options={{ title: 'Verify Email', headerBackVisible: false }}
        />
        <Stack.Screen
          name="Home"
          component={HomeScreen}
          options={{
            headerShown: false,
          }}
        />
        <Stack.Screen
          name="Map"
          component={MapScreen}
          options={{
            title: 'Nearby Map',
          }}
        />
        <Stack.Screen
          name="OrderDetail"
          component={OrderDetailScreen}
          options={{
            title: 'Order Details',
          }}
        />
        <Stack.Screen
          name="MyOrders"
          component={MyOrdersScreen}
          options={{
            title: 'My Orders',
          }}
        />
        <Stack.Screen
          name="Wallet"
          component={WalletScreen}
          options={{
            title: 'My Wallet',
          }}
        />
        <Stack.Screen
          name="Profile"
          component={ProfileScreen}
          options={{
            title: 'Profile Settings',
          }}
        />
        <Stack.Screen
          name="Chat"
          component={ChatScreen}
          options={{
            title: 'Chat',
          }}
        />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
