import React, { useCallback, useRef, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { me } from '../services/me';
import { TabNavigation } from '../navigation/types';
import api from '../services/api';
import { serverNow } from '../utils/serverClock';
import { inWords, mayPass } from '../utils/showError';
import { formatTimestamp } from '../utils/dateFormatter';
import { useReload } from '../utils/useReload';
import { followMyGigs } from '../utils/followGig';
import { isConfirming } from '../services/payments';
import geofencingService from '../services/geofencing.service';
import { Button, Choices, GigRow, Loading, Message, useAnnounce, useLargeText } from '../components/ui';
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
  disputedAt?: string | null;
  chargebackAt?: string | null;
  cancelRequestedAt?: string | null;
  cancelDeclinedAt?: string | null;
  refundFailedAt?: string | null;
  requester: {
    id: string;
    name: string;
  };
  helper?: {
    id: string;
    name: string;
  };
}

const HOUR_MS = 60 * 60 * 1000;

type TabType = 'posted' | 'helping';

export default function MyOrdersScreen({ navigation }: Props) {
  const [myOrders, setMyOrders] = useState<Order[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const largeText = useLargeText();
  const [activeTab, setActiveTab] = useState<TabType>('posted');

  // An answer that took longer must not replace a newer one
  const [asked, shown] = [useRef(0), useRef(0)];

  const loadMyOrders = useCallback(async () => {
    const request = ++asked.current;
    let isDone = true;
    try {
      const followed = geofencingService.getMonitoredOrders();
      const askedAt = geofencingService.now();
      const response = await api.get('/orders/my-orders');
      const { id: userId } = await me();
      if (request < shown.current) return true;
      shown.current = request;
      const orders: Order[] = response.data.orders;
      setCurrentUserId(userId);
      setMyOrders(orders);
      followMyGigs(orders, userId, followed, askedAt);
      setFailed(null);
    } catch (error) {
      console.error('Failed to load orders:', error);
      if (request > shown.current) {
        setFailed(inWords(error));
        isDone = !mayPass(error);
      }
    }
    setRefreshing(false);
    return isDone;
  }, []);

  // Gigs change on other screens and other phones
  useReload(loadMyOrders);

  const posted = (myOrders ?? []).filter((order) => order.requester?.id === currentUserId);
  const helping = (myOrders ?? []).filter((order) => order.helper?.id === currentUserId);

  const emptyState = () => {
    // With gigs under the other tab the list is there, and the header says that it may be old
    if (failed && !myOrders?.length) {
      return (
        <Message
          icon="cloud-offline-outline"
          title="Couldn't load your gigs"
          problem
          body={failed}
        >
          <Button
            label="Try again"
            onPress={() => {
              setMyOrders(null);
              setFailed(null);
              loadMyOrders();
            }}
          />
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

  /** What it is waiting for, if that is this person. The gig's page says by when. */
  const toDo = (order: Order, tab = activeTab) => {
    if (order.status !== 'ACCEPTED') return null;
    if (order.disputedAt || order.cancelDeclinedAt) return 'In dispute: explain what happened';
    if (order.chargebackAt) {
      if (tab === 'posted') return 'Payment on hold: your bank is reviewing it';
      return order.doneAt ? "Payment on hold: the requester's bank is reviewing it" : 'Payment on hold: please pause the work';
    }
    if (tab === 'helping') {
      // After that it is cancelled without an answer
      const canAnswer = !!order.cancelRequestedAt && serverNow() < new Date(order.cancelRequestedAt).getTime() + 48 * HOUR_MS;
      return canAnswer ? 'The requester wants to cancel: please answer' : null;
    }
    if (!order.doneAt) return null;
    // Nothing to check any more: the helper is paid automatically
    if (serverNow() >= new Date(order.doneAt).getTime() + 72 * HOUR_MS) return null;
    return `${order.helper?.name} says it's done: please check`;
  };

  // The list opens on Posted, and an answer under Helping has a deadline
  const otherTab: TabType = activeTab === 'posted' ? 'helping' : 'posted';
  const waitingThere = (otherTab === 'posted' ? posted : helping).filter(
    // In a dispute they may have answered already, which the list doesn't know
    (order) => !order.chargebackAt && !order.disputedAt && !order.cancelDeclinedAt && toDo(order, otherTab),
  ).length;

  /** What waits for them has a deadline, so it isn't left below what is over. Otherwise the newest first, as they come. */
  const rank = (order: Order) => (toDo(order) ? 0 : order.status === 'PENDING' || order.status === 'ACCEPTED' ? 1 : 2);
  const sorted = [...(activeTab === 'posted' ? posted : helping)].sort((a, b) => rank(a) - rank(b));

  const describe = (order: Order) => {
    const waiting = toDo(order);
    if (waiting) return waiting;
    // Theirs to know, not to do: the team sends it another way
    if (activeTab === 'posted' && order.refundFailedAt) return "Your refund didn't reach your card";
    const when = formatTimestamp(order.createdAt);
    if (activeTab === 'helping') return `For ${order.requester.name}, posted ${when}`;
    return order.helper && order.status !== 'CANCELLED'
      ? `${order.helper.name} is your helper`
      : `Posted ${when}`;
  };

  const stale = failed && !!myOrders?.length && "Couldn't refresh. This may be out of date.";
  useAnnounce(stale);

  const header = (
    <View style={styles.header}>
      <Text accessibilityRole="header" style={type.title}>My gigs</Text>
      <Choices
        options={[
          { value: 'posted', label: `Posted (${posted.length})` },
          { value: 'helping', label: `Helping (${helping.length})` },
        ]}
        value={activeTab}
        onChange={setActiveTab}
      />
      {waitingThere > 0 && (
        <Button
          kind="link"
          label={`${waitingThere} ${waitingThere === 1 ? 'gig needs' : 'gigs need'} your answer under ${otherTab === 'posted' ? 'Posted' : 'Helping'}`}
          onPress={() => setActiveTab(otherTab)}
        />
      )}
      {!!stale && (
        <Text style={type.small} accessibilityLiveRegion="polite">
          {stale}
        </Text>
      )}
    </View>
  );

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      {!largeText && header}
      <FlatList
        // Each side starts at its top, where what was just posted or taken is
        key={activeTab}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        data={sorted}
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
        // With large text it would leave the gigs no room
        ListHeaderComponent={largeText ? <View style={styles.headerInList}>{header}</View> : null}
        ListEmptyComponent={emptyState()}
        renderItem={({ item }) => (
          <GigRow
            gig={{ ...item, description: undefined }}
            meta={describe(item)}
            isToDo={!!toDo(item)}
            showStatus
            confirming={isConfirming(item.id)}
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
  headerInList: { backgroundColor: colors.paper, borderBottomWidth: 1, borderBottomColor: colors.line },
  list: { flex: 1, backgroundColor: colors.white, borderTopWidth: 1, borderTopColor: colors.line },
  listContent: { flexGrow: 1 },
});
