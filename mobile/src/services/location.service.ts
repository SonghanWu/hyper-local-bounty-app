import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import websocketService from './websocket.service';
import geofencingService from './geofencing.service';

export interface UserLocation {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  timestamp: number;
  /** Where the phone was a while ago; a fresh fix is on its way. */
  approximate?: boolean;
}

/** An older or vaguer position than this is no use for finding gigs nearby. */
const LAST_KNOWN = { maxAge: 60 * 60 * 1000, requiredAccuracy: 500 };

/** Kept on the phone once this person has switched sharing off. */
const SWITCHED_OFF = 'location_sharing_off';

/** The server forgets a position after 30 minutes, and a phone that lies still reports none. */
const STILL_HERE_MS = 10 * 60 * 1000;

const toUserLocation = ({ coords, timestamp }: Location.LocationObject): UserLocation => ({
  latitude: coords.latitude,
  longitude: coords.longitude,
  accuracy: coords.accuracy,
  timestamp,
});

class LocationService {
  private watchSubscription: Location.LocationSubscription | null = null;
  private lastUpdateTime = 0;
  private updateInterval = 5000; // Update every 5 seconds
  private isTracking = false;
  private latest: UserLocation | null = null;
  private pendingFix: Promise<UserLocation | null> | null = null;
  private switchedOff = false;
  private nextReport?: ReturnType<typeof setTimeout>;
  /** Switched off by hand: the server has to forget the last position too, as soon as it can be reached. */
  private readonly takeBack = async () => {
    if (await websocketService.stopSharing()) websocketService.off('connect', this.takeBack);
  };
  /** The server forgets where a phone is when its connection drops. */
  private readonly handleConnect = () => void this.report();

  /**
   * Request location permissions from user
   */
  async requestPermissions(): Promise<boolean> {
    try {
      const { status: foregroundStatus } = await Location.requestForegroundPermissionsAsync();

      if (foregroundStatus !== 'granted') {
        console.error('❌ Foreground location permission denied');
        return false;
      }

      console.log('✅ Location permissions granted');
      return true;
    } catch (error) {
      console.error('❌ Failed to request location permissions:', error);
      return false;
    }
  }

  /** Whether location is allowed now, without asking. */
  async isAllowed(): Promise<boolean> {
    try {
      return (await Location.getForegroundPermissionsAsync()).status === 'granted';
    } catch {
      return false;
    }
  }

  /**
   * Find the phone without making anyone wait for GPS, which can take many
   * seconds indoors. Calls back with the last known position, if there is a
   * recent one, and again with a fresh fix. Resolves with the first of them.
   */
  async locate(onLocation: (location: UserLocation) => void): Promise<UserLocation | null> {
    let fixed = false;
    const fix = this.getCurrentLocation().then((location) => {
      fixed = !!location;
      if (location) onLocation(location);
      return location;
    });
    const known = await this.getLastKnownLocation();
    if (!known || fixed) return fix;
    onLocation(known);
    return known;
  }

  /** The last position found while the app was open, for a screen's first frame. */
  getLatest(): UserLocation | null {
    if (!this.latest || Date.now() - this.latest.timestamp > LAST_KNOWN.maxAge) return null;
    return { ...this.latest, approximate: true };
  }

  private async getLastKnownLocation(): Promise<UserLocation | null> {
    const latest = this.getLatest();
    if (latest) return latest;
    try {
      const location = await Location.getLastKnownPositionAsync(LAST_KNOWN);
      return location && { ...toUserLocation(location), approximate: true };
    } catch {
      return null;
    }
  }

  /**
   * Get a fresh location. Screens asking at the same time share one GPS request.
   */
  getCurrentLocation(): Promise<UserLocation | null> {
    this.pendingFix ??= this.requestFix().finally(() => (this.pendingFix = null));
    return this.pendingFix;
  }

  private async requestFix(): Promise<UserLocation | null> {
    try {
      const location = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      });
      this.latest = toUserLocation(location);
      geofencingService.seenAt(this.latest);
      return this.latest;
    } catch (error) {
      console.error('❌ Failed to get current location:', error);
      return null;
    }
  }

  /**
   * Start continuous location tracking
   */
  async startTracking(): Promise<boolean> {
    if (this.isTracking) {
      console.log('⚠️ Location tracking already started');
      return true;
    }

    try {
      // Check permissions first
      const hasPermission = await this.requestPermissions();
      if (!hasPermission) {
        return false;
      }

      console.log('🎯 Starting location tracking...');

      this.watchSubscription = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.High,
          timeInterval: this.updateInterval,
          distanceInterval: 10, // Update if moved 10 meters
        },
        (location) => {
          this.handleLocationUpdate(location);
        }
      );

      this.isTracking = true;
      websocketService.off('connect', this.takeBack);
      await this.forgetChoice().catch(() => undefined);
      websocketService.on('connect', this.handleConnect);
      console.log('✅ Location tracking started');
      return true;
    } catch (error) {
      console.error('❌ Failed to start location tracking:', error);
      return false;
    }
  }

  /**
   * Handle location updates
   */
  private handleLocationUpdate(location: Location.LocationObject) {
    this.latest = toUserLocation(location);
    const { latitude, longitude, accuracy } = this.latest;
    geofencingService.checkLocation({ latitude, longitude, accuracy });

    // Throttled, but the newest position always gets through: there may be no other for a while
    const wait = this.lastUpdateTime + this.updateInterval - Date.now();
    if (wait > 0) this.reportIn(wait);
    else this.report();
  }

  private reportIn(ms: number) {
    clearTimeout(this.nextReport);
    this.nextReport = setTimeout(() => this.report(), ms);
  }

  /** Tell the server where the phone is. */
  private async report() {
    clearTimeout(this.nextReport);
    const { watchSubscription, latest } = this;
    if (!latest) return;
    const now = Date.now();
    const success = await websocketService.updateLocation(latest.latitude, latest.longitude);
    if (success) this.lastUpdateTime = now;
    // Switched off or on again meanwhile, or a newer position is waiting already
    if (!this.isTracking || this.watchSubscription !== watchSubscription || this.latest !== latest) return;
    if (success) this.reportIn(STILL_HERE_MS);
    else if (websocketService.getConnectionStatus()) this.reportIn(this.updateInterval);
  }

  /**
   * Stop location tracking
   */
  async stopTracking() {
    // Whoever logs in next starts afresh
    websocketService.off('connect', this.takeBack);
    clearTimeout(this.nextReport);
    websocketService.off('connect', this.handleConnect);
    if (this.watchSubscription) {
      this.watchSubscription.remove();
      this.watchSubscription = null;
      this.isTracking = false;
      console.log('🛑 Location tracking stopped');
    }
  }

  async stopSharing() {
    this.switchedOff = true;
    await this.stopTracking();
    websocketService.on('connect', this.takeBack);
    await this.takeBack();
    // Fails on a full phone; then it holds until the app is closed
    if (this.switchedOff) await AsyncStorage.setItem(SWITCHED_OFF, '1').catch(() => undefined);
  }

  /** Refreshing the list shares the position too, unless they have switched that off. */
  async reportOnce({ latitude, longitude }: UserLocation) {
    if (!this.switchedOff && !(await AsyncStorage.getItem(SWITCHED_OFF))) await websocketService.updateLocation(latitude, longitude);
  }

  /** The next person on this phone decides for themselves. */
  async forgetChoice() {
    this.switchedOff = false;
    await AsyncStorage.removeItem(SWITCHED_OFF);
  }

  /**
   * Get tracking status
   */
  isLocationTracking(): boolean {
    return this.isTracking;
  }

  /**
   * Set update interval (in milliseconds)
   */
  setUpdateInterval(interval: number) {
    this.updateInterval = interval;
    console.log(`⏱️ Location update interval set to ${interval}ms`);
  }
}

// Export singleton instance
export default new LocationService();
