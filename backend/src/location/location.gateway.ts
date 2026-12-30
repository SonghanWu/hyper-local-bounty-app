import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayInit,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { UseGuards } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { JwtService } from '@nestjs/jwt';
import { admitSocket } from '../auth/socket-login';
import { UsersService } from '../users/users.service';

interface LocationUpdatePayload {
  latitude: number;
  longitude: number;
}

@WebSocketGateway({
  cors: {
    origin: true,
    credentials: true,
  },
  pingTimeout: 60000,      // 60 seconds - client must respond to ping within this time
  pingInterval: 25000,     // 25 seconds - send ping every 25 seconds
})
export class LocationGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  constructor(
    private redisService: RedisService,
    private jwtService: JwtService,
    private usersService: UsersService,
  ) {}

  afterInit() {
    this.usersService.sessionsEnded.subscribe((userId) => {
      this.server.in(userId).disconnectSockets();
      // The line above needs Redis, also for people on this server
      this.server.local.in(userId).disconnectSockets();
    });
  }

  async handleConnection(client: Socket) {
    await admitSocket(client, this.jwtService, this.usersService, (userId) => userId);
  }

  async handleDisconnect(client: Socket) {
    const userId = client.data.userId;
    if (userId) {
      // Remove user location from Redis when they disconnect
      // (This happens for both logout and backgrounding)
      // (A failure here has nobody to answer to and would stop the server.)
      await this.redisService
        .removeUserLocation(userId)
        .catch((error) => console.error('Could not remove a location:', error.message));
      console.log(`❌ User ${userId} disconnected from WebSocket`);
    }
  }

  /** One at a time per phone, in the order sent: a slow update must not undo a "stop sharing" after it. */
  private inTurn<T>(client: Socket, work: () => Promise<T>): Promise<T> {
    const mine: Promise<T> = (client.data.locationTurn ?? Promise.resolve()).then(work);
    client.data.locationTurn = mine.catch(() => undefined);
    return mine;
  }

  /** Only from older apps: they don't say which phone it is. Newer ones use /auth/forget-phone. */
  @SubscribeMessage('logout')
  async handleLogout(@ConnectedSocket() client: Socket) {
    const userId = client.data.userId;

    if (!userId) {
      return { error: 'Unauthorized' };
    }

    try {
      // Disable push notifications for logged out users
      await this.usersService.updatePushNotifications(userId, false);

      // Remove from Redis
      await this.redisService.removeUserLocation(userId);

      console.log(`🚪 User ${userId} logged out - push notifications disabled`);

      return {
        success: true,
        message: 'Logged out successfully',
      };
    } catch (error) {
      console.error('Failed to handle logout:', error);
      return { error: 'Failed to logout' };
    }
  }

  @SubscribeMessage('update_location')
  async handleLocationUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: LocationUpdatePayload,
  ) {
    const userId = client.data.userId;

    if (!userId) {
      return { error: 'Unauthorized' };
    }

    const { latitude, longitude } = data ?? ({} as any);

    // Validate coordinates
    if (
      typeof latitude !== 'number' ||
      typeof longitude !== 'number' ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      return { error: 'Invalid coordinates' };
    }

    return this.inTurn(client, () => this.keepLocation(userId, latitude, longitude));
  }

  private async keepLocation(userId: string, latitude: number, longitude: number) {
    try {
      // Update location in Redis (for real-time queries)
      await this.redisService
        .updateUserLocation(userId, longitude, latitude)
        .catch((error) => console.error('Location not in Redis:', error.message));

      // Update location in PostgreSQL (for persistent storage and push notifications)
      await this.usersService.updateUserLocation(userId, {
        lastLatitude: latitude,
        lastLongitude: longitude,
        lastLocationUpdatedAt: new Date(),
      });

      console.log(`📍 Updated location for user ${userId}: (${latitude}, ${longitude})`);

      return {
        success: true,
        message: 'Location updated successfully',
      };
    } catch (error) {
      console.error('Failed to update location:', error);
      return { error: 'Failed to update location' };
    }
  }

  /** Switched off on the phone: no more news of gigs near the last known spot. */
  @SubscribeMessage('stop_sharing')
  async handleStopSharing(@ConnectedSocket() client: Socket) {
    const userId = client.data.userId;
    if (!userId) return { error: 'Unauthorized' };
    return this.inTurn(client, () => this.forgetLocation(userId));
  }

  private async forgetLocation(userId: string) {
    try {
      await this.redisService
        .removeUserLocation(userId)
        .catch((error) => console.error('Could not remove a location:', error.message));
      await this.usersService.updateUserLocation(userId, {
        lastLatitude: null,
        lastLongitude: null,
        lastLocationUpdatedAt: null,
      });
      return { success: true };
    } catch (error) {
      console.error('Failed to forget a location:', error);
      return { error: 'Failed to forget location' };
    }
  }

  // Send notification to a specific user (for order acceptance)
  sendOrderAcceptedNotification(userId: string, orderData: any) {
    // No socket server when running as a script (scripts/resolve-dispute)
    this.server?.to(userId).emit('order_accepted', orderData);
    console.log(`📨 Sent order acceptance notification to user ${userId}`);
  }
}
