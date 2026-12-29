import type { CompositeNavigationProp, NavigatorScreenParams } from '@react-navigation/native';
import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

export type TabParamList = {
  Nearby: undefined;
  Map: undefined;
  MyOrders: undefined;
  Wallet: undefined;
  Profile: undefined;
};

export type RootStackParamList = {
  Login: undefined;
  Register: undefined;
  ForgotPassword: { email?: string } | undefined;
  VerifyEmail: { email: string; codeSent?: boolean };
  /** The signed-in tabs */
  Home: NavigatorScreenParams<TabParamList> | undefined;
  /** tappedAt: opened from a notification, so load it again even if it is already open */
  OrderDetail: { orderId: string; tappedAt?: number };
  Chat: { orderId: string; orderTitle: string };
};

/** For screens inside the tabs, which also open screens of the root stack. */
export type TabNavigation = CompositeNavigationProp<
  BottomTabNavigationProp<TabParamList>,
  NativeStackNavigationProp<RootStackParamList>
>;

/** Leave the tabs for the sign-in screen. The tabs can't reset the stack above them. */
export function resetToLogin(navigation: TabNavigation) {
  navigation
    .getParent<NativeStackNavigationProp<RootStackParamList>>()
    ?.reset({ index: 0, routes: [{ name: 'Login' }] });
}
