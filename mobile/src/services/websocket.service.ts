import { AppState, type NativeEventSubscription } from 'react-native';
import { io, Socket } from 'socket.io-client';
import * as SecureStore from 'expo-secure-store';
import geofencingService from './geofencing.service';
import { API_BASE_URL } from '../../config/api.config';
import { isLoginExpired } from '../utils/showError';
import { untilReadable } from '../utils/untilReadable';
import api from './api';
import { currentLogin } from './login';

const BACKEND_URL = API_BASE_URL; // Backend server URL
/** An answer that takes longer is lost: the connection probably dropped. */
const ANSWER_TIMEOUT_MS = 5000;
/** Before coming back after the server hung up, so a server in trouble isn't flooded. */
export const COME_BACK_MS = 2000;
/** The longest pause between two tries to reconnect. */
export const RECONNECT_MS = 5000;
/** After this long in the background a connection may be dead without the phone knowing. */
const STALE_AFTER_MS = 30_000;

export interface LocationUpdate {
  latitude: number;
  longitude: number;
}

/** Now, not after the pause between tries, and not when the phone notices that the line is dead. */
export function startAgain({ io: manager }: Socket) {
  manager['disconnect']();
  manager.open();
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
  private appState: NativeEventSubscription | null = null;
  private leftAt: number | null = null;
  private giveUp: (() => void) | null = null;
  private readonly alongside = new Set<Socket>();

  /** Another socket that has to come back with the app. Socket.IO often gives it a connection of its own. */
  bringAlong(socket: Socket): () => void {
    this.alongside.add(socket);
    return () => this.alongside.delete(socket);
  }

  /**
   * Connect with the saved login. Resolves false if the first attempt fails;
   * the socket keeps trying in the background for as long as the app is open,
   * and 'connect' listeners hear when it succeeds.
   */
  async connect(): Promise<boolean> {
    const login = currentLogin();
    try {
      const token = await untilReadable(() => SecureStore.getItemAsync('token'));

      if (!token) {
        console.error('❌ No auth token found');
        return false;
      }

      // Logged out meanwhile
      if (login !== currentLogin()) return false;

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
        reconnectionDelayMax: RECONNECT_MS,
      });
      this.socket = socket;
      this.appState = AppState.addEventListener('change', (state) => this.onAppState(state));

      // Order updates arrive here whichever screen is open: no more distance
      // alerts once nobody has to be there any more
      socket.on('order_accepted', (data: any) => {
        // Anything else ends it or puts it on hold; what is read next says if it goes on
        if (data?.status && data.status !== 'ACCEPTED') {
          geofencingService.stopMonitoring(data.orderId);
        }
      });
      socket.on('disconnect', (reason) => {
        console.log('⚠️ WebSocket disconnected:', reason);
        // It comes back by itself, except when the server hung up
        if (reason === 'io server disconnect') setTimeout(() => this.comeBack(socket), COME_BACK_MS);
      });
      this.listeners.forEach((callbacks, event) =>
        callbacks.forEach((callback) => socket.on(event, callback)),
      );

      return await new Promise((resolve) => {
        socket.on('connect', () => resolve(true));
        socket.on('connect_error', (error) => {
          console.error('❌ WebSocket connection error:', error.message);
          resolve(false);
        });
        socket.on('disconnect', () => resolve(false));
        // Logged out or reconnected by hand before it was ever up: the socket says nothing
        this.giveUp = () => resolve(false);
      });
    } catch (error) {
      console.error('❌ Failed to connect WebSocket:', error);
      return false;
    }
  }

  private onAppState(state: string) {
    if (state === 'background') this.leftAt ??= Date.now();
    if (state !== 'active') return;
    const longAway = this.leftAt !== null && Date.now() - this.leftAt > STALE_AFTER_MS;
    this.leftAt = null;
    const restarted = new Set<unknown>();
    for (const socket of [this.socket, ...this.alongside]) {
      // Not active: the server hung up, which comeBack() and the chat look into
      if (!socket?.active || (socket.connected && !longAway) || restarted.has(socket.io)) continue;
      restarted.add(socket.io);
      startAgain(socket);
    }
  }

  /** The server hung up: this login has ended, which any request finds out, or it had trouble checking it. */
  private async comeBack(socket: Socket) {
    if (this.socket !== socket) return;
    const ended = await api
      .get('/users/me')
      .then(() => false)
      .catch(isLoginExpired);
    if (!ended && this.socket === socket) socket.connect();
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

  /** The server forgets where this phone was. */
  async stopSharing(): Promise<boolean> {
    return !!(await this.ask('stop_sharing', {}))?.success;
  }

  /**
   * Disconnect WebSocket. Listeners stay for the next connection.
   */
  disconnect() {
    this.appState?.remove();
    this.appState = null;
    this.leftAt = null;
    this.socket?.disconnect();
    this.socket = null;
    this.giveUp?.();
    this.giveUp = null;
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
