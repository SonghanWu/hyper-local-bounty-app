import React, { useMemo, useRef, useState, useCallback } from 'react';
import { ActivityIndicator, Alert, AppState, BackHandler, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import MapView, { Marker, PROVIDER_GOOGLE } from 'react-native-maps';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { TabNavigation } from '../navigation/types';
import locationService, { isFromNow, turnOnLocation, UserLocation } from '../services/location.service';
import api from '../services/api';
import { formatDistance } from '../utils/format';
import { distanceBetween } from '../utils/distance';
import { Button, Choices, GigRow, Loading, useAnnounce, useScreenReader } from '../components/ui';
import { colors, fonts, radius } from '../theme';

interface Props {
  navigation: TabNavigation;
}

interface NearbyOrder {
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

// On Android react-native-maps requires the Google Maps provider (and an API
// key configured in app.json). On iOS we fall back to Apple Maps, which needs
// no key — keeps the map working out of the box for iOS dev builds.
const MAP_PROVIDER = Platform.OS === 'android' ? PROVIDER_GOOGLE : undefined;

// Fallback region (Ann Arbor) used only until the device location resolves.
const FALLBACK_REGION = {
  latitude: 42.2776,
  longitude: -83.7382,
  latitudeDelta: 0.02,
  longitudeDelta: 0.02,
};

const RADIUS_OPTIONS = [500, 1000, 2000, 5000, 10000];
const REFRESH_INTERVAL_MS = 10000;
/** Android can't follow a phone whose location is switched off: then ask again this often. */
const FOLLOW_AGAIN_MS = 5000;
/** Moving less than this doesn't change which gigs are near. */
const SAME_PLACE_METERS = 25;
/** Pins closer than this cover each other however far one zooms in, so they are one pin. */
const SAME_SPOT_METERS = 5;
/** The map follows a corrected location only when it is visibly off. */
const RECENTER_METERS = 200;

/** What the map shows: everything within this distance, and at least the streets around. */
function around({ latitude, longitude }: { latitude: number; longitude: number }, meters: number) {
  const latitudeDelta = Math.max((2 * meters) / 111_000, 0.02);
  return { latitude, longitude, latitudeDelta, longitudeDelta: latitudeDelta / Math.cos((latitude * Math.PI) / 180) };
}

function groupBySpot(orders: NearbyOrder[]) {
  const groups: { spot: { latitude: number; longitude: number }; ids: string[] }[] = [];
  for (const { id, latitude, longitude } of orders) {
    // The API sends decimals as strings, which the native map can't take
    const spot = { latitude: Number(latitude), longitude: Number(longitude) };
    const group = groups.find((other) => distanceBetween(other.spot, spot) < SAME_SPOT_METERS);
    if (group) group.ids.push(id);
    else groups.push({ spot, ids: [id] });
  }
  return groups;
}

export default function MapScreen({ navigation }: Props) {
  const insets = useSafeAreaInsets();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const mapRef = useRef<MapView | null>(null);
  const [currentLocation, setCurrentLocation] = useState(() => locationService.getLatest());
  const [nearbyOrders, setNearbyOrders] = useState<NearbyOrder[]>([]);
  const [searchRadius, setSearchRadius] = useState(2000); // Default 2km
  /** The distance the pins were searched with, which can be older than the chosen one. */
  const [pinsRadius, setPinsRadius] = useState(searchRadius);
  const [isLoadingLocation, setIsLoadingLocation] = useState(!currentLocation);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [isDenied, setIsDenied] = useState(false);
  const [isOff, setIsOff] = useState(false);
  /** The phone would show its question again. */
  const [canAsk, setCanAsk] = useState(false);
  const [isFetchingOrders, setIsFetchingOrders] = useState(false);

  // Keep the latest location/radius in refs so the polling interval always
  // reads fresh values without being recreated on every change.
  const locationRef = useRef<UserLocation | null>(null);
  const radiusRef = useRef(searchRadius);
  locationRef.current = currentLocation;
  // Where the pins were searched from; stays put while the phone does
  const searchFrom = useRef(currentLocation);
  const movedByHand = useRef(false);
  /** What the map was last centered on: small steps add up. */
  const centeredOn = useRef(currentLocation);
  radiusRef.current = searchRadius;

  const unanswered = useRef(0);
  // An answer that took longer must not replace a newer one
  const [sent, shown] = [useRef(0), useRef(0)];
  const fetchNearbyOrders = useCallback(async () => {
    const location = searchFrom.current;
    if (!location) return;
    unanswered.current += 1;
    const request = ++sent.current;

    const searched = radiusRef.current;
    // Another distance or place was chosen meanwhile, with its own search
    const isOutdated = () => searched !== radiusRef.current || location !== searchFrom.current || request < shown.current;
    setIsFetchingOrders(true);
    try {
      const response = await api.get('/orders/nearby', {
        params: {
          latitude: location.latitude,
          longitude: location.longitude,
          radius: searched,
        },
      });
      if (isOutdated()) return;
      shown.current = request;
      setFailed(false);
      setHasLoaded(true);
      if (response.data?.success) {
        const orders: NearbyOrder[] = response.data.orders ?? [];
        // Every pin is a native view, so the same ones aren't drawn again
        setNearbyOrders((shown) => (JSON.stringify(shown) === JSON.stringify(orders) ? shown : orders));
        setPinsRadius(searched);
        // The card is of a pin, also for what is new there. A gig that is gone
        // doesn't open it by itself if it comes back
        setSelectedIds((ids) =>
          groupBySpot(orders)
            .filter((group) => group.ids.some((id) => ids.includes(id)))
            .flatMap((group) => group.ids),
        );
      }
    } catch (error: any) {
      if (isOutdated()) return;
      // No pop-up, since the map keeps asking; the line below the distances says so
      setFailed(true);
      console.error('Failed to fetch nearby orders for map:', error?.message);
    } finally {
      unanswered.current -= 1;
      setIsFetchingOrders(unanswered.current > 0);
    }
  }, []);

  const recenter = useCallback(() => {
    movedByHand.current = false;
    const location = locationRef.current;
    if (location && mapRef.current) {
      centeredOn.current = location;
      mapRef.current.animateToRegion(
        around(location, radiusRef.current),
        400,
      );
    }
  }, []);

  // Each time the map opens or the app comes back: the phone may have moved, or
  // location may have been allowed in Settings
  const asked = useRef(false);
  const wasBlocked = useRef(false);
  const tryAgain = useRef(() => {});
  useFocusEffect(
    useCallback(() => {
      let left = false;
      let isFollowing = false;
      let stopFollowing = () => {};
      let again: ReturnType<typeof setTimeout>;
      const isSeen = () => {
        setIsOff(false);
        setIsDenied(false);
      };
      const show = (location: UserLocation) => {
        if (left) return;
        locationRef.current = location;
        setCurrentLocation(location);
        setIsLoadingLocation(false);
        if (isFromNow(location)) isSeen();
        const moved = searchFrom.current ? distanceBetween(searchFrom.current, location) : Infinity;
        if (moved < SAME_PLACE_METERS) return;
        searchFrom.current = location;
        fetchNearbyOrders();
        const off = centeredOn.current ? distanceBetween(centeredOn.current, location) : Infinity;
        if (off > RECENTER_METERS && !movedByHand.current) recenter();
        // Not drawn yet: it starts there
        centeredOn.current ??= location;
      };
      /** On a walk or a bus, with the map open all the time. */
      const follow = async () => {
        if (isFollowing) return;
        isFollowing = true;
        clearTimeout(again);
        const stop = await locationService.follow((location) => {
          if (left) return;
          isSeen();
          const known = locationRef.current;
          // Rougher than what is known, unless they really moved
          if (!known || distanceBetween(known, location) > Math.max(SAME_PLACE_METERS, location.accuracy ?? 0)) show(location);
        });
        if (!stop) {
          isFollowing = false;
          clearTimeout(again);
          if (!left) again = setTimeout(follow, FOLLOW_AGAIN_MS);
        } else if (left) stop();
        else stopFollowing = stop;
      };
      const locate = async (byHand = false) => {
        const isFirst = !asked.current;
        asked.current = true;
        const hasPermission = await (isFirst || byHand ? locationService.requestPermissions() : locationService.isAllowed());
        const mayAsk = !hasPermission && (await locationService.canAskFirst());
        const isOff = !(await locationService.isSwitchedOnHere());
        if (!left) {
          // An iPhone with location off says refused, and PinGig's own settings can't change that
          setIsOff(isOff);
          setIsDenied(!hasPermission && !isOff);
          setCanAsk(mayAsk);
        }
        if (hasPermission) {
          // Just allowed or switched on: looking for them is no failure yet
          if (!left && wasBlocked.current && !locationRef.current) setIsLoadingLocation(true);
          await locationService.locate(show, isFirst || byHand);
          if (!left) follow();
        } else if (isFirst) {
          Alert.alert(
            'Turn on location',
            isOff ? `${turnOnLocation()} Then the map shows gigs near you.` : 'Enable location access to see nearby gigs on the map.',
          );
        }
        wasBlocked.current = !hasPermission || isOff;
        setIsLoadingLocation(false);
      };
      tryAgain.current = () => {
        // A map that is there stays, where they moved it to
        if (!locationRef.current) setIsLoadingLocation(true);
        locate(true);
      };
      locate();
      const appState = AppState.addEventListener('change', (state) => {
        if (state === 'active') locate();
        // Coming back asks again
        else if (state === 'background') clearTimeout(again);
      });
      return () => {
        left = true;
        clearTimeout(again);
        stopFollowing();
        appState.remove();
      };
    }, [fetchNearbyOrders, recenter]),
  );

  // Poll for nearby orders while the screen is focused.
  useFocusEffect(
    useCallback(() => {
      // On a slow network the answers that are due will do
      const poll = () => void (unanswered.current < 2 && fetchNearbyOrders());
      let interval: ReturnType<typeof setInterval> | undefined;
      const stop = () => {
        clearInterval(interval);
        interval = undefined;
      };
      const start = () => {
        if (interval) return;
        poll();
        interval = setInterval(poll, REFRESH_INTERVAL_MS);
      };
      start();
      // Nobody looks at it in the background
      const appState = AppState.addEventListener('change', (state) => {
        if (state === 'active') start();
        else if (state === 'background') stop();
      });
      return () => {
        stop();
        appState.remove();
      };
    }, [fetchNearbyOrders]),
  );

  const trouble = !currentLocation
    ? isDenied || isOff
      ? 'Turn on location to see gigs'
      : "Can't find your location"
    : failed
      ? "Can't load gigs, trying again"
      : null;
  /** An older position still shows gigs, but not where they are now. */
  const isLost = !!currentLocation && (isDenied || isOff);
  // Only for test accounts: they are spread around the world
  const hasFarGigs = nearbyOrders.some((order) => order.distance > searchRadius);
  const count =
    trouble ??
    (!hasLoaded || pinsRadius !== searchRadius
      ? 'Looking for gigs'
      : `${nearbyOrders.length} gig${nearbyOrders.length === 1 ? '' : 's'}${hasFarGigs ? ' at any distance (test account)' : ` within ${formatDistance(searchRadius)}`}`);
  // Trouble, or the answer to a distance they chose: the pins changing can't be heard
  useAnnounce(!isLoadingLocation && (trouble || (count !== 'Looking for gigs' && count)));

  // Android's Back button closes the card before it leaves the map
  const hasCard = nearbyOrders.some((order) => selectedIds.includes(order.id));
  const hasCardNow = useRef(hasCard);
  hasCardNow.current = hasCard;
  useFocusEffect(
    useCallback(() => {
      if (!hasCard) return;
      const back = BackHandler.addEventListener('hardwareBackPress', () => {
        // Gone with its gig just now
        if (!hasCardNow.current) return false;
        setSelectedIds([]);
        return true;
      });
      return () => back.remove();
    }, [hasCard]),
  );

  // Not again for every poll's spinner: each pin is a native view
  const readsAloud = useScreenReader();
  const pins = useMemo(
    () =>
      groupBySpot(nearbyOrders).map(({ spot, ids }) => {
        const name =
          ids.length > 1 ? `${ids.length} gigs here` : `Gig: ${nearbyOrders.find(({ id }) => id === ids[0])?.title}`;
        return (
          <Marker
            key={ids[0]}
            coordinate={spot}
            accessibilityLabel={name}
            // react-native-maps keeps the label to itself: the map's own pin is only read out by its title.
            // That also brings a bubble on a tap, so nobody else gets it
            title={readsAloud ? name : undefined}
            pinColor={colors.gold}
            onPress={() => {
              // Looking at that one now, and Android moves the map to it
              movedByHand.current = true;
              setSelectedIds(ids);
            }}
          />
        );
      }),
    [nearbyOrders, readsAloud],
  );

  if (isLoadingLocation) {
    return (
      <View style={styles.container}>
        <Loading label="Getting your location" />
      </View>
    );
  }

  // Accounts for testing the app see each other's gigs from anywhere
  const initialRegion = currentLocation ? around(currentLocation, searchRadius) : FALLBACK_REGION;

  const selected = nearbyOrders.filter((order) => selectedIds.includes(order.id));

  return (
    <View style={styles.container}>
      <MapView
        ref={mapRef}
        provider={MAP_PROVIDER}
        style={styles.map}
        initialRegion={initialRegion}
        showsUserLocation
        showsMyLocationButton={false}
        showsCompass={false}
        onPanDrag={() => (movedByHand.current = true)}
        onDoublePress={() => (movedByHand.current = true)}
      >
        {pins}
      </MapView>

      {/* Distance and result count */}
      <View style={[styles.top, { top: insets.top + 8 }]} pointerEvents="box-none">
        <View style={styles.floating}>
          <Choices
            floating
            options={RADIUS_OPTIONS.map((value) => ({ value, label: formatDistance(value) }))}
            value={searchRadius}
            onChange={(value) => {
              setSearchRadius(value);
              radiusRef.current = value;
              recenter();
              fetchNearbyOrders();
            }}
          />
        </View>
        <View style={[styles.floating, styles.count]} accessibilityLiveRegion="polite">
          <Text style={styles.countText}>
            {count}
          </Text>
          {isFetchingOrders && <ActivityIndicator size="small" color={colors.navy} />}
        </View>
        {isLost && (
          <View style={[styles.floating, styles.count]}>
            <Text style={styles.countText}>Location is off: this is where you last were</Text>
          </View>
        )}
      </View>

      <View style={styles.bottom} pointerEvents="box-none">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Show my location"
          style={[styles.floating, styles.roundButton]}
          onPress={recenter}
        >
          <Ionicons name="locate" size={24} color={colors.navy} />
        </Pressable>

        {isDenied && (
          <Button label={canAsk ? 'Allow location' : 'Open Settings'} onPress={() => (canAsk ? tryAgain.current() : Linking.openSettings())} />
        )}
        {!currentLocation && !isDenied && <Button label="Try again" onPress={() => tryAgain.current()} />}

        {selected.length > 0 && (
          <View style={[styles.floating, styles.selected]}>
            <ScrollView style={styles.selectedGigs}>
              {selected.map((gig) => (
                <GigRow
                  key={gig.id}
                  gig={gig}
                  meta={`${formatDistance(gig.distance)} away`}
                  onPress={() => navigation.navigate('OrderDetail', { orderId: gig.id })}
                />
              ))}
            </ScrollView>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close"
              style={styles.dismiss}
              onPress={() => setSelectedIds([])}
            >
              <Text style={styles.countText}>Close</Text>
            </Pressable>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.paper },
  map: { ...StyleSheet.absoluteFillObject },
  top: { position: 'absolute', left: 16, right: 16, gap: 8 },
  floating: {
    backgroundColor: colors.white,
    borderRadius: radius.control,
    shadowColor: colors.navy,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 5,
  },
  count: {
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: radius.pill,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  countText: { fontFamily: fonts.semibold, fontSize: 14, lineHeight: 20, color: colors.navy },
  bottom: { position: 'absolute', left: 16, right: 16, bottom: 16, gap: 12 },
  roundButton: {
    alignSelf: 'flex-end',
    width: 50,
    height: 50,
    borderRadius: 25,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selected: { paddingTop: 4 },
  selectedGigs: { flexGrow: 0, maxHeight: 280 },
  dismiss: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});
