import React, { useCallback, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { TabNavigation } from '../navigation/types';
import api from '../services/api';
import { formatRelativeTime } from '../utils/dateFormatter';
import { followGig } from '../utils/followGig';
import geofencingService from '../services/geofencing.service';
import { Button, Choices, GigRow, Loading, Message } from '../components/ui';
import { colors, type } from '../theme';

interface Props {
  navigation: TabNavigation;
}

interface Order {
  id: string;
  title: string;
  description: string;
  rewardAmount: number | string;
  status: string;
  paymentStatus?: string;
  latitude: number | string;
  longitude: number | string;
  createdAt: string;
  acceptedAt?: string;
  completedAt?: string;
  doneAt?: string | null;
  requester: {
    id: string;
    name: string;
  };
  helper?: {
    id: string;
    name: string;
  };
}

type TabType = 'posted' | 'helping';

export default function MyOrdersScreen({ navigation }: Props) {
  const [myOrders, setMyOrders] = useState<Order[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabType>('posted');

  const loadMyOrders = useCallback(async () => {
    try {
      const user = await AsyncStorage.getItem('user');
      const userId = user ? JSON.parse(user).id : '';
      setCurrentUserId(userId);
      const response = await api.get('/orders/my-orders');
      const orders: Order[] = response.data.orders;
      setMyOrders(orders);
      // Gigs may have ended, or gone to someone else, while the phone was offline
      for (const id of geofencingService.getMonitoredOrders()) {
        const gig = orders.find((order) => order.id === id);
        if (gig && userId) followGig(gig, userId);
        else geofencingService.stopMonitoring(id);
      }
      setFailed(false);
    } catch (error) {
      console.error('Failed to load orders:', error);
      setFailed(true);
    }
    setRefreshing(false);
  }, []);

  // Gigs change on other screens, so load them each time this tab opens
  useFocusEffect(
    useCallback(() => {
      loadMyOrders();
    }, [loadMyOrders]),
  );

  const posted = (myOrders ?? []).filter((order) => order.requester?.id === currentUserId);
  const helping = (myOrders ?? []).filter((order) => order.helper?.id === currentUserId);

  const emptyState = () => {
    if (failed) {
      return (
        <Message
          icon="cloud-offline-outline"
          title="Couldn't load your gigs"
          body="Check your connection and try again."
        >
          <Button label="Try again" onPress={loadMyOrders} />
        </Message>
      );
    }
    if (!myOrders) return <Loading />;
    return activeTab === 'posted' ? (
      <Message
        icon="megaphone-outline"
        title="You haven't posted a gig yet"
        body="Post one from Nearby and follow it here."
      >
        <Button label="Go to Nearby" onPress={() => navigation.navigate('Nearby')} />
      </Message>
    ) : (
      <Message
        icon="hand-left-outline"
        title="You're not helping with a gig yet"
        body="Accept one near you and it shows up here."
      >
        <Button label="Find gigs" onPress={() => navigation.navigate('Nearby')} />
      </Message>
    );
  };

  const describe = (order: Order) => {
    const when = formatRelativeTime(order.createdAt);
    if (activeTab === 'helping') return `For ${order.requester.name}, posted ${when.toLowerCase()}`;
    return order.helper
      ? `${order.helper.name} is your helper`
      : `Posted ${when.toLowerCase()}`;
  };

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <View style={styles.header}>
        <Text style={type.title}>My gigs</Text>
        <Choices
          options={[
            { value: 'posted', label: `Posted (${posted.length})` },
            { value: 'helping', label: `Helping (${helping.length})` },
          ]}
          value={activeTab}
          onChange={setActiveTab}
        />
      </View>
      <FlatList
        style={styles.list}
        contentContainerStyle={styles.listContent}
        data={activeTab === 'posted' ? posted : helping}
        keyExtractor={(order) => order.id}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              loadMyOrders();
            }}
            tintColor={colors.navy}
            colors={[colors.navy]}
          />
        }
        ListEmptyComponent={emptyState()}
        renderItem={({ item }) => (
          <GigRow
            gig={{ ...item, description: undefined }}
            meta={describe(item)}
            showStatus
            onPress={() => navigation.navigate('OrderDetail', { orderId: item.id })}
          />
        )}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  header: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 16, gap: 14 },
  list: { flex: 1, backgroundColor: colors.white, borderTopWidth: 1, borderTopColor: colors.line },
  listContent: { flexGrow: 1 },
});
