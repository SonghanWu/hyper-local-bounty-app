import * as Location from 'expo-location';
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
    const now = Date.now();
    this.latest = toUserLocation(location);

    // Throttle updates to avoid sending too frequently
    if (now - this.lastUpdateTime < this.updateInterval) {
      return;
    }

    const { latitude, longitude, accuracy } = location.coords;

    console.log(`📍 Location update: (${latitude.toFixed(6)}, ${longitude.toFixed(6)}), accuracy: ${accuracy?.toFixed(1)}m`);

    // Check geofencing for monitored orders
    geofencingService.checkLocation({ latitude, longitude, accuracy });

    // Send location to backend via WebSocket
    websocketService.updateLocation(latitude, longitude)
      .then((success) => {
        if (success) {
          this.lastUpdateTime = now;
        }
      })
      .catch((error) => {
        console.error('❌ Failed to send location update:', error);
      });
  }

  /**
   * Stop location tracking
   */
  async stopTracking() {
    if (this.watchSubscription) {
      this.watchSubscription.remove();
      this.watchSubscription = null;
      this.isTracking = false;
      console.log('🛑 Location tracking stopped');
    }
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
