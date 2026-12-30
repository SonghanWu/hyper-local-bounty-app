import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, FlatList, Linking, Platform, RefreshControl, StyleSheet, Switch, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { me } from '../services/me';
import { TabNavigation } from '../navigation/types';
import websocketService from '../services/websocket.service';
import locationService, { UserLocation } from '../services/location.service';
import geofencingService from '../services/geofencing.service';
import api from '../services/api';
import { currentLogin } from '../services/login';
import { isDemoAccount } from '../utils/demo';
import { getPaymentsConfig, payForOrder, PaymentsConfig } from '../services/payments';
import { handleEmailNotVerified } from '../utils/verifyEmail';
import { formatDistance } from '../utils/format';
import { distanceBetween } from '../utils/distance';
import { followMyGigs } from '../utils/followGig';
import { formatRelativeTime } from '../utils/dateFormatter';
import GigFormSheet, { GigDraft } from '../components/GigFormSheet';
import { Button, Choices, GigRow, Loading, Message } from '../components/ui';
import { colors, type } from '../theme';
import { isAnswerLost, isLoginExpired, showError } from '../utils/showError';
import { useReload } from '../utils/useReload';
import { uuid } from '../utils/uuid';

interface Props {
  navigation: TabNavigation;
}

interface NearbyGig {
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

const RADII = [500, 1000, 2000, 5000, 10000];
/** Moving less than this doesn't change which gigs are near. */
const SAME_PLACE_METERS = 25;
/** With only approximate location allowed, phones are off by a mile or more. */
const ROUGH_METERS = 500;
/** After a lost answer, the same words again this soon mean the same gig. */
const SAME_GIG_MS = 10 * 60 * 1000;
const MAX_RADIUS = RADII[RADII.length - 1];

export default function HomeScreen({ navigation }: Props) {
  const [isConnected, setIsConnected] = useState(false);
  const [isStarting, setIsStarting] = useState(true);
  const [isTracking, setIsTracking] = useState(false);
  /** Whether the server may know where they last opened the app. */
  const [wantsAlerts, setWantsAlerts] = useState(true);
  const [currentLocation, setCurrentLocation] = useState<UserLocation | null>(null);
  const locationRef = useRef<UserLocation | null>(null);
  // Where the list was searched from; stays put while the phone does
  const [searchFrom, setSearchFrom] = useState<UserLocation | null>(null);
  const starting = useRef(false);
  const [locationDenied, setLocationDenied] = useState(false);
  const [searchRadius, setSearchRadius] = useState(1000); // Default 1km
  const [gigs, setGigs] = useState<NearbyGig[] | null>(null);
  /** The distance the list was searched with, which can be older than the chosen one. */
  const [gigsRadius, setGigsRadius] = useState(searchRadius);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [showPostForm, setShowPostForm] = useState(false);
  const [isPosting, setIsPosting] = useState(false);
  const [payments, setPayments] = useState<PaymentsConfig | null>(null);
  const [isDemo, setIsDemo] = useState(false);
  /** Counts up when the form is closed, so a gig still looking for its place isn't posted. */
  const formClosed = useRef(0);
  const sheetDismissed = useRef<(() => void) | null>(null);
  // Only the newest search may update the list
  const latestSearch = useRef(0);
  const posting = useRef<{ content: string; id: string; lostAt?: number } | null>(null);

  useEffect(() => {
    start();
    // Also when the connection only succeeds later, e.g. after a start offline
    const handleConnect = () => {
      setIsConnected(true);
      // The phone may have found itself before the connection was up
      locationService.reportLatest();
      if (!starting.current && !locationRef.current) locate();
      followMine();
    };
    locationService.isSwitchedOff().then((off) => {
      setWantsAlerts(!off);
      // The server may not have heard of it yet, or got a position from another phone
      if (off) locationService.forgetPosition();
    });
    websocketService.on('connect', handleConnect);
    const appState = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      locateAgain();
      followMine();
    });

    return () => {
      websocketService.off('connect', handleConnect);
      appState.remove();
      // Cleanup on unmount
      locationService.stopTracking();
      websocketService.disconnect();
    };
  }, []);

  const start = async () => {
    starting.current = true;
    setIsStarting(true);
    // The list needs no live connection, so neither waits for the other
    const connecting = websocketService.connect().then(setIsConnected);
    // Neither for notifications, except when the phone still has to ask about
    // both: one question at a time
    const askingForNotifications = geofencingService.initialize();
    if (!(await locationService.isAllowed())) await askingForNotifications;
    await Promise.all([connecting, locate()]);
    starting.current = false;
    setIsStarting(false);
  };

  /** They may be somewhere else by now, or have allowed location in Settings. */
  const locateAgain = async () => {
    if (starting.current) return;
    if (await locationService.isAllowed()) return void locate();
    forgetPosition();
  };

  /** Location was taken away in Settings. */
  const forgetPosition = () => {
    locationService.forgetPosition();
    setIsTracking(false);
  };

  const stopSharing = () => {
    locationService.stopSharing();
    setIsTracking(false);
    setWantsAlerts(false);
  };

  const locate = async () => {
    const hasPermission = await locationService.requestPermissions();
    setLocationDenied(!hasPermission);
    if (!hasPermission) {
      forgetPosition();
      return null;
    }
    return locationService.locate((location) => {
      locationRef.current = location;
      setCurrentLocation(location);
      setSearchFrom((from) =>
        from && distanceBetween(from, location) < SAME_PLACE_METERS ? from : location,
      );
      if (!location.approximate) locationService.reportOnce(location);
    });
  };

  const hasList = useRef(false);
  const loadGigs = useCallback(async (location: UserLocation, radius: number, quietly = false) => {
    const search = ++latestSearch.current;
    try {
      const response = await api.get('/orders/nearby', {
        params: { latitude: location.latitude, longitude: location.longitude, radius },
      });
      if (search !== latestSearch.current) return;
      setGigs(response.data.orders);
      setGigsRadius(radius);
      setLoadError(null);
      hasList.current = true;
    } catch (error: any) {
      // They asked for nothing, and the list they are looking at is still of use
      if (search !== latestSearch.current || (quietly && hasList.current)) return;
      hasList.current = false;
      setLoadError(error.response?.data?.message || 'Check your connection and try again.');
    }
  }, []);

  // Rules like the smallest reward; asked again if the app started offline
  useFocusEffect(
    useCallback(() => {
      getPaymentsConfig().then(setPayments).catch(() => {});
      isDemoAccount().then(setIsDemo);
      locateAgain();
    }, []),
  );

  // Search again whenever this tab opens, the location is found, the distance changes or the connection returns
  useReload(
    useCallback((quietly?: boolean) => {
      if (searchFrom) loadGigs(searchFrom, searchRadius, quietly);
    }, [searchFrom, searchRadius, loadGigs]),
  );

  const handleRefresh = async () => {
    setIsRefreshing(true);
    const location = await locate();
    if (location) await loadGigs(location, searchRadius);
    setIsRefreshing(false);
  };

  const handleRetryLocation = async () => {
    setIsStarting(true);
    await locate();
    setIsStarting(false);
  };

  const handleAlertsChange = async (on: boolean) => {
    if (!on) return stopSharing();
    setWantsAlerts(true);
    await locationService.forgetChoice();
    await locate();
  };

  const handleTrackingChange = async (on: boolean) => {
    if (!on) {
      stopSharing();
      return;
    }
    const success = await locationService.startTracking();
    setIsTracking(success);
    if (!success) {
      Alert.alert('Location not available', 'Check location access in Settings.');
      return;
    }
    setWantsAlerts(true);
    followMine();
  };

  /** Distance alerts for gigs from before the app was opened, and none for those given up elsewhere. */
  const followMine = async () => {
    if (!locationService.isLocationTracking()) return;
    const login = currentLogin();
    const followed = geofencingService.getMonitoredOrders();
    try {
      const [{ data }, { id }] = await Promise.all([api.get('/orders/my-orders'), me()]);
      if (login === currentLogin()) followMyGigs(data.orders, id, followed);
    } catch (error) {
      console.log('Could not look up the gigs to follow:', error);
    }
  };

  // iOS can't present Stripe's PaymentSheet (or an alert) while our own sheet
  // is still sliding away: the sheet gets stuck and won't open again.
  const closePostForm = () =>
    new Promise<void>((resolve) => {
      // onDismiss is iOS-only; also cap the wait in case it never fires
      const timer = setTimeout(resolve, Platform.OS === 'ios' ? 1000 : 350);
      sheetDismissed.current = () => {
        clearTimeout(timer);
        resolve();
      };
      setShowPostForm(false);
    });

  const handlePostGig = async (draft: GigDraft): Promise<boolean> => {
    setIsPosting(true);
    // Helpers walk to this spot, so it can't be where the phone was a while ago
    const attempt = formClosed.current;
    const location = await locationService.getCurrentLocation();
    if (attempt !== formClosed.current) {
      setIsPosting(false);
      return false;
    }
    if (!location) {
      setIsPosting(false);
      if (currentLocation) {
        Alert.alert("Can't find your exact location", 'Move closer to a window or outside, then try again.');
      } else {
        Alert.alert('Location needed', 'Allow location access in Settings, so helpers can find your gig.');
      }
      return false;
    }

    try {
      // The same gig again after a lost answer keeps its id, so it is posted once
      const content = JSON.stringify(draft);
      const { lostAt } = posting.current ?? {};
      if (posting.current?.content !== content || (lostAt && Date.now() - lostAt > SAME_GIG_MS)) posting.current = { content, id: uuid() };
      const post = () =>
        api.post('/orders', {
          id: posting.current!.id,
          ...draft,
          latitude: location.latitude,
          longitude: location.longitude,
        });
      let response = await post();
      const { status, paymentStatus } = response.data.order ?? {};
      if (status === 'CANCELLED' || paymentStatus === 'PAID') {
        // It had arrived, and they found it and cancelled or paid it since: this is a new one
        posting.current = { content, id: uuid() };
        response = await post();
      }

      if (response.data.success) {
        const createdOrder = response.data.order;
        posting.current = null;

        // Start geofencing monitoring for requester
        geofencingService.startMonitoring(
          createdOrder.id,
          { latitude: createdOrder.latitude, longitude: createdOrder.longitude },
          createdOrder.title,
          500 // 500 meters alert distance
        );

        await closePostForm();
        if (createdOrder.paymentStatus === 'REQUIRES_PAYMENT') {
          const result = await payForOrder(createdOrder.id, navigation.isFocused);
          if (result === 'paid') {
            Alert.alert('Gig posted', 'Payment received. Your gig is now visible to helpers nearby.');
          } else if (result === 'confirming') {
            Alert.alert('Gig posted', 'Your payment is being confirmed. Helpers nearby can see your gig as soon as it is.');
          } else {
            Alert.alert(
              'Payment needed',
              `"${createdOrder.title}" is saved but hidden until you pay. Open it from My gigs to finish paying.`,
            );
          }
        } else {
          Alert.alert('Gig posted', 'Helpers nearby can see it now.');
        }
        setIsPosting(false);
        return true;
      }
    } catch (error: any) {
      if (posting.current && isAnswerLost(error)) posting.current.lostAt = Date.now();
      if (isLoginExpired(error)) return false;
      if (error.response?.data?.error === 'EMAIL_NOT_VERIFIED') {
        await closePostForm();
        handleEmailNotVerified(error, navigation);
        setIsPosting(false);
        return false;
      }
      console.error('Post order error:', error);
      const lacksBalance = /Insufficient balance/.test(error.response?.data?.message);
      showError(
        lacksBalance ? 'Insufficient Balance' : 'Could not post your gig',
        error,
        'Check your connection and try again.',
      );
    }
    setIsPosting(false);
    return false;
  };

  const emptyState = () => {
    const isLoaded = !!gigs && gigsRadius === searchRadius;
    if (isStarting && !isLoaded) return <Loading label="Looking for gigs near you" />;
    if (!isConnected && !isStarting) {
      return (
        <Message
          icon="cloud-offline-outline"
          title="Can't reach PinGig"
          body="Check your internet connection and try again."
        >
          <Button label="Try again" onPress={start} />
        </Message>
      );
    }
    if (!currentLocation) {
      return (
        <Message
          icon="location-outline"
          title="Turn on location"
          body="PinGig needs your location to show gigs near you and to place the ones you post."
        >
          {locationDenied && <Button label="Open Settings" onPress={() => Linking.openSettings()} />}
          <Button kind="secondary" label="Try again" onPress={handleRetryLocation} />
        </Message>
      );
    }
    if (loadError) {
      return (
        <Message icon="cloud-offline-outline" title="Couldn't load gigs" body={loadError}>
          <Button label="Try again" onPress={() => loadGigs(currentLocation, searchRadius)} />
        </Message>
      );
    }
    if (!isLoaded) return <Loading label="Looking for gigs near you" />;
    return (
      <Message
        icon="compass-outline"
        title={`No gigs within ${formatDistance(searchRadius)}`}
        body={
          searchRadius < MAX_RADIUS
            ? 'Look a little further, or post one yourself.'
            : 'Need a hand with something? Post the first one.'
        }
      >
        {searchRadius < MAX_RADIUS && (
          <Button
            kind="secondary"
            label={`Search within ${formatDistance(MAX_RADIUS)}`}
            onPress={() => setSearchRadius(MAX_RADIUS)}
          />
        )}
      </Message>
    );
  };

  const takesPayment = !!payments?.enabled && !isDemo;
  const isRough = (currentLocation?.accuracy ?? 0) > ROUGH_METERS;

  const ready = !!currentLocation && (isConnected || !!gigs);

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <View style={styles.header}>
        <Text style={type.title}>Gigs near you</Text>
        <Choices
          options={RADII.map((value) => ({ value, label: formatDistance(value) }))}
          value={searchRadius}
          onChange={setSearchRadius}
        />
      </View>

      <FlatList
        style={styles.list}
        contentContainerStyle={styles.listContent}
        data={ready && !loadError ? gigs : []}
        keyExtractor={(gig) => gig.id}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={handleRefresh}
            tintColor={colors.navy}
            colors={[colors.navy]}
          />
        }
        ListHeaderComponent={
          ready ? (
            <View style={styles.alerts}>
              <View style={styles.setting}>
                <View style={styles.settingText}>
                  <Text style={type.strong}>Alerts for new gigs</Text>
                  <Text style={type.small}>Near where you last opened PinGig, for 24 hours</Text>
                </View>
                <Switch
                  accessibilityLabel="Alerts for new gigs"
                  value={wantsAlerts}
                  onValueChange={handleAlertsChange}
                  trackColor={{ true: colors.navy, false: colors.line }}
                  thumbColor={colors.white}
                />
              </View>
              <View style={styles.setting}>
                <View style={styles.settingText}>
                  <Text style={type.strong}>Share my location</Text>
                  <Text style={type.small}>Keep it up to date while the app is open</Text>
                </View>
                <Switch
                  accessibilityLabel="Share my location"
                  value={isTracking}
                  onValueChange={handleTrackingChange}
                  trackColor={{ true: colors.navy, false: colors.line }}
                  thumbColor={colors.white}
                />
              </View>
            </View>
          ) : null
        }
        ListEmptyComponent={emptyState()}
        renderItem={({ item }) => (
          <GigRow
            gig={item}
            meta={`${formatDistance(item.distance)} away, posted ${formatRelativeTime(item.createdAt).replace('Just', 'just')}`}
            onPress={() => navigation.navigate('OrderDetail', { orderId: item.id })}
          />
        )}
      />

      <View style={styles.footer}>
        <Button
          icon="add"
          label="Post a gig"
          onPress={() => setShowPostForm(true)}
          disabled={!isConnected || isStarting}
          loading={isPosting}
        />
      </View>

      <GigFormSheet
        visible={showPostForm}
        heading="Post a gig"
        submitLabel={takesPayment ? 'Continue to payment' : 'Post gig'}
        busy={isPosting}
        rewardPlaceholder={String(payments?.enabled ? Math.max(payments.minRewardUsd, 15) : 5)}
        rewardHint={
          isDemo
            ? 'This is a practice account: no card is charged and no real money is paid.'
            : payments?.enabled
            ? `$${payments.minRewardUsd}–$${payments.maxRewardUsd ?? 200}. You pay the reward now and it is held until the gig is done. The helper receives it minus PinGig's ${payments.platformFeePercentage}% fee.`
            : undefined
        }
        note={
          !currentLocation
            ? undefined
            : isRough
            ? 'PinGig only knows your approximate location, so the pin may be a mile or more off. Turn on Precise Location for PinGig in Settings, or write in the details where to meet.'
            : 'Your gig will be placed at your current location.'
        }
        onSubmit={handlePostGig}
        onClose={() => {
          // The next time they fill in the form it is a new gig, unless this
          // one is on its way or may have arrived, and has to be sent again
          if (!isPosting && !posting.current?.lostAt) posting.current = null;
          formClosed.current += 1;
          setShowPostForm(false);
        }}
        onDismiss={() => sheetDismissed.current?.()}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  header: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 16, gap: 14 },
  list: { flex: 1, backgroundColor: colors.white, borderTopWidth: 1, borderTopColor: colors.line },
  listContent: { flexGrow: 1 },
  alerts: {
    gap: 14,
    paddingHorizontal: 20,
    paddingVertical: 14,
    backgroundColor: colors.paper,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  setting: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  settingText: { flex: 1 },
  footer: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.line,
  },
});
