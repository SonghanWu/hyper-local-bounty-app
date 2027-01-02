import { Platform } from 'react-native';
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import websocketService from './websocket.service';
import geofencingService from './geofencing.service';
import { distanceBetween } from '../utils/distance';

export interface UserLocation {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  timestamp: number;
  /** Where the phone was a while ago; a fresh fix is on its way. */
  approximate?: boolean;
  /** Rough, but where the phone is now. */
  current?: boolean;
}

/** Something to look at while the phone finds itself. Older or vaguer than this is no use for finding gigs nearby. */
const LAST_KNOWN = { maxAge: 24 * 60 * 60 * 1000, requiredAccuracy: 500 };
/** They have probably moved since, so it is worth asking for a quick, rough position too. */
const RECENT_MS = 60 * 60 * 1000;

/** Kept on the phone once this person has switched sharing off: '1', or their id while nobody is logged in. */
const SWITCHED_OFF = 'location_sharing_off';
/** This phone has told the server where it was. */
const SHARED = 'location_shared';

/** A phone that lies still reports no positions, but its owner is still there. */
const STILL_HERE_MS = 10 * 60 * 1000;

/** A phone can leave a request unanswered for good. Longer than an exact position takes. */
const FIX_TIMEOUT_MS = 20_000;
const LAST_KNOWN_TIMEOUT_MS = 5_000;

function withinTime<T>(ms: number, request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The phone did not say where it is')), ms);
  });
  return Promise.race([request, tooLate]).finally(() => clearTimeout(timer));
}

/** They said no to Android's question about better accuracy, during this run of the app. */
let keepsAccuracy = false;
/** A new run of the app. */
export const forgetAccuracyAnswer = () => void (keepsAccuracy = false);

/**
 * Android asks to switch on location, or only its better accuracy, and a no
 * fails the request without trying GPS (LocationModule.kt). With GPS on, that
 * still finds the phone, and nobody has to be asked again.
 */
async function askOnce<T>(
  options: Location.LocationOptions,
  request: (options: Location.LocationOptions) => Promise<T>,
): Promise<T> {
  const isOn = () => Location.hasServicesEnabledAsync().catch(() => false);
  const quietly = { ...options, mayShowUserSettingsDialog: false };
  if (keepsAccuracy && (await isOn())) return request(quietly);
  try {
    return await request(options);
  } catch (error: any) {
    if (!/unsatisfied/i.test(error?.message ?? '') || !(await isOn())) throw error;
    keepsAccuracy = true;
    return request(quietly);
  }
}

/** The phone lost itself for a moment, e.g. underground. */
const WATCH_AGAIN_MS = 10_000;

/**
 * On an iPhone one error ends a watch for good, without a word unless asked
 * (LocationsStreamer.swift), so start it again then. Throws if it can't start the first time.
 */
async function keepWatching(
  options: Location.LocationOptions,
  onLocation: Location.LocationCallback,
): Promise<{ remove: () => void }> {
  let isOver = false;
  let current: Location.LocationSubscription | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const startAgain = () => {
    current?.remove();
    current = undefined;
    clearTimeout(timer);
    // Nobody asked this time, so no dialog about it
    if (!isOver) timer = setTimeout(() => start({ ...options, mayShowUserSettingsDialog: false }).catch(startAgain), WATCH_AGAIN_MS);
  };
  const start = async (how: Location.LocationOptions) => {
    let hasFailed = false;
    const watch = await Location.watchPositionAsync(how, onLocation, () => {
      hasFailed = true;
      if (current === watch) startAgain();
    });
    if (isOver) return watch.remove();
    current = watch;
    if (hasFailed) startAgain();
  };
  await askOnce(options, start);
  return {
    remove: () => {
      isOver = true;
      clearTimeout(timer);
      current?.remove();
    },
  };
}

const toUserLocation = ({ coords, timestamp }: Location.LocationObject): UserLocation => ({
  latitude: coords.latitude,
  longitude: coords.longitude,
  accuracy: coords.accuracy,
  timestamp,
});

/** Found just now, exactly or roughly: not where the phone was some time ago. */
export const isFromNow = (location: UserLocation) => !location.approximate || !!location.current;

/** How to turn on the phone's own location switch, which PinGig's page in Settings doesn't have. */
export const turnOnLocation = () =>
  Platform.OS === 'ios'
    ? 'Turn on Location Services in Settings, under Privacy & Security.'
    : "Turn on your phone's location.";

class LocationService {
  private watchSubscription: { remove: () => void } | null = null;
  private lastUpdateTime = 0;
  private updateInterval = 5000; // Update every 5 seconds
  private isTracking = false;
  /** Finding the phone for the first time takes a while, so the switch can be tapped again before it is on. */
  private starting: Promise<boolean> | null = null;
  private latest: UserLocation | null = null;
  /** Where a screen that follows the phone last saw it: newer, but rougher. */
  private followed: UserLocation | null = null;
  private pendingFix: Promise<UserLocation | null> | null = null;
  /** For a phone that can't store SWITCHED_OFF, e.g. because it is full. */
  private switchedOff = false;
  /** Whose choice that was, once their login has expired. */
  private choiceOf = '';
  private pendingRoughFix: Promise<UserLocation | null> | null = null;
  private nextReport?: ReturnType<typeof setTimeout>;
  /** Switched off by hand: the server has to forget the last position too, as soon as it can be reached. */
  private readonly takeBack = async () => {
    if (!(await websocketService.stopSharing())) return;
    websocketService.off('connect', this.takeBack);
    await this.forgetShared().catch(() => undefined);
  };
  /** Anything that changed while there was no connection. */
  private readonly handleConnect = () => void this.reportStillHere();

  /**
   * Request location permissions from user
   */
  async requestPermissions(): Promise<boolean> {
    // Android pauses and resumes the app for every request, also when it is allowed already
    if (await this.isAllowed()) return true;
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

  /** Whether the phone's own location switch is on. */
  async isSwitchedOnHere(): Promise<boolean> {
    try {
      return await Location.hasServicesEnabledAsync();
    } catch {
      return true;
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

  /** Never asked, or an iPhone's "Allow once" has run out: Settings has nothing to switch on yet. */
  async canAskFirst(): Promise<boolean> {
    try {
      return (await Location.getForegroundPermissionsAsync()).status === 'undetermined';
    } catch {
      return false;
    }
  }

  /**
   * Find the phone without making anyone wait for GPS: an iPhone takes up to ten
   * seconds for an exact position. Calls back with the last known position, if
   * there is one, with a quick rough one unless that was recent, and again with
   * the exact one. Resolves with the first of them. With location switched off,
   * Android shows its own dialog, unless `mayAsk` is false: closing that brings
   * the app back, which must not open it again.
   */
  async locate(onLocation: (location: UserLocation) => void, mayAsk = true): Promise<UserLocation | null> {
    let fixed = false;
    const fix = this.getCurrentLocation(mayAsk).then((location) => {
      fixed = !!location;
      if (location) onLocation(location);
      return location;
    });
    const known = await this.getLastKnownLocation();
    if (fixed) return fix;
    if (known) onLocation(known);
    const askRough = () =>
      this.getRoughLocation().then((location) => {
        if (location && !fixed) onLocation(location);
        return location;
      });
    if (known && Date.now() - known.timestamp < RECENT_MS) {
      // GPS may never answer, e.g. indoors: the server still has to hear where they are
      fix.then((location) => location ?? askRough());
      return known;
    }
    const rough = askRough();
    if (known) return known;
    return new Promise((resolve) => {
      rough.then((location) => location && resolve(location));
      fix.then(async (location) => resolve(location ?? (await rough)));
    });
  }

  /** The last position found while the app was open, for a screen's first frame. */
  getLatest(): UserLocation | null {
    const { latest, followed } = this;
    const last = latest && followed ? (followed.timestamp > latest.timestamp ? followed : latest) : (latest ?? followed);
    if (!last || Date.now() - last.timestamp > RECENT_MS) return null;
    return { ...last, approximate: true };
  }

  private async getLastKnownLocation(): Promise<UserLocation | null> {
    const latest = this.getLatest();
    if (latest) return latest;
    try {
      const location = await withinTime(LAST_KNOWN_TIMEOUT_MS, Location.getLastKnownPositionAsync(LAST_KNOWN));
      return location && { ...toUserLocation(location), approximate: true };
    } catch {
      return null;
    }
  }

  /**
   * Get a fresh location. Screens asking at the same time share one GPS request.
   */
  getCurrentLocation(mayAsk = true): Promise<UserLocation | null> {
    this.pendingFix ??= this.requestFix(mayAsk).finally(() => (this.pendingFix = null));
    return this.pendingFix;
  }

  /** From Wi-Fi and cell towers, good to about 100 meters: enough for a list, not for posting. */
  private getRoughLocation(): Promise<UserLocation | null> {
    this.pendingRoughFix ??= withinTime(
      FIX_TIMEOUT_MS,
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced, mayShowUserSettingsDialog: false }),
    )
      .then((location) => ({ ...toUserLocation(location), approximate: true, current: true }))
      .catch(() => null)
      .finally(() => (this.pendingRoughFix = null));
    return this.pendingRoughFix;
  }

  private async requestFix(mayAsk: boolean): Promise<UserLocation | null> {
    try {
      const location = await askOnce(
        { accuracy: Location.Accuracy.High, mayShowUserSettingsDialog: mayAsk },
        (options) => withinTime(FIX_TIMEOUT_MS, Location.getCurrentPositionAsync(options)),
      );
      this.latest = toUserLocation(location);
      geofencingService.seenAt(this.latest);
      return this.latest;
    } catch (error) {
      console.error('❌ Failed to get current location:', error);
      return null;
    }
  }

  /**
   * Start continuous location tracking. False if that isn't possible, or if it
   * was stopped before it had started.
   */
  startTracking(): Promise<boolean> {
    if (this.starting) return this.starting;
    const starting: Promise<boolean> = this.watch(() => this.starting === starting).finally(() => {
      if (this.starting === starting) this.starting = null;
    });
    return (this.starting = starting);
  }

  private async watch(isWanted: () => boolean): Promise<boolean> {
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

      const watch = await keepWatching(
        {
          accuracy: Location.Accuracy.High,
          timeInterval: this.updateInterval,
          distanceInterval: 10, // Update if moved 10 meters
        },
        (location) => {
          if (isWanted() || this.isTracking) this.handleLocationUpdate(location);
        }
      );
      if (!isWanted()) {
        watch.remove();
        return false;
      }

      this.watchSubscription = watch;
      this.isTracking = true;
      websocketService.off('connect', this.takeBack);
      websocketService.on('connect', this.handleConnect);
      await this.forgetChoice().catch(() => undefined);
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
    // Not longer, even if the phone's clock was set back
    if (wait > 0) this.reportIn(Math.min(wait, this.updateInterval));
    else this.report();
  }

  private reportIn(ms: number) {
    clearTimeout(this.nextReport);
    this.nextReport = setTimeout(() => this.report(), ms);
  }

  private async tell({ latitude, longitude }: Pick<UserLocation, 'latitude' | 'longitude'>) {
    await AsyncStorage.setItem(SHARED, '1').catch(() => undefined);
    return websocketService.updateLocation(latitude, longitude);
  }

  /** Nothing new for a while. With the phone's location off, they may have gone anywhere. */
  private async reportStillHere() {
    const { watchSubscription, latest } = this;
    const isOn = await this.isSwitchedOnHere();
    if (this.watchSubscription !== watchSubscription || this.latest !== latest) return;
    if (isOn) await this.report();
    else this.nextReport = setTimeout(() => this.reportStillHere(), STILL_HERE_MS);
  }

  /** Tell the server where the phone is. */
  private async report() {
    clearTimeout(this.nextReport);
    const { watchSubscription, latest } = this;
    if (!latest) return;
    const now = Date.now();
    // Before the answer, or on a slow connection every step would be reported at once
    const before = this.lastUpdateTime;
    this.lastUpdateTime = now;
    const success = await this.tell(latest);
    if (!success && this.lastUpdateTime === now) this.lastUpdateTime = before;
    // Switched off or on again meanwhile, or a newer position is waiting already
    if (!this.isTracking || this.watchSubscription !== watchSubscription || this.latest !== latest) return;
    if (success) this.nextReport = setTimeout(() => this.reportStillHere(), STILL_HERE_MS);
    else if (websocketService.getConnectionStatus()) this.reportIn(this.updateInterval);
  }

  /**
   * Stop location tracking
   */
  async stopTracking() {
    this.starting = null;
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

  /** Switched off by hand, until switched on again. */
  async stopSharing() {
    this.switchedOff = true;
    await AsyncStorage.setItem(SWITCHED_OFF, '1').catch(() => undefined);
    await this.forgetPosition();
  }

  async isSwitchedOff(): Promise<boolean> {
    // If in doubt, share nothing
    return this.switchedOff || !!(await AsyncStorage.getItem(SWITCHED_OFF).catch(() => '1'));
  }

  /** Being switched on: the phone may still be asking, and the choice changes once it works. */
  isStarting(): boolean {
    return !!this.starting;
  }

  /** The server forgets where they are, for now. */
  async forgetPosition() {
    await this.stopTracking();
    websocketService.on('connect', this.takeBack);
    await this.takeBack();
  }

  /**
   * Location isn't allowed here. Only a phone that has said where it was takes
   * that back: on a tablet that never did, the position is the other phone's.
   */
  async forgetOwnPosition() {
    // Or the next connection would be told again
    this.latest = this.followed = null;
    if (await AsyncStorage.getItem(SHARED).catch(() => '1')) await this.forgetPosition();
  }

  forgetShared() {
    return AsyncStorage.removeItem(SHARED);
  }

  /** Opening the app tells the server where to look for gigs for them, unless they have switched that off. */
  async reportOnce({ latitude, longitude }: UserLocation) {
    // Without a connection there is nobody to tell: reportLatest does once it is up
    if (!websocketService.getConnectionStatus() || (await this.isSwitchedOff())) return;
    websocketService.off('connect', this.takeBack);
    await this.tell({ latitude, longitude });
  }

  /** The same on a new connection. False if there is no exact position that still says where they are. */
  async reportLatest(): Promise<boolean> {
    if (!this.latest || Date.now() - this.latest.timestamp >= STILL_HERE_MS) return false;
    await this.reportOnce(this.latest);
    return true;
  }

  /**
   * Calls back as the phone moves, for a screen that shows what is around it.
   * Resolves with how to stop, or null if it can't be followed just now.
   */
  async follow(onLocation: (location: UserLocation) => void): Promise<(() => void) | null> {
    try {
      const watch = await keepWatching(
        { accuracy: Location.Accuracy.Balanced, distanceInterval: 50, mayShowUserSettingsDialog: false },
        (location) => {
          const here = toUserLocation(location);
          const last = this.getLatest();
          // A rougher look at the same place is no news
          if (!last || distanceBetween(last, here) > (here.accuracy ?? 0)) this.followed = here;
          onLocation(here);
        },
      );
      return () => watch.remove();
    } catch {
      return null;
    }
  }

  /** Their login expired: when they are back, it is still switched off. */
  async keepChoiceFor(userId: string) {
    if (!(await this.isSwitchedOff())) return;
    this.switchedOff = true;
    this.choiceOf = userId;
    await AsyncStorage.setItem(SWITCHED_OFF, userId);
  }

  /** Someone is logged in. Not the one it was kept for: they decide for themselves. */
  async settleChoice(userId: string) {
    const kept = this.choiceOf || (await AsyncStorage.getItem(SWITCHED_OFF).catch(() => null));
    if (!kept || kept === '1') return;
    if (kept !== userId) return this.forgetChoice().catch(() => undefined);
    this.choiceOf = '';
    await AsyncStorage.setItem(SWITCHED_OFF, '1').catch(() => undefined);
  }

  /** The next person on this phone decides for themselves. */
  async forgetChoice() {
    this.switchedOff = false;
    this.choiceOf = '';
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
