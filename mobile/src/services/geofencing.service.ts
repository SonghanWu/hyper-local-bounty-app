import * as Notifications from 'expo-notifications';
import notificationService, { ensureNotificationChannel } from './notification.service';
import { distanceBetween } from '../utils/distance';
import { formatDistance } from '../utils/format';
import { dropAlerts, keyedAlert } from '../utils/alerts';

export interface GeofenceSettings {
  enabled: boolean;
  alertDistance: number; // meters
  autoPromptCancel: boolean;
  notificationEnabled: boolean;
}

interface MonitoredOrder {
  latitude: number;
  longitude: number;
  maxDistance: number;
  title: string;
  lastAlertTime: number; // Prevent alert spam
  /** Whether they have been there: until then they are still on their way */
  arrived: boolean;
}

const warningKey = (orderId: string) => `far:${orderId}`;

class GeofencingService {
  private monitoredOrders: Map<string, MonitoredOrder> = new Map();
  /** Where they were last seen */
  private here: { latitude: number; longitude: number } | null = null;
  private settings: GeofenceSettings = {
    enabled: true,
    alertDistance: 500, // Default 500m
    autoPromptCancel: true,
    notificationEnabled: true,
  };
  private alertCooldown = 300000; // Alert once per 5 minutes per order
  /** Puts the questions to the server and the news about gigs in their order */
  private moment = 0;
  /** How new what was last heard about each gig is */
  private heard = new Map<string, number>();

  /** To be noted before asking the server about gigs: its answer is no newer than this. */
  now() {
    return ++this.moment;
  }

  /** An answer can arrive after news that is newer than it: then it has no say. */
  private isOutdated(orderId: string, asOf: number) {
    if (asOf < (this.heard.get(orderId) ?? 0)) return true;
    this.heard.set(orderId, asOf);
    return false;
  }

  /**
   * Initialize notification permissions
   */
  async initialize() {
    try {
      await ensureNotificationChannel();
      if (!(await notificationService.askToAllow())) {
        console.log('⚠️ Notification permission not granted');
        return false;
      }

      console.log('✅ Geofencing notifications initialized');
      return true;
    } catch (error) {
      console.error('❌ Failed to initialize notifications:', error);
      return false;
    }
  }

  /**
   * Start monitoring an order
   */
  startMonitoring(
    orderId: string,
    orderLocation: { latitude: number; longitude: number },
    title: string,
    maxDistance?: number,
    asOf = this.now()
  ) {
    if (this.isOutdated(orderId, asOf)) return;
    if (!this.settings.enabled) {
      console.log('⚠️ Geofencing is disabled');
      return;
    }

    const radius = maxDistance || this.settings.alertDistance;
    this.monitoredOrders.set(orderId, {
      latitude: orderLocation.latitude,
      longitude: orderLocation.longitude,
      maxDistance: radius,
      title,
      // Looking at the gig again is no reason to warn again
      lastAlertTime: this.monitoredOrders.get(orderId)?.lastAlertTime ?? 0,
      arrived:
        this.monitoredOrders.get(orderId)?.arrived ||
        (!!this.here && distanceBetween(this.here, orderLocation) <= radius),
    });

    console.log(`🎯 Started monitoring order ${orderId} (max distance: ${maxDistance || this.settings.alertDistance}m)`);
  }

  /** They were here, sharing their location or not: being at a gig counts as having arrived. */
  seenAt(here: { latitude: number; longitude: number }) {
    this.here = here;
    this.monitoredOrders.forEach((order) => {
      if (distanceBetween(here, order) <= order.maxDistance) order.arrived = true;
    });
  }

  /**
   * Check current location against all monitored orders
   */
  checkLocation(currentLocation: { latitude: number; longitude: number; accuracy?: number | null }) {
    this.seenAt(currentLocation);
    if (!this.settings.enabled || this.monitoredOrders.size === 0) {
      return;
    }

    const now = Date.now();

    this.monitoredOrders.forEach((order, orderId) => {
      const distance = distanceBetween(currentLocation, order);
      // Back again: a warning nobody has read yet is not true any more
      if (distance <= order.maxDistance) this.takeBack(orderId);

      // Surely outside: with only a rough location they may be standing right there
      if (order.arrived && distance - (currentLocation.accuracy ?? 0) > order.maxDistance) {
        // Check cooldown to prevent alert spam, also if the phone's clock was set back
        if (Math.abs(now - order.lastAlertTime) > this.alertCooldown) {
          console.log(`⚠️ Geofence violation: Order ${orderId}, distance: ${Math.round(distance)}m`);
          this.triggerWarning(orderId, order.title, distance, order.maxDistance);
          order.lastAlertTime = now;
        }
      }
    });
  }

  /** Those with surely no warning in the phone's list: it can have one from before the app was closed. */
  private clean = new Set<string>();

  /** A warning that is not true any more, in the app and in the phone's list. */
  private takeBack(orderId: string) {
    dropAlerts(warningKey(orderId));
    if (this.clean.has(orderId)) return;
    this.clean.add(orderId);
    Notifications.dismissNotificationAsync(warningKey(orderId)).catch((error) =>
      console.warn('Could not take back a warning:', error),
    );
  }

  /**
   * Trigger warning when outside geofence
   */
  private async triggerWarning(
    orderId: string,
    orderTitle: string,
    currentDistance: number,
    maxDistance: number
  ) {
    const distanceText = formatDistance(currentDistance);
    const maxText = formatDistance(maxDistance);

    // Send local notification
    if (this.settings.notificationEnabled) {
      await this.sendLocalNotification(
        'You are far from this gig',
        `"${orderTitle}" - You are ${distanceText} away (max: ${maxText})`,
        orderId,
      );
    }

    // Show in-app alert with cancel option
    if (this.settings.autoPromptCancel) {
      keyedAlert(
        'You are far from this gig',
        `You are ${distanceText} away from "${orderTitle}". If you can't make it, open it from My gigs to cancel.`,
        { key: warningKey(orderId), single: true },
      );
    }
  }

  /**
   * Send local notification
   */
  private async sendLocalNotification(title: string, body: string, orderId: string) {
    try {
      this.clean.delete(orderId);
      await Notifications.scheduleNotificationAsync({
        // The next one about this gig takes its place
        identifier: warningKey(orderId),
        content: {
          title,
          body,
          sound: true,
          data: { orderId },
        },
        // Immediately. Without a channel, Android files it under "Miscellaneous"
        trigger: { channelId: 'default' },
      });
    } catch (error) {
      console.error('❌ Failed to send notification:', error);
    }
  }

  /**
   * Stop monitoring a specific order
   */
  stopMonitoring(orderId: string, asOf = this.now()) {
    if (this.isOutdated(orderId, asOf)) return;
    if (this.monitoredOrders.has(orderId)) {
      this.monitoredOrders.delete(orderId);
      this.takeBack(orderId);
      console.log(`🛑 Stopped monitoring order ${orderId}`);
    }
  }

  /**
   * Stop monitoring all orders
   */
  stopAllMonitoring() {
    this.monitoredOrders.forEach((_, orderId) => this.takeBack(orderId));
    this.monitoredOrders.clear();
    this.heard.clear();
    this.clean.clear();
    this.here = null;
    console.log('🛑 Stopped monitoring all orders');
  }

  /**
   * Get currently monitored orders
   */
  getMonitoredOrders(): string[] {
    return Array.from(this.monitoredOrders.keys());
  }

  /**
   * Update settings
   */
  updateSettings(settings: Partial<GeofenceSettings>) {
    this.settings = { ...this.settings, ...settings };
    console.log('⚙️ Geofence settings updated:', this.settings);
  }

  /**
   * Get current settings
   */
  getSettings(): GeofenceSettings {
    return { ...this.settings };
  }
}

// Export singleton instance
export default new GeofencingService();
