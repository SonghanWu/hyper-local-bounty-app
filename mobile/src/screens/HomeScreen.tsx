import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Alert,
  ScrollView,
  ActivityIndicator,
  Modal,
  TextInput,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/types';
import websocketService, { NearbyUser } from '../services/websocket.service';
import locationService, { UserLocation } from '../services/location.service';
import geofencingService from '../services/geofencing.service';
import api from '../services/api';
import { getPaymentsConfig, payForOrder, PaymentsConfig } from '../services/payments';
import { handleEmailNotVerified } from '../utils/verifyEmail';

type HomeScreenNavigationProp = NativeStackNavigationProp<RootStackParamList, 'Home'>;

interface Props {
  navigation: HomeScreenNavigationProp;
}

interface Order {
  id: string;
  title: string;
  description: string;
  rewardAmount: number;
  status: string;
  latitude: number;
  longitude: number;
  distance: number;
  createdAt: string;
}

export default function HomeScreen({ navigation }: Props) {
  const [isConnected, setIsConnected] = useState(false);
  const [isTracking, setIsTracking] = useState(false);
  const [currentLocation, setCurrentLocation] = useState<UserLocation | null>(null);
  const [nearbyUsers, setNearbyUsers] = useState<NearbyUser[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [userName, setUserName] = useState('');
  const [searchRadius, setSearchRadius] = useState(1000); // Default 1km
  const [nearbyOrders, setNearbyOrders] = useState<Order[]>([]);
  const [orderSearchRadius, setOrderSearchRadius] = useState(1000); // Default 1km for orders

  // iOS can't present Stripe's PaymentSheet while our modal is still sliding
  // away; if it tries, the modal gets stuck and won't open again. So after
  // closing the modal we wait for it to finish dismissing before paying.
  const modalDismissed = useRef<(() => void) | null>(null);
  const closePostOrderModalAndWait = () =>
    new Promise<void>((resolve) => {
      const done = () => {
        modalDismissed.current = null;
        resolve();
      };
      modalDismissed.current = done;
      setShowPostOrderModal(false);
      // onDismiss is iOS-only; also cap the wait in case it never fires.
      setTimeout(done, Platform.OS === 'ios' ? 1000 : 350);
    });

  // Post Order Modal state
  const [showPostOrderModal, setShowPostOrderModal] = useState(false);
  const [orderTitle, setOrderTitle] = useState('');
  const [orderDescription, setOrderDescription] = useState('');
  const [orderReward, setOrderReward] = useState('');
  const [payments, setPayments] = useState<PaymentsConfig | null>(null);

  useEffect(() => {
    initializeServices();
    loadUserInfo();
    getPaymentsConfig().then(setPayments).catch(() => {});

    return () => {
      // Cleanup on unmount
      locationService.stopTracking();
      websocketService.disconnect();
    };
  }, []);

  const loadUserInfo = async () => {
    try {
      const user = await AsyncStorage.getItem('user');
      if (user) {
        const userData = JSON.parse(user);
        setUserName(userData.name || 'User');
      }
    } catch (error) {
      console.error('Failed to load user info:', error);
    }
  };

  const initializeServices = async () => {
    setIsLoading(true);

    // Initialize geofencing notifications
    await geofencingService.initialize();

    // Connect WebSocket
    const connected = await websocketService.connect();
    setIsConnected(connected);

    if (!connected) {
      Alert.alert('Connection Error', 'Failed to connect to server');
      setIsLoading(false);
      return;
    }

    // Request location permissions
    const hasPermission = await locationService.requestPermissions();
    if (!hasPermission) {
      Alert.alert(
        'Location Permission Required',
        'PinGig needs your location to show tasks near you and to place the tasks you post.'
      );
      setIsLoading(false);
      return;
    }

    // Get current location
    const location = await locationService.getCurrentLocation();
    if (location) {
      setCurrentLocation(location);
    }

    setIsLoading(false);
  };

  const handleStartTracking = async () => {
    const success = await locationService.startTracking();
    if (success) {
      setIsTracking(true);
      Alert.alert('Location sharing is on', 'We will notify you about new tasks near you.');
    } else {
      Alert.alert('Error', 'Could not read your location. Check location access in Settings.');
    }
  };

  const handleStopTracking = () => {
    locationService.stopTracking();
    setIsTracking(false);
  };

  const handleFindNearbyUsers = async () => {
    if (!currentLocation) {
      Alert.alert('Error', 'Current location not available');
      return;
    }

    setIsLoading(true);
    const response = await websocketService.getNearbyUsers(
      currentLocation.latitude,
      currentLocation.longitude,
      searchRadius
    );

    if (response.success) {
      setNearbyUsers(response.users);
      if (response.users.length === 0) {
        Alert.alert('No Nearby Users', `No users found within ${searchRadius >= 1000 ? searchRadius / 1000 + 'km' : searchRadius + 'm'}`);
      }
    } else {
      Alert.alert('Error', response.error || 'Failed to get nearby users');
    }
    setIsLoading(false);
  };

  const handleRefreshLocation = async () => {
    setIsLoading(true);
    const location = await locationService.getCurrentLocation();
    if (location) {
      setCurrentLocation(location);
      // Update location on server
      await websocketService.updateLocation(location.latitude, location.longitude);
      Alert.alert('Success', 'Location updated');
    } else {
      Alert.alert('Error', 'Failed to get current location');
    }
    setIsLoading(false);
  };

  const handleFindNearbyOrders = async () => {
    if (!currentLocation) {
      Alert.alert('Error', 'Current location not available');
      return;
    }

    setIsLoading(true);
    try {
      const response = await api.get('/orders/nearby', {
        params: {
          latitude: currentLocation.latitude,
          longitude: currentLocation.longitude,
          radius: orderSearchRadius,
        },
      });

      if (response.data.success) {
        setNearbyOrders(response.data.orders);
        if (response.data.orders.length === 0) {
          Alert.alert(
            'No Nearby Orders',
            `No orders found within ${orderSearchRadius >= 1000 ? orderSearchRadius / 1000 + 'km' : orderSearchRadius + 'm'}`
          );
        }
      }
    } catch (error: any) {
      Alert.alert('Error', error.response?.data?.message || 'Failed to get nearby orders');
    }
    setIsLoading(false);
  };

  const handlePostOrder = async () => {
    if (!currentLocation) {
      Alert.alert('Error', 'Your location is not available. Allow location access in Settings.');
      return;
    }

    if (!orderTitle.trim() || !orderReward.trim()) {
      Alert.alert('Error', 'Please fill in title and reward amount');
      return;
    }

    const rewardAmount = parseFloat(orderReward);
    if (isNaN(rewardAmount) || rewardAmount <= 0) {
      Alert.alert('Error', 'Please enter a valid reward amount');
      return;
    }

    setIsLoading(true);
    try {
      const response = await api.post('/orders', {
        title: orderTitle.trim(),
        description: orderDescription.trim(),
        rewardAmount,
        latitude: currentLocation.latitude,
        longitude: currentLocation.longitude,
      });

      if (response.data.success) {
        const createdOrder = response.data.order;

        // Start geofencing monitoring for requester
        geofencingService.startMonitoring(
          createdOrder.id,
          { latitude: createdOrder.latitude, longitude: createdOrder.longitude },
          createdOrder.title,
          500 // 500 meters alert distance
        );

        await closePostOrderModalAndWait();
        if (createdOrder.paymentStatus === 'REQUIRES_PAYMENT') {
          const result = await payForOrder(createdOrder.id);
          if (result === 'paid') {
            Alert.alert('Task posted', 'Payment received. Your task is now visible to helpers nearby.');
          } else {
            Alert.alert(
              'Payment needed',
              'Your task is saved but hidden until you pay. Open it from My Orders to finish paying.',
            );
          }
        } else {
          Alert.alert('Success', 'Order posted successfully!');
        }
        // Clear form
        setOrderTitle('');
        setOrderDescription('');
        setOrderReward('');
      }
    } catch (error: any) {
      if (handleEmailNotVerified(error, navigation)) {
        setShowPostOrderModal(false);
        setIsLoading(false);
        return;
      }
      console.error('Post order error:', error);
      const errorMessage = error.response?.data?.message || error.message || 'Failed to post order';

      // Use friendlier title for insufficient balance
      if (errorMessage.includes('Insufficient balance')) {
        Alert.alert('Insufficient Balance', errorMessage);
      } else {
        Alert.alert('Error', errorMessage);
      }
    }
    setIsLoading(false);
  };

  const handleLogout = async () => {
    Alert.alert('Logout', 'Are you sure you want to logout?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Logout',
        style: 'destructive',
        onPress: async () => {
          // Stop tracking
          locationService.stopTracking();

          // Send logout event to disable push notifications
          await websocketService.logout();

          // Disconnect WebSocket
          websocketService.disconnect();

          // Clear storage
          await AsyncStorage.removeItem('user');

          // Clear token from SecureStore (used by api.ts and websocket)
          const SecureStore = await import('expo-secure-store');
          await SecureStore.deleteItemAsync('token');

          // Navigate to Login
          navigation.reset({
            index: 0,
            routes: [{ name: 'Login' }],
          });
        },
      },
    ]);
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView style={styles.container}>
        {/* Header */}
        <View style={styles.header}>
          <Text style={styles.title}>Welcome, {userName}!</Text>
          <TouchableOpacity onPress={handleLogout} style={styles.logoutButton}>
            <Text style={styles.logoutText}>Logout</Text>
          </TouchableOpacity>
        </View>

        {/* Only shown when something is wrong */}
        {!isConnected && !isLoading && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Can't reach PinGig</Text>
            <Text style={styles.locationText}>Check your internet connection and try again.</Text>
            <TouchableOpacity style={styles.secondaryButton} onPress={initializeServices}>
              <Text style={styles.secondaryButtonText}>Try Again</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Post Order Button */}
        <View style={styles.card}>
          <TouchableOpacity
            style={styles.postOrderButton}
            onPress={() => {
              console.log('Post Order button clicked');
              setShowPostOrderModal(true);
            }}
            disabled={!isConnected || isLoading}
          >
            <Text style={styles.postOrderButtonText}>
              📝 Post a New Order
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.mapButton}
            onPress={() => navigation.navigate('Map')}
          >
            <Text style={styles.mapButtonText}>🗺️ Map View</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.myOrdersButton}
            onPress={() => navigation.navigate('MyOrders')}
          >
            <Text style={styles.myOrdersButtonText}>📋 My Orders</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.walletButton}
            onPress={() => navigation.navigate('Wallet')}
          >
            <Text style={styles.walletButtonText}>💰 My Wallet</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.profileButton}
            onPress={() => navigation.navigate('Profile')}
          >
            <Text style={styles.profileButtonText}>⚙️ Profile</Text>
          </TouchableOpacity>
        </View>

        {/* Current Location */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Your Location</Text>
          <Text style={styles.locationText}>
            {currentLocation
              ? 'Found. Tasks you post are placed here.'
              : 'Not available. Allow location access in Settings to find and post tasks.'}
          </Text>
          <TouchableOpacity
            style={styles.secondaryButton}
            onPress={handleRefreshLocation}
            disabled={isLoading}
          >
            <Text style={styles.secondaryButtonText}>
              {isLoading ? 'Refreshing...' : 'Refresh Location'}
            </Text>
          </TouchableOpacity>
        </View>

        {/* Location Tracking Controls */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Location Sharing</Text>
          <View style={styles.statusIndicator}>
            <View
              style={[
                styles.statusDot,
                { backgroundColor: isTracking ? '#4CAF50' : '#9E9E9E' },
              ]}
            />
            <Text style={styles.statusText}>
              {isTracking ? 'On while the app is open' : 'Off'}
            </Text>
          </View>
          <TouchableOpacity
            style={[styles.button, isTracking && styles.stopButton]}
            onPress={isTracking ? handleStopTracking : handleStartTracking}
            disabled={!isConnected}
          >
            <Text style={styles.buttonText}>
              {isTracking ? 'Turn Off' : 'Turn On'}
            </Text>
          </TouchableOpacity>
        </View>

        {/* Nearby Users - Commented out for future use */}
        {/*
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Nearby Users</Text>
          <Text style={styles.sectionLabel}>Search Radius:</Text>
          <View style={styles.radiusButtons}>
            {[500, 1000, 2000, 5000, 10000].map((radius) => (
              <TouchableOpacity
                key={radius}
                style={[
                  styles.radiusButton,
                  searchRadius === radius && styles.radiusButtonActive,
                ]}
                onPress={() => setSearchRadius(radius)}
              >
                <Text
                  style={[
                    styles.radiusButtonText,
                    searchRadius === radius && styles.radiusButtonTextActive,
                  ]}
                >
                  {radius >= 1000 ? `${radius / 1000}km` : `${radius}m`}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <TouchableOpacity
            style={styles.button}
            onPress={handleFindNearbyUsers}
            disabled={!isConnected || isLoading}
          >
            <Text style={styles.buttonText}>Find Nearby Users</Text>
          </TouchableOpacity>
          {isLoading && <ActivityIndicator size="small" color="#007AFF" style={styles.loader} />}
          {nearbyUsers.length > 0 && (
            <View style={styles.usersList}>
              <Text style={styles.usersCount}>Found {nearbyUsers.length} user(s)</Text>
              {nearbyUsers.map((user, index) => (
                <View key={user.member} style={styles.userItem}>
                  <Text style={styles.userNumber}>#{index + 1}</Text>
                  <View style={styles.userInfo}>
                    <Text style={styles.userDistance}>
                      {parseFloat(user.distance).toFixed(1)}m away
                    </Text>
                  </View>
                </View>
              ))}
            </View>
          )}
        </View>
        */}

        {/* Nearby Orders */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Nearby Orders</Text>
          <Text style={styles.sectionLabel}>Search Radius:</Text>
          <View style={styles.radiusButtons}>
            {[500, 1000, 2000, 5000, 10000].map((radius) => (
              <TouchableOpacity
                key={radius}
                style={[
                  styles.radiusButton,
                  orderSearchRadius === radius && styles.radiusButtonActive,
                ]}
                onPress={() => setOrderSearchRadius(radius)}
              >
                <Text
                  style={[
                    styles.radiusButtonText,
                    orderSearchRadius === radius && styles.radiusButtonTextActive,
                  ]}
                >
                  {radius >= 1000 ? `${radius / 1000}km` : `${radius}m`}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <TouchableOpacity
            style={styles.button}
            onPress={handleFindNearbyOrders}
            disabled={!isConnected || isLoading}
          >
            <Text style={styles.buttonText}>Find Nearby Orders</Text>
          </TouchableOpacity>
          {isLoading && <ActivityIndicator size="small" color="#007AFF" style={styles.loader} />}
          {nearbyOrders.length > 0 && (
            <View style={styles.ordersList}>
              <Text style={styles.ordersCount}>Found {nearbyOrders.length} order(s)</Text>
              {nearbyOrders.map((order, index) => (
                <TouchableOpacity
                  key={order.id}
                  style={styles.orderItem}
                  onPress={() => navigation.navigate('OrderDetail', { orderId: order.id })}
                >
                  <View style={styles.orderHeader}>
                    <Text style={styles.orderNumber}>#{index + 1}</Text>
                    <Text style={styles.orderDistance}>
                      {order.distance.toFixed(0)}m away
                    </Text>
                  </View>
                  <Text style={styles.orderTitle}>{order.title}</Text>
                  <Text style={styles.orderDescription} numberOfLines={2}>
                    {order.description}
                  </Text>
                  <View style={styles.orderFooter}>
                    <Text style={styles.orderReward}>Reward: ${order.rewardAmount}</Text>
                    <Text style={styles.orderStatus}>{order.status}</Text>
                  </View>
                </TouchableOpacity>
              ))}
            </View>
          )}
        </View>
      </ScrollView>

      {/* Post Order Modal */}
      <Modal
        visible={showPostOrderModal}
        animationType="slide"
        transparent={true}
        onRequestClose={() => setShowPostOrderModal(false)}
        onDismiss={() => modalDismissed.current?.()}
        onShow={() => console.log('Post Order Modal opened')}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Post a New Order</Text>
              <TouchableOpacity onPress={() => setShowPostOrderModal(false)}>
                <Text style={styles.modalCloseButton}>✕</Text>
              </TouchableOpacity>
            </View>

            <ScrollView style={styles.modalForm}>
              <Text style={styles.formLabel}>Title *</Text>
              <TextInput
                style={styles.formInput}
                placeholder="e.g., Need a phone charger"
                value={orderTitle}
                onChangeText={setOrderTitle}
                maxLength={100}
              />

              <Text style={styles.formLabel}>Description (Optional)</Text>
              <TextInput
                style={[styles.formInput, styles.formTextArea]}
                placeholder="Describe what you need help with..."
                value={orderDescription}
                onChangeText={setOrderDescription}
                multiline
                numberOfLines={4}
                maxLength={500}
              />

              <Text style={styles.formLabel}>Reward Amount ($) *</Text>
              <TextInput
                style={styles.formInput}
                placeholder={`e.g., ${payments?.enabled ? Math.max(payments.minRewardUsd, 15) : 5}`}
                value={orderReward}
                onChangeText={setOrderReward}
                keyboardType="decimal-pad"
              />

              {payments?.enabled && (
                <Text style={styles.feeNote}>
                  ${payments.minRewardUsd}–${payments.maxRewardUsd ?? 200}. You pay the reward now and it is held until the
                  task is done. The helper receives it minus PinGig's {payments.platformFeePercentage}% fee.
                </Text>
              )}

              {currentLocation && (
                <View style={styles.locationInfo}>
                  <Text style={styles.locationInfoText}>
                    📍 Your task will be placed at your current location.
                  </Text>
                </View>
              )}

              <TouchableOpacity
                style={styles.submitButton}
                onPress={handlePostOrder}
                disabled={isLoading}
              >
                <Text style={styles.submitButtonText}>
                  {isLoading ? 'Posting...' : 'Post Order'}
                </Text>
              </TouchableOpacity>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F5F5F5',
  },
  container: {
    flex: 1,
    padding: 20,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 20,
  },
  title: {
    fontSize: 24,
    fontWeight: 'bold',
    color: '#333',
  },
  logoutButton: {
    paddingHorizontal: 15,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#F44336',
  },
  logoutText: {
    color: '#FFF',
    fontWeight: '600',
  },
  statusIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  statusDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginRight: 8,
  },
  statusText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#333',
  },
  card: {
    backgroundColor: '#FFF',
    borderRadius: 12,
    padding: 15,
    marginBottom: 15,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#333',
    marginBottom: 12,
  },
  locationText: {
    fontSize: 14,
    color: '#666',
    marginBottom: 4,
  },
  feeNote: {
    fontSize: 13,
    lineHeight: 18,
    color: '#666',
    marginTop: 8,
    marginBottom: 8,
  },
  button: {
    backgroundColor: '#007AFF',
    borderRadius: 8,
    padding: 15,
    alignItems: 'center',
    marginTop: 10,
  },
  stopButton: {
    backgroundColor: '#F44336',
  },
  buttonText: {
    color: '#FFF',
    fontSize: 16,
    fontWeight: '600',
  },
  secondaryButton: {
    backgroundColor: '#E0E0E0',
    borderRadius: 8,
    padding: 12,
    alignItems: 'center',
    marginTop: 10,
  },
  secondaryButtonText: {
    color: '#333',
    fontSize: 14,
    fontWeight: '600',
  },
  loader: {
    marginTop: 15,
  },
  sectionLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: '#666',
    marginBottom: 8,
    marginTop: 5,
  },
  radiusButtons: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 15,
  },
  radiusButton: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: '#F0F0F0',
    borderWidth: 1,
    borderColor: '#E0E0E0',
  },
  radiusButtonActive: {
    backgroundColor: '#007AFF',
    borderColor: '#007AFF',
  },
  radiusButtonText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#666',
  },
  radiusButtonTextActive: {
    color: '#FFF',
  },
  ordersList: {
    marginTop: 15,
  },
  ordersCount: {
    fontSize: 14,
    fontWeight: '600',
    color: '#666',
    marginBottom: 10,
  },
  orderItem: {
    backgroundColor: '#F5F5F5',
    borderRadius: 12,
    padding: 15,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#E0E0E0',
  },
  orderHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  orderNumber: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#007AFF',
  },
  orderDistance: {
    fontSize: 13,
    fontWeight: '600',
    color: '#FF9500',
  },
  orderTitle: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#333',
    marginBottom: 6,
  },
  orderDescription: {
    fontSize: 14,
    color: '#666',
    marginBottom: 10,
    lineHeight: 20,
  },
  orderFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  orderReward: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#4CAF50',
  },
  orderStatus: {
    fontSize: 12,
    fontWeight: '600',
    color: '#999',
    textTransform: 'uppercase',
  },
  postOrderButton: {
    backgroundColor: '#007AFF',
    borderRadius: 8,
    padding: 16,
    alignItems: 'center',
    marginBottom: 12,
  },
  postOrderButtonText: {
    color: '#FFF',
    fontSize: 16,
    fontWeight: 'bold',
  },
  mapButton: {
    backgroundColor: '#00BCD4',
    borderRadius: 8,
    padding: 16,
    alignItems: 'center',
    marginBottom: 12,
  },
  mapButtonText: {
    color: '#FFF',
    fontSize: 16,
    fontWeight: 'bold',
  },
  myOrdersButton: {
    backgroundColor: '#4CAF50',
    borderRadius: 8,
    padding: 16,
    alignItems: 'center',
  },
  myOrdersButtonText: {
    color: '#FFF',
    fontSize: 16,
    fontWeight: 'bold',
  },
  walletButton: {
    backgroundColor: '#FF9800',
    borderRadius: 8,
    padding: 16,
    alignItems: 'center',
    marginTop: 12,
  },
  walletButtonText: {
    color: '#FFF',
    fontSize: 16,
    fontWeight: 'bold',
  },
  profileButton: {
    backgroundColor: '#9C27B0',
    borderRadius: 8,
    padding: 16,
    alignItems: 'center',
    marginTop: 12,
  },
  profileButtonText: {
    color: '#FFF',
    fontSize: 16,
    fontWeight: 'bold',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'flex-end',
  },
  modalContent: {
    backgroundColor: '#FFF',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 20,
    height: '80%',
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 20,
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#333',
  },
  modalCloseButton: {
    fontSize: 28,
    color: '#666',
    fontWeight: '300',
  },
  modalForm: {
    flexGrow: 1,
  },
  formLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: '#333',
    marginBottom: 8,
    marginTop: 12,
  },
  formInput: {
    borderWidth: 1,
    borderColor: '#E0E0E0',
    borderRadius: 8,
    padding: 12,
    fontSize: 16,
    backgroundColor: '#F9F9F9',
  },
  formTextArea: {
    height: 100,
    textAlignVertical: 'top',
  },
  locationInfo: {
    backgroundColor: '#E3F2FD',
    padding: 12,
    borderRadius: 8,
    marginTop: 12,
  },
  locationInfoText: {
    fontSize: 13,
    color: '#1976D2',
  },
  submitButton: {
    backgroundColor: '#4CAF50',
    borderRadius: 8,
    padding: 16,
    alignItems: 'center',
    marginTop: 20,
    marginBottom: 20,
  },
  submitButtonText: {
    color: '#FFF',
    fontSize: 16,
    fontWeight: 'bold',
  },
  // Commented out styles for Nearby Users (for future use)
  /*
  usersList: {
    marginTop: 15,
  },
  usersCount: {
    fontSize: 14,
    fontWeight: '600',
    color: '#666',
    marginBottom: 10,
  },
  userItem: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F5F5F5',
    borderRadius: 8,
    padding: 12,
    marginBottom: 8,
  },
  userNumber: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#007AFF',
    marginRight: 12,
    width: 30,
  },
  userInfo: {
    flex: 1,
  },
  userDistance: {
    fontSize: 15,
    fontWeight: '600',
    color: '#333',
    marginBottom: 4,
  },
  userCoords: {
    fontSize: 12,
    color: '#999',
  },
  sectionLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: '#666',
    marginBottom: 8,
    marginTop: 5,
  },
  radiusButtons: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 15,
  },
  radiusButton: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: '#F0F0F0',
    borderWidth: 1,
    borderColor: '#E0E0E0',
  },
  radiusButtonActive: {
    backgroundColor: '#007AFF',
    borderColor: '#007AFF',
  },
  radiusButtonText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#666',
  },
  radiusButtonTextActive: {
    color: '#FFF',
  },
  */
});
