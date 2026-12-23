export type RootStackParamList = {
  Login: undefined;
  Register: undefined;
  VerifyEmail: { email: string };
  Home: undefined;
  Map: undefined;
  OrderDetail: { orderId: string };
  MyOrders: undefined;
  Wallet: undefined;
  Profile: undefined;
  Chat: { orderId: string; orderTitle: string };
};
