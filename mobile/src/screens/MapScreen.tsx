import React, { useEffect, useRef, useState, useCallback } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import MapView, { Marker, PROVIDER_GOOGLE } from 'react-native-maps';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { TabNavigation } from '../navigation/types';
import locationService, { UserLocation } from '../services/location.service';
import api from '../services/api';
import { formatDistance } from '../utils/format';
import { Choices, GigRow, Loading } from '../components/ui';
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

export default function MapScreen({ navigation }: Props) {
  const insets = useSafeAreaInsets();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const mapRef = useRef<MapView | null>(null);
  const [currentLocation, setCurrentLocation] = useState<UserLocation | null>(null);
  const [nearbyOrders, setNearbyOrders] = useState<NearbyOrder[]>([]);
  const [searchRadius, setSearchRadius] = useState(2000); // Default 2km
  const [isLoadingLocation, setIsLoadingLocation] = useState(true);
  const [failed, setFailed] = useState(false);
  const [isFetchingOrders, setIsFetchingOrders] = useState(false);

  // Keep the latest location/radius in refs so the polling interval always
  // reads fresh values without being recreated on every change.
  const locationRef = useRef<UserLocation | null>(null);
  const radiusRef = useRef(searchRadius);
  locationRef.current = currentLocation;
  radiusRef.current = searchRadius;

  const fetchNearbyOrders = useCallback(async () => {
    const location = locationRef.current;
    if (!location) return;

    const searched = radiusRef.current;
    setIsFetchingOrders(true);
    try {
      const response = await api.get('/orders/nearby', {
        params: {
          latitude: location.latitude,
          longitude: location.longitude,
          radius: searched,
        },
      });
      // Another distance was chosen meanwhile, with its own search
      if (searched !== radiusRef.current) return;
      setFailed(false);
      if (response.data?.success) {
        setNearbyOrders(response.data.orders ?? []);
      }
    } catch (error: any) {
      // No pop-up, since the map keeps asking; the line below the distances says so
      setFailed(true);
      console.error('Failed to fetch nearby orders for map:', error?.message);
    } finally {
      setIsFetchingOrders(false);
    }
  }, []);

  // Resolve the current location once on mount.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const hasPermission = await locationService.requestPermissions();
      if (!hasPermission) {
        if (!cancelled) setIsLoadingLocation(false);
        Alert.alert(
          'Turn on location',
          'Enable location access to see nearby gigs on the map.',
        );
        return;
      }
      const location = await locationService.getCurrentLocation();
      if (cancelled) return;
      if (location) {
        setCurrentLocation(location);
        locationRef.current = location;
        fetchNearbyOrders();
      }
      setIsLoadingLocation(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [fetchNearbyOrders]);

  // Poll for nearby orders while the screen is focused.
  useFocusEffect(
    useCallback(() => {
      fetchNearbyOrders();
      const interval = setInterval(fetchNearbyOrders, REFRESH_INTERVAL_MS);
      return () => clearInterval(interval);
    }, [fetchNearbyOrders]),
  );

  const recenter = useCallback(() => {
    const location = locationRef.current;
    if (location && mapRef.current) {
      mapRef.current.animateToRegion(
        {
          latitude: location.latitude,
          longitude: location.longitude,
          latitudeDelta: 0.02,
          longitudeDelta: 0.02,
        },
        400,
      );
    }
  }, []);

  if (isLoadingLocation) {
    return (
      <View style={styles.container}>
        <Loading label="Getting your location" />
      </View>
    );
  }

  const initialRegion = currentLocation
    ? {
        latitude: currentLocation.latitude,
        longitude: currentLocation.longitude,
        latitudeDelta: 0.02,
        longitudeDelta: 0.02,
      }
    : FALLBACK_REGION;

  const selected = nearbyOrders.find((order) => order.id === selectedId);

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
      >
        {nearbyOrders.map((order) => (
          <Marker
            key={order.id}
            // The API sends decimals as strings, which the native map can't take
            coordinate={{ latitude: Number(order.latitude), longitude: Number(order.longitude) }}
            pinColor={colors.gold}
            onPress={() => setSelectedId(order.id)}
          />
        ))}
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
              fetchNearbyOrders();
            }}
          />
        </View>
        <View style={[styles.floating, styles.count]}>
          <Text style={styles.countText}>
            {failed
              ? "Can't load gigs, trying again"
              : `${nearbyOrders.length} gig${nearbyOrders.length === 1 ? '' : 's'} within ${formatDistance(searchRadius)}`}
          </Text>
          {isFetchingOrders && <ActivityIndicator size="small" color={colors.navy} />}
        </View>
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

        {selected && (
          <View style={[styles.floating, styles.selected]}>
            <GigRow
              gig={selected}
              meta={`${formatDistance(selected.distance)} away`}
              onPress={() => navigation.navigate('OrderDetail', { orderId: selected.id })}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close"
              style={styles.dismiss}
              onPress={() => setSelectedId(null)}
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
  dismiss: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});
