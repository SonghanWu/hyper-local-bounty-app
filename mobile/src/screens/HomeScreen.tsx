import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, FlatList, Linking, Platform, Pressable, RefreshControl, StyleSheet, Switch, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { me } from '../services/me';
import { TabNavigation } from '../navigation/types';
import websocketService from '../services/websocket.service';
import locationService, { isFromNow, turnOnLocation, UserLocation } from '../services/location.service';
import notificationService from '../services/notification.service';
import geofencingService from '../services/geofencing.service';
import api from '../services/api';
import { currentLogin } from '../services/login';
import { isDemoAccount } from '../utils/demo';
import { restoreDrafts } from '../services/chat-drafts';
import { newGigWords } from '../services/interrupted-edits';
import { unfinishedGig, UnfinishedGig } from '../services/unfinished-gig';
import { getPaymentsConfig, payForOrder, PaymentsConfig, tellAboutStartedPayment } from '../services/payments';
import { handleEmailNotVerified } from '../utils/verifyEmail';
import { formatDistance } from '../utils/format';
import { distanceBetween } from '../utils/distance';
import { followMyGigs } from '../utils/followGig';
import { formatRelativeTime } from '../utils/dateFormatter';
import GigFormSheet, { GigDraft } from '../components/GigFormSheet';
import { StreetScene } from '../components/loading/LoadingScene';
import { Button, Choices, GigRow, Message, useAnnounce, useLargeText } from '../components/ui';
import { colors, fonts, type } from '../theme';
import { isAnswerLost, isLoginExpired, mayPass, showError, inWords } from '../utils/showError';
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
/** After a lost answer, the same words again this soon mean the same gig. Later, only at the same place. */
const SAME_GIG_MS = 10 * 60 * 1000;
const SAME_GIG_AT_ALL_MS = 24 * 60 * 60 * 1000;
const SAME_GIG_METERS = 200;
const MAX_RADIUS = RADII[RADII.length - 1];

export default function HomeScreen({ navigation }: Props) {
  const largeText = useLargeText();
  const [isConnected, setIsConnected] = useState(false);
  const [isStarting, setIsStarting] = useState(true);
  const [isTracking, setIsTracking] = useState(false);
  /** Whether the server may know where they last opened the app. */
  const [wantsAlerts, setWantsAlerts] = useState(true);
  /** Then no alert can arrive, whatever the switch says. */
  const [refusesNotifications, setRefusesNotifications] = useState(false);
  const [currentLocation, setCurrentLocation] = useState<UserLocation | null>(null);
  const locationRef = useRef<UserLocation | null>(null);
  // Where the list was searched from; stays put while the phone does
  const [searchFrom, setSearchFrom] = useState<UserLocation | null>(null);
  const starting = useRef(false);
  const [locationDenied, setLocationDenied] = useState(false);
  /** The phone's own switch. */
  const [locationOff, setLocationOff] = useState(false);
  const [searchRadius, setSearchRadius] = useState(1000); // Default 1km
  /** For a search that starts after waiting: they may have chosen another distance. */
  const chosenRadius = useRef(searchRadius);
  chosenRadius.current = searchRadius;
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
  const posting = useRef<UnfinishedGig | null>(null);

  useEffect(() => {
    start();
    // Also when the connection only succeeds later, e.g. after a start offline
    const handleConnect = () => {
      setIsConnected(true);
      // The phone may have found itself before the connection was up
      locationService.reportLatest().then((isKnown) => {
        if (starting.current || AppState.currentState === 'background') return;
        // They asked for nothing just now, so no question about location either
        if (!locationRef.current || !isKnown) locateAgain();
      });
      loadRules();
      followMine();
    };
    unfinishedGig.read().then((gig) => (posting.current ??= gig));
    void newGigWords.restore();
    void restoreDrafts();
    tellAboutStartedPayment();
    // The server may not have heard of it yet, or got a position from another phone
    const keepOff = async () => {
      const off = await locationService.isSwitchedOff();
      // Not what they are switching on: answering the phone's question brings the app back too
      if (off && !locationService.isStarting()) locationService.forgetPosition();
      return off;
    };
    keepOff().then((off) => setWantsAlerts(!off));
    // A gig that was on hold or open again goes on: the distance warnings too
    const handleNews = (news: any) => {
      if (news?.status === 'ACCEPTED') followMine();
    };
    websocketService.on('connect', handleConnect);
    websocketService.on('order_accepted', handleNews);
    const appState = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      keepOff();
      locateAgain();
      followMine();
      notificationService.isRefused().then(setRefusesNotifications);
    });

    return () => {
      websocketService.off('connect', handleConnect);
      websocketService.off('order_accepted', handleNews);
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
    // The app is active again before the answer is in, so look once it is
    askingForNotifications.then(() => notificationService.isRefused()).then(setRefusesNotifications);
    if (!(await locationService.isAllowed())) await askingForNotifications;
    await Promise.all([connecting, locate()]);
    starting.current = false;
    setIsStarting(false);
  };

  const looking = useRef(0);
  const wasBlocked = useRef(false);
  wasBlocked.current = locationDenied || locationOff;
  /** They may be somewhere else by now, or have allowed location in Settings. */
  const locateAgain = async () => {
    if (starting.current) return;
    if (await locationService.isAllowed()) {
      // Just allowed or switched on: looking for them is no failure yet
      if (wasBlocked.current && !locationRef.current) setIsStarting(true);
      looking.current++;
      await locate(false);
      // Another look may still be on its way
      if (!--looking.current && !starting.current) setIsStarting(false);
      return;
    }
    setLocationDenied(true);
    setLocationOff(!(await locationService.isSwitchedOnHere()));
    forgetPosition();
  };

  /** Location was taken away in Settings. */
  const forgetPosition = () => {
    locationService.forgetOwnPosition();
    setIsTracking(false);
  };

  /** Counts taps on the switch: finding the phone takes a while, and they may have changed their mind. */
  const sharingChoice = useRef(0);
  const stopSharing = () => {
    sharingChoice.current++;
    locationService.stopSharing();
    setIsTracking(false);
    setWantsAlerts(false);
  };

  const locate = async (mayAsk = true) => {
    const hasPermission = await locationService.requestPermissions();
    setLocationDenied(!hasPermission);
    if (!hasPermission) {
      // An iPhone with location off says refused, and PinGig's own settings can't change that
      setLocationOff(!(await locationService.isSwitchedOnHere()));
      forgetPosition();
      return null;
    }
    const found = await locationService.locate((location) => {
      locationRef.current = location;
      setCurrentLocation(location);
      if (isFromNow(location)) setLocationOff(false);
      setSearchFrom((from) =>
        from && distanceBetween(from, location) < SAME_PLACE_METERS ? from : location,
      );
      if (isFromNow(location)) locationService.reportOnce(location);
    }, mayAsk);
    // Also with an older position to go by, which may be far from here by now
    setLocationOff(!(await locationService.isSwitchedOnHere()));
    return found;
  };

  /** The search the list is from, and its distance; no distance with nothing to show. */
  const shown = useRef<{ search: number; radius: number | null; from?: UserLocation; any?: boolean }>({ search: 0, radius: null });
  /** The last refresh failed, so the list shown is from before. */
  const [stale, setStale] = useState(false);
  /** False: it failed for now. */
  const loadGigs = useCallback(async (location: UserLocation, radius: number, quietly = false): Promise<boolean> => {
    const search = ++latestSearch.current;
    try {
      const response = await api.get('/orders/nearby', {
        params: { latitude: location.latitude, longitude: location.longitude, radius },
      });
      // Of use although a newer search is under way, which may fail
      if (search < shown.current.search || radius !== chosenRadius.current) return true;
      shown.current = { search, radius, from: location, any: response.data.orders.length > 0 };
      setStale(false);
      setGigs(response.data.orders);
      setGigsRadius(radius);
      setLoadError(null);
      return true;
    } catch (error: any) {
      if (search !== latestSearch.current) return true;
      // The list they are looking at is still of use, if they know that it is old
      const { from, any } = shown.current;
      if (shown.current.radius === radius && (quietly || (any && from && distanceBetween(from, location) < SAME_PLACE_METERS))) {
        if (any) setStale(true);
        return !mayPass(error);
      }
      setStale(false);
      shown.current.radius = null;
      setLoadError(inWords(error));
      return !mayPass(error);
    }
  }, []);

  /** Rules like the smallest reward; asked again if the app started offline. */
  const loadRules = () => {
    notificationService.isRefused().then(setRefusesNotifications);
    getPaymentsConfig().then(setPayments).catch(() => {});
    isDemoAccount().then(setIsDemo);
  };

  useFocusEffect(
    useCallback(() => {
      loadRules();
      locateAgain();
    }, []),
  );

  // Search again whenever this tab opens, the location is found, the distance changes or the connection returns
  useReload(
    useCallback(async (quietly?: boolean) => {
      return !searchFrom || loadGigs(searchFrom, searchRadius, quietly);
    }, [searchFrom, searchRadius, loadGigs]),
  );

  const handleRefresh = async () => {
    setIsRefreshing(true);
    const location = await locate();
    const from = location ?? locationRef.current;
    if (from) await loadGigs(from, chosenRadius.current);
    setIsRefreshing(false);
  };

  const handleRetryLocation = async () => {
    setIsStarting(true);
    await locate();
    setIsStarting(false);
  };

  /** For a switch that could not be turned on. An iPhone with location off also reads as refused. */
  const sayNoLocation = async () => {
    if (await locationService.isSwitchedOnHere()) {
      Alert.alert('Location not available', 'Check location access in Settings.');
    } else {
      Alert.alert('Location is off', `${turnOnLocation()} Then try again.`);
    }
  };

  const handleAlertsChange = async (on: boolean) => {
    if (!on) return stopSharing();
    const choice = sharingChoice.current;
    const login = currentLogin();
    setWantsAlerts(true);
    await locationService.forgetChoice();
    if (login !== currentLogin()) return;
    await locate();
    // Without location nothing is sent, and no alert would ever come
    // Switched off, wait for their answer to Android's question, which may still be open
    const canFind =
      (await locationService.isAllowed()) &&
      ((await locationService.isSwitchedOnHere()) || !!(await locationService.getCurrentLocation(false)));
    if (!canFind && choice === sharingChoice.current && login === currentLogin()) {
      await sayNoLocation();
    }
  };

  const handleTrackingChange = async (on: boolean) => {
    if (!on) {
      stopSharing();
      return;
    }
    const choice = ++sharingChoice.current;
    const login = currentLogin();
    // At once, or it looks as if the tap did nothing
    setIsTracking(true);
    const success = await locationService.startTracking();
    if (choice !== sharingChoice.current || login !== currentLogin()) return;
    setIsTracking(success);
    if (!success) {
      await sayNoLocation();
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
    const askedAt = geofencingService.now();
    try {
      const [{ data }, { id }] = await Promise.all([api.get('/orders/my-orders'), me()]);
      if (login === currentLogin()) followMyGigs(data.orders, id, followed, askedAt);
    } catch (error) {
      console.log('Could not look up the gigs to follow:', error);
    }
  };

  const isPostingNow = useRef(false);
  isPostingNow.current = isPosting;
  // A tapped notification opens another screen. Android takes the form off the screen without
  // telling, and while it counts as open nothing can be paid; an iPhone keeps it on top.
  // What was typed stays, and posting closes it itself
  useFocusEffect(useCallback(() => () => void (isPostingNow.current || setShowPostForm(false)), []));

  // It couldn't be posted, and they are on another screen by now
  useEffect(() => {
    if (Platform.OS === 'android' && !isPosting && !navigation.isFocused()) setShowPostForm(false);
  }, [isPosting, navigation]);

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
    const login = currentLogin();
    // "Allow once" ends when they have been away from the app for a while. Then the phone can ask again
    await locationService.requestPermissions();
    const location = await locationService.getCurrentLocation();
    // Logged out meanwhile: not to be posted by whoever is here now
    if (login !== currentLogin()) return false;
    if (attempt !== formClosed.current) {
      setIsPosting(false);
      return false;
    }
    if (!location) {
      setIsPosting(false);
      if (!(await locationService.isSwitchedOnHere())) {
        Alert.alert('Location is off', `${turnOnLocation()} Then try again, so helpers can find your gig.`);
      } else if (!(await locationService.isAllowed())) {
        Alert.alert('Location needed', 'Allow location access in Settings, so helpers can find your gig.');
      } else {
        Alert.alert(
          currentLocation ? "Can't find your exact location" : "Can't find your location",
          'Move closer to a window or outside, then try again.',
        );
      }
      return false;
    }

    try {
      // The same gig again after a lost answer keeps its id, so it is posted once
      const content = JSON.stringify(draft);
      const startNew = async () => {
        posting.current = { content, id: uuid(), startedAt: Date.now() };
        await unfinishedGig.keep(posting.current);
      };
      const age = Date.now() - (posting.current?.startedAt ?? 0);
      if (posting.current?.content !== content || age > SAME_GIG_AT_ALL_MS) await startNew();
      const post = () =>
        api.post('/orders', {
          id: posting.current!.id,
          ...draft,
          latitude: location.latitude,
          longitude: location.longitude,
        });
      let response = await post();
      const { status, paymentStatus, latitude, longitude } = response.data.order ?? {};
      const isElsewhere = () =>
        distanceBetween({ latitude: Number(latitude), longitude: Number(longitude) }, location) > SAME_GIG_METERS;
      if (status === 'CANCELLED' || status === 'COMPLETED' || paymentStatus === 'PAID' || (age > SAME_GIG_MS && isElsewhere())) {
        // It had arrived, and they found it and cancelled, paid or finished it since, or
        // want the same done somewhere else: this is a new one
        await startNew();
        response = await post();
      }

      if (response.data.success) {
        const createdOrder = response.data.order;
        posting.current = null;
        // Not to be posted again, should their login expire while they pay
        newGigWords.keep({ title: '', description: '', reward: '' });
        unfinishedGig.forget().catch(() => undefined);

        await closePostForm();
        const howToHear = (await notificationService.isRefused())
          ? ' Notifications are off, so check My gigs to see when someone accepts.'
          : '';
        // Logged out since: not to be paid for by whoever is here now, nor news for them
        if (login !== currentLogin()) return false;
        if (createdOrder.paymentStatus === 'REQUIRES_PAYMENT') {
          const result = await payForOrder(createdOrder.id, navigation.isFocused, createdOrder.title);
          if (result === 'paid') {
            Alert.alert('Gig posted', `Payment received. Your gig is now visible to helpers nearby. If nobody takes it within 30 days, you get a full refund.${howToHear}`);
          } else if (result === 'confirming') {
            Alert.alert('Gig posted', `Your payment is being confirmed. Helpers nearby can see your gig as soon as it is.${howToHear}`);
          } else if (result === 'gig cancelled') {
            Alert.alert('Gig cancelled', 'It was cancelled while you were paying, so your payment is refunded to your card.');
          } else if (result !== 'paid meanwhile') {
            // Paid from the gig's page meanwhile: they have been told there
            // Another phone may have paid or cancelled it while the sheet was open
            const now = await api
              .get(`/orders/${createdOrder.id}`, { timeout: 3000 })
              .then((r) => r.data.order)
              .catch(() => null);
            if (login !== currentLogin()) return false;
            if (now?.status === 'CANCELLED') {
              Alert.alert('Gig cancelled', `"${createdOrder.title}" was cancelled meanwhile.`);
            } else if (now && now.paymentStatus !== 'REQUIRES_PAYMENT') {
              Alert.alert('Gig posted', `Payment received. Your gig is now visible to helpers nearby. If nobody takes it within 30 days, you get a full refund.${howToHear}`);
            } else {
              Alert.alert(
                'Payment needed',
                `"${createdOrder.title}" is saved but hidden until you pay. Open it from My gigs to finish paying.`,
              );
            }
          }
        } else {
          Alert.alert('Gig posted', `Helpers nearby can see it now.${howToHear}`);
        }
        setIsPosting(false);
        return true;
      }
    } catch (error: any) {
      if (posting.current && isAnswerLost(error)) posting.current.mayHaveArrived = true;
      if (isLoginExpired(error)) return false;
      if (error.response?.data?.error === 'EMAIL_NOT_VERIFIED') {
        await closePostForm();
        if (login !== currentLogin()) return false;
        // They may have gone on meanwhile
        const elsewhere = navigation.isFocused()
          ? undefined
          : { title: draft.title, open: () => navigation.navigate('Nearby') };
        handleEmailNotVerified(error, navigation, elsewhere, {
          message: "it isn't posted yet. Verify your email address, then post it again.",
          button: 'Go to Nearby',
        });
        setIsPosting(false);
        return false;
      }
      console.error('Post order error:', error);
      const lacksBalance = /Insufficient balance/.test(error.response?.data?.message);
      showError(
        lacksBalance ? 'Insufficient Balance' : 'Could not post your gig',
        error,
      );
    }
    setIsPosting(false);
    return false;
  };

  const emptyState = () => {
    const isLoaded = !!gigs && gigsRadius === searchRadius;
    if (isStarting && !isLoaded) return <StreetScene label="Looking for gigs near you" />;
    if (!isConnected && !isStarting) {
      return (
        <Message
          icon="cloud-offline-outline"
          title="Can't reach PinGig"
          problem
          body="Check your internet connection and try again."
        >
          <Button label="Try again" onPress={start} />
        </Message>
      );
    }
    // Nothing is wrong with their settings: the phone just has no position yet
    if (!currentLocation && !locationDenied && !locationOff) {
      return (
        <Message
          icon="location-outline"
          title="Can't find your location"
          problem
          body="Your phone didn't say where it is. Move near a window or outside, then try again."
        >
          <Button label="Try again" onPress={handleRetryLocation} />
        </Message>
      );
    }
    if (!currentLocation) {
      return (
        <Message
          icon="location-outline"
          title="Turn on location"
          problem
          body={
            locationOff
              ? `Your phone's location is off. ${turnOnLocation()}`
              : 'PinGig needs your location to show gigs near you and to place the ones you post.'
          }
        >
          {locationDenied && !locationOff && <Button label="Open Settings" onPress={() => Linking.openSettings()} />}
          <Button kind="secondary" label="Try again" onPress={handleRetryLocation} />
        </Message>
      );
    }
    if (loadError) {
      return (
        <Message icon="cloud-offline-outline" title="Couldn't load gigs" problem body={loadError}>
          <Button
            label="Try again"
            onPress={() => {
              // Back to "Looking for gigs", or a slow answer makes the button look dead
              setGigs(null);
              setLoadError(null);
              loadGigs(currentLocation, searchRadius);
            }}
          />
        </Message>
      );
    }
    if (!isLoaded) return <StreetScene label="Looking for gigs near you" />;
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
  const staleWords = stale && ready && !loadError && "Couldn't refresh. Some of these gigs may be taken.";
  useAnnounce(staleWords);

  const header = (
    <View style={styles.header}>
      <Text accessibilityRole="header" style={type.title}>Gigs near you</Text>
      <Choices
        options={RADII.map((value) => ({ value, label: formatDistance(value) }))}
        value={searchRadius}
        onChange={setSearchRadius}
      />
    </View>
  );

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      {!largeText && header}

      <FlatList
        style={styles.list}
        contentContainerStyle={styles.listContent}
        // A shorter distance holds at once, also while the search for it is on its way
        data={ready && !loadError ? gigs?.filter((gig) => gigsRadius <= searchRadius || gig.distance <= searchRadius) : []}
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
          <>
            {largeText && <View style={styles.headerInList}>{header}</View>}
            {!!staleWords && (
              <Text style={[type.small, styles.stale]} accessibilityLiveRegion="polite">
                {staleWords}
              </Text>
            )}
            {isDemo && gigsRadius !== null && !!gigs?.some((gig) => gig.distance > gigsRadius) && (
              <Text style={[type.small, styles.stale]}>Test account: practice gigs are shown at any distance.</Text>
            )}
            {ready && (
            <View style={styles.alerts}>
              <View style={styles.setting}>
                <View style={styles.settingText}>
                  <Text style={type.strong}>Alerts for new gigs</Text>
                  <Text style={type.small}>Near where you last opened PinGig, for 24 hours</Text>
                  {wantsAlerts && locationOff ? (
                    <Text style={type.small}>PinGig can't see where you are. {turnOnLocation()}</Text>
                  ) : wantsAlerts && locationDenied ? (
                    <Pressable accessibilityRole="link" style={styles.settingsLink} onPress={() => Linking.openSettings()}>
                      <Text style={[type.small, styles.link]}>PinGig can't see where you are. Allow location in Settings.</Text>
                    </Pressable>
                  ) : (
                    wantsAlerts &&
                    isRough && (
                      <Text style={type.small}>PinGig only knows your approximate location, so some may be missed.</Text>
                    )
                  )}
                  {!wantsAlerts && (locationOff || locationDenied) && (
                    <Text style={type.small}>Location is off: these gigs are near where you last were.</Text>
                  )}
                  {refusesNotifications && wantsAlerts && (
                    <Pressable accessibilityRole="link" style={styles.settingsLink} onPress={() => Linking.openSettings()}>
                      <Text style={[type.small, styles.link]}>Notifications are turned off. Allow them in Settings.</Text>
                    </Pressable>
                  )}
                </View>
                <Switch
                  accessibilityLabel="Alerts for new gigs"
                  value={wantsAlerts}
                  onValueChange={handleAlertsChange}
                  trackColor={{ true: colors.navy, false: colors.inputLine }}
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
                  trackColor={{ true: colors.navy, false: colors.inputLine }}
                  thumbColor={colors.white}
                />
              </View>
            </View>
            )}
          </>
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
          onPress={() => {
            // The form tells what it costs. It couldn't if the rules didn't arrive before
            if (!payments) loadRules();
            setShowPostForm(true);
          }}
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
          if (!isPosting && !posting.current?.mayHaveArrived) posting.current = null;
          formClosed.current += 1;
          setShowPostForm(false);
        }}
        onDismiss={() => sheetDismissed.current?.()}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  link: { fontFamily: fonts.semibold, color: colors.navy, textDecorationLine: 'underline' },
  screen: { flex: 1, backgroundColor: colors.paper },
  header: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 16, gap: 14 },
  stale: { paddingHorizontal: 20, paddingVertical: 10, backgroundColor: colors.paper },
  headerInList: { backgroundColor: colors.paper },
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
  settingsLink: { minHeight: 44, justifyContent: 'center' },
  footer: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.line,
  },
});
