import React from 'react';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import HomeScreen from '../screens/HomeScreen';
import MapScreen from '../screens/MapScreen';
import MyOrdersScreen from '../screens/MyOrdersScreen';
import WalletScreen from '../screens/WalletScreen';
import ProfileScreen from '../screens/ProfileScreen';
import { colors, fonts } from '../theme';
import type { IconName } from '../components/ui';
import type { TabParamList } from './types';

const Tab = createBottomTabNavigator<TabParamList>();

const tab = (label: string, icon: IconName, selectedIcon: IconName) => ({
  title: label,
  tabBarIcon: ({ focused, color }: { focused: boolean; color: string }) => (
    <Ionicons name={focused ? selectedIcon : icon} size={24} color={color} />
  ),
});

export default function MainTabs() {
  const insets = useSafeAreaInsets();
  return (
    <Tab.Navigator
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.navy,
        tabBarInactiveTintColor: colors.muted,
        tabBarLabelStyle: { fontFamily: fonts.semibold, fontSize: 11 },
        // The bar has a fixed height, as in iOS's own apps
        tabBarAllowFontScaling: false,
        tabBarStyle: {
          height: 58 + insets.bottom,
          paddingTop: 4,
          backgroundColor: colors.white,
          borderTopColor: colors.line,
        },
      }}
    >
      <Tab.Screen name="Nearby" component={HomeScreen} options={tab('Nearby', 'compass-outline', 'compass')} />
      <Tab.Screen name="Map" component={MapScreen} options={tab('Map', 'map-outline', 'map')} />
      <Tab.Screen name="MyOrders" component={MyOrdersScreen} options={tab('My gigs', 'list-outline', 'list')} />
      <Tab.Screen name="Wallet" component={WalletScreen} options={tab('Wallet', 'wallet-outline', 'wallet')} />
      <Tab.Screen name="Profile" component={ProfileScreen} options={tab('Profile', 'person-outline', 'person')} />
    </Tab.Navigator>
  );
}
