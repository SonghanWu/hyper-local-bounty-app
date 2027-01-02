import { Injectable } from '@nestjs/common';
import { Agent as HttpAgent } from 'http';
import { Agent as HttpsAgent } from 'https';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Expo, ExpoClientOptions, ExpoPushMessage } from 'expo-server-sdk';
import { User } from '../users/user.entity';
import { DemoGroup, demoGroupOf } from '../orders/review-demo';
import { PushReceiptsService } from './push-receipts.service';

/** The library itself waits forever, and lets only six requests wait at once. */
const EXPO_SILENCE_MS = 10_000;
const TRY_AGAIN_MS = 1000;
/** The app says where it is when it is opened, so helpers hear of gigs for a day after that. */
export const POSITION_COUNTS_MS = 24 * 60 * 60 * 1000;

/** As the app writes it: "350 m" or "1.2 km". */
export const formatDistance = (meters: number): string =>
  Math.round(meters) >= 1000 ? `${Number((meters / 1000).toFixed(1))} km` : `${Math.round(meters)} m`;

function impatient<T extends HttpAgent>(agent: T): T {
  const connect = (agent as any).createConnection.bind(agent);
  (agent as any).createConnection = (...args: unknown[]) => {
    const socket = connect(...args);
    return socket.setTimeout(EXPO_SILENCE_MS, () => socket.destroy(new Error('Expo did not answer')));
  };
  return agent;
}

/** Each chat message is a request. The library's own 6 make them queue for minutes on a busy evening. */
const EXPO_REQUESTS_AT_ONCE = 50;

export function expoClient(options: Partial<ExpoClientOptions> = {}): Expo {
  const [http, https] = [impatient(new HttpAgent()), impatient(new HttpsAgent())];
  // node-fetch also takes a function here, which the library's types leave out
  const httpAgent = ((url: URL) => (url.protocol === 'http:' ? http : https)) as unknown as HttpAgent;
  return new Expo({ httpAgent, maxConcurrentRequests: EXPO_REQUESTS_AT_ONCE, ...options });
}

/** The app creates it before it asks for a token (notification.service.ts there). */
const ANDROID_CHANNEL = 'default';
/** A phone that was off for longer has no use for gigs that were new back then. */
const NEARBY_TTL_SECONDS = 6 * 3600;

@Injectable()
export class NotificationsService {
  private expo: Expo;

  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    private receipts: PushReceiptsService,
  ) {
    this.expo = expoClient();
  }

  /** Nobody needs them after this long, also of people who logged out or never came back. When they were last here stays. */
  async forgetOldPositions(now = Date.now()): Promise<void> {
    await this.usersRepository
      .createQueryBuilder()
      .update(User)
      .set({ lastLatitude: null, lastLongitude: null })
      .where('"lastLatitude" IS NOT NULL')
      .andWhere('("lastLocationUpdatedAt" IS NULL OR "lastLocationUpdatedAt" <= :since)', { since: new Date(now - POSITION_COUNTS_MS) })
      .execute();
  }

  /**
   * Find users near a location who should be notified
   * Uses each user's personal notification radius preference
   * Priority: Online users in Redis, fallback to recently active users in PostgreSQL
   */
  async findNearbyUsers(
    location: { latitude: number; longitude: number },
  ): Promise<Array<User & { distance: number }>> {
    const { latitude, longitude } = location;
    const maxRadius = 5000; // Query users within max possible radius (5km)

    const seenSince = new Date(Date.now() - POSITION_COUNTS_MS);

    const recentUsers = await this.usersRepository
      .createQueryBuilder('user')
      .select([
        'user.id',
        'user.name',
        'user.email',
        'user.expoPushToken',
        'user.pushNotificationsEnabled',
        'user.notificationRadius',
        'user.lastLatitude',
        'user.lastLongitude',
      ])
      .addSelect(
        `ST_Distance(
          ST_MakePoint(user.lastLongitude, user.lastLatitude)::geography,
          ST_MakePoint(:longitude, :latitude)::geography
        )`,
        'distance',
      )
      .where('user.pushNotificationsEnabled = true')
      .andWhere('user.expoPushToken IS NOT NULL')
      .andWhere('user.lastLatitude IS NOT NULL')
      .andWhere('user.lastLongitude IS NOT NULL')
      .andWhere('user.lastLocationUpdatedAt > :seenSince', { seenSince })
      .andWhere(
        `ST_DWithin(
          ST_MakePoint(user.lastLongitude, user.lastLatitude)::geography,
          ST_MakePoint(:longitude, :latitude)::geography,
          :radius
        )`,
      )
      .setParameters({ latitude, longitude, radius: maxRadius })
      .orderBy('distance', 'ASC')
      .getRawAndEntities();

    // Filter users based on their personal notification radius
    return recentUsers.entities
      .map((user, index) =>
        Object.assign(user, { distance: parseFloat(recentUsers.raw[index].distance) }),
      )
      .filter((user) => user.distance <= user.notificationRadius);
  }

  /**
   * Send push notification about new order to nearby users
   * Each user's personal notification radius preference is respected
   */
  async sendNewOrderNotification(
    orderId: string,
    orderTitle: string,
    orderReward: number,
    orderLocation: { latitude: number; longitude: number },
    requesterId: string, // Don't notify the order creator
    droppedBy?: string, // The gig is open again: news to all but the helper who left
    demoGroup: DemoGroup | null = null, // Whose gig it is: only they can open it
  ): Promise<void> {
    try {
      // Find nearby users (filtered by each user's notificationRadius)
      const nearbyUsers = await this.findNearbyUsers(orderLocation);

      // Filter out the requester and anyone who blocked them (or was blocked by them)
      const blockRows: Array<{ id: string }> = await this.usersRepository.query(
        `SELECT "blockedId" AS id FROM user_blocks WHERE "blockerId" = $1
         UNION
         SELECT "blockerId" AS id FROM user_blocks WHERE "blockedId" = $1`,
        [requesterId],
      );
      const blockedIds = new Set(blockRows.map((r) => r.id));
      const usersToNotify = nearbyUsers.filter(
        (user) => user.id !== requesterId && user.id !== droppedBy && !blockedIds.has(user.id) && demoGroupOf(user.email) === demoGroup,
      );

      if (usersToNotify.length === 0) {
        console.log('No nearby users to notify');
        return;
      }

      console.log(`Sending notifications to ${usersToNotify.length} nearby users`);

      // Prepare push messages
      const messages: ExpoPushMessage[] = usersToNotify.map((user) => ({
        to: user.expoPushToken,
        sound: 'default',
        channelId: ANDROID_CHANNEL,
        ttl: NEARBY_TTL_SECONDS,
        title: droppedBy ? '🎯 Gig nearby is open again' : '🎯 New gig nearby',
        body: `${orderTitle} - $${Number(orderReward).toFixed(2)} (${formatDistance(user.distance)} away)`,
        data: {
          type: 'NEW_ORDER',
          orderId,
          distance: user.distance,
        },
        priority: 'high',
      }));

      await this.deliver(messages);
    } catch (error) {
      console.error('Error in sendNewOrderNotification:', error.message);
    }
  }

  /** Push one message to one user, if they have push turned on. False if it can't have reached a phone. */
  async sendToUser(
    userId: string,
    title: string,
    body: string,
    data: Record<string, unknown>,
  ): Promise<void | false> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user?.pushNotificationsEnabled || !Expo.isExpoPushToken(user.expoPushToken)) return false;
    if (!(await this.deliver([{ to: user.expoPushToken, sound: 'default', channelId: ANDROID_CHANNEL, title, body, data, priority: 'high' }]))) return false;
  }

  readReceipts(): Promise<void> {
    return this.receipts.read(this.expo);
  }

  private async deliver(messages: ExpoPushMessage[]): Promise<boolean> {
    let all = true;
    for (const chunk of this.expo.chunkPushNotifications(messages)) {
      const sent = await this.deliverTogether(chunk).catch((error) => {
        console.error('Error sending push notifications:', error.message);
        return false;
      });
      all &&= sent;
    }
    return all;
  }

  /** Whether Expo took every one of them. */
  private async deliverTogether(messages: ExpoPushMessage[], isRetry = false): Promise<boolean> {
    try {
      const tickets = await this.expo.sendPushNotificationsAsync(messages);
      await this.receipts.expect(messages, tickets);
      const gone = messages
        .filter((_, i) => {
          const ticket = tickets?.[i];
          return ticket?.status === 'error' && ticket.details?.error === 'DeviceNotRegistered';
        })
        .map((message) => message.to as string);
      // By token, as they may have a new phone by now
      if (gone.length) await this.usersRepository.update({ expoPushToken: In(gone) }, { expoPushToken: null });
      return !tickets?.some((ticket) => ticket?.status === 'error');
    } catch (error) {
      if (!isRetry && [502, 503].includes(error.statusCode)) {
        await new Promise((resolve) => setTimeout(resolve, TRY_AGAIN_MS));
        return this.deliverTogether(messages, true);
      }
      // Expo takes all of a request or nothing, so one phone must not cost the others their news
      if (error.statusCode !== 400 || messages.length < 2) throw error;
      for (const part of this.takeApart(messages, error)) {
        await this.deliverTogether(part).catch((e) => console.error('Error sending push notifications:', e.message));
      }
      return false;
    }
  }

  private takeApart(messages: ExpoPushMessage[], error: any): ExpoPushMessage[][] {
    if (error.code === 'PUSH_TOO_MANY_EXPERIENCE_IDS' && error.details) {
      // Which phones belong to which Expo project
      const tokens = Object.values(error.details).filter(Array.isArray).map((list) => new Set(list));
      const parts = tokens.map((mine) => messages.filter(({ to }) => mine.has(to))).filter((part) => part.length);
      if (parts.length > 1 && parts.flat().length === messages.length) return parts;
    }
    const half = Math.ceil(messages.length / 2);
    return [messages.slice(0, half), messages.slice(half)];
  }

  /**
   * Validate Expo push token format
   */
  isValidExpoPushToken(token: string): boolean {
    return Expo.isExpoPushToken(token);
  }
}
