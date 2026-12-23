import { io, Socket } from 'socket.io-client';
import * as SecureStore from 'expo-secure-store';
import geofencingService from './geofencing.service';
import { API_BASE_URL } from '../../config/api.config';

const BACKEND_URL = API_BASE_URL; // Backend server URL
/** An answer that takes longer is lost: the connection probably dropped. */
const ANSWER_TIMEOUT_MS = 5000;

export interface LocationUpdate {
  latitude: number;
  longitude: number;
}

export interface NearbyUser {
  member: string;
  distance: string; // meters, rounded up to 100
}

export interface NearbyUsersResponse {
  success: boolean;
  users: NearbyUser[];
  error?: string;
}

type Listener = (data: any) => void;

/** Socket.IO asks for this on every (re)connection, so it always sends the current login. */
export function socketAuth(callback: (data: object) => void) {
  SecureStore.getItemAsync('token')
    .then((token) => callback({ token }))
    .catch(() => callback({}));
}

class WebSocketService {
  private socket: Socket | null = null;
  /** Kept here, so they survive a new connection and can be added before the first one. */
  private readonly listeners = new Map<string, Set<Listener>>();

  /**
   * Connect with the saved login. Resolves false if the first attempt fails;
   * the socket keeps trying in the background for as long as the app is open,
   * and 'connect' listeners hear when it succeeds.
   */
  async connect(): Promise<boolean> {
    try {
      const token = await SecureStore.getItemAsync('token');

      if (!token) {
        console.error('❌ No auth token found');
        return false;
      }

      this.disconnect();
      const socket = io(BACKEND_URL, {
        auth: socketAuth,
        // Allow polling as a fallback: websocket-only had no recovery path, so
        // any upgrade hiccup behind the ALB caused a permanent "transport error"
        // reconnect loop. Socket.io still prefers websocket and upgrades to it
        // when available; polling only kicks in if the websocket transport fails.
        transports: ['websocket', 'polling'],
        tryAllTransports: true,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
      });
      this.socket = socket;

      // Order updates arrive here whichever screen is open: no more distance
      // alerts once the other person has ended the order
      socket.on('order_accepted', (data: any) => {
        if (data?.status === 'CANCELLED' || data?.status === 'COMPLETED') {
          geofencingService.stopMonitoring(data.orderId);
        }
      });
      socket.on('disconnect', (reason) => console.log('⚠️ WebSocket disconnected:', reason));
      this.listeners.forEach((callbacks, event) =>
        callbacks.forEach((callback) => socket.on(event, callback)),
      );

      return await new Promise((resolve) => {
        socket.on('connect', () => resolve(true));
        socket.on('connect_error', (error) => {
          console.error('❌ WebSocket connection error:', error.message);
          resolve(false);
        });
        // Logged out or reconnected by hand in the meantime
        socket.on('disconnect', () => resolve(false));
      });
    } catch (error) {
      console.error('❌ Failed to connect WebSocket:', error);
      return false;
    }
  }

  /** Send and wait for the answer; never waits forever. */
  private async ask(event: string, data: object): Promise<any> {
    if (!this.socket?.connected) return { success: false, error: 'Not connected' };
    try {
      return await this.socket.timeout(ANSWER_TIMEOUT_MS).emitWithAck(event, data);
    } catch {
      return { success: false, error: 'No answer' };
    }
  }

  /**
   * Update user's location
   */
  async updateLocation(latitude: number, longitude: number): Promise<boolean> {
    const response = await this.ask('update_location', { latitude, longitude });
    if (!response?.success) console.error('❌ Failed to update location:', response?.error);
    return !!response?.success;
  }

  /**
   * Get nearby users within radius
   */
  async getNearbyUsers(
    latitude: number,
    longitude: number,
    radius: number = 500
  ): Promise<NearbyUsersResponse> {
    const response = await this.ask('get_nearby_users', { latitude, longitude, radius });
    if (response?.success) return response;
    console.error('❌ Failed to get nearby users:', response?.error);
    return { success: false, users: [], error: response?.error };
  }

  /**
   * Logout (disable push notifications)
   */
  async logout(): Promise<boolean> {
    return !!(await this.ask('logout', {}))?.success;
  }

  /**
   * Disconnect WebSocket. Listeners stay for the next connection.
   */
  disconnect() {
    this.socket?.disconnect();
    this.socket = null;
  }

  /**
   * Check if WebSocket is connected
   */
  getConnectionStatus(): boolean {
    return !!this.socket?.connected;
  }

  /**
   * Listen to WebSocket events
   */
  on(event: string, callback: Listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(callback);
    this.socket?.on(event, callback);
  }

  /**
   * Remove WebSocket event listener
   */
  off(event: string, callback: Listener) {
    this.listeners.get(event)?.delete(callback);
    this.socket?.off(event, callback);
  }
}

// Export singleton instance
export default new WebSocketService();
