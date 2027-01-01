import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Not, Repository, IsNull } from 'typeorm';
import { randomBytes } from 'crypto';
import * as bcrypt from 'bcrypt';
import { Subject } from 'rxjs';
import { noteChatWasShut } from '../safety/chat-was-shut';
import { User } from './user.entity';
import { Order, OrderStatus } from '../orders/order.entity';
import { isReviewDemoEmail } from '../orders/review-demo';
import { stampsFor } from './stamps';

/** A request that was on its way while the account was deleted or suspended must not write anything back. */
const stillHere = (id: string) => ({ id, deletedAt: IsNull(), suspendedAt: IsNull() });

@Injectable()
export class UsersService {
  /** Ids of people whose logins just ended. The gateways hang up on their open sockets. */
  readonly sessionsEnded = new Subject<string>();

  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    private dataSource: DataSource,
  ) {}

  async findByEmail(email: string): Promise<User | null> {
    return this.usersRepository.findOne({ where: { email } });
  }

  /** Whether someone has this address in any letter case; older accounts kept theirs as typed. */
  async isEmailTaken(email: string): Promise<boolean> {
    return this.usersRepository
      .createQueryBuilder('u')
      .where('LOWER(u.email) = LOWER(:email)', { email })
      .getExists();
  }

  /** Everyone with this address in any letter case: first the one written like this, then the oldest. */
  async findAllByEmail(email: string): Promise<User[]> {
    const users = await this.usersRepository
      .createQueryBuilder('u')
      .where('LOWER(u.email) = LOWER(:email) AND u.deletedAt IS NULL', { email })
      .orderBy('u.createdAt', 'ASC')
      .getMany();
    return users.sort((a, b) => Number(b.email === email) - Number(a.email === email));
  }

  /**
   * More than one only for accounts from before the ways to write a number were compared:
   * then the one that is stored as it was typed comes first.
   */
  async findAllByPhone(forms: string[]): Promise<User[]> {
    const users = await this.usersRepository.find({ where: { phone: In(forms) } });
    return users.sort((a, b) => forms.indexOf(a.phone) - forms.indexOf(b.phone));
  }

  /** Stripe repeats its events. */
  async noteReturnedPayout(userId: string, payoutId: string, manager: EntityManager): Promise<void> {
    await manager.update(User, userId, { returnedPayoutId: payoutId });
  }

  knowsReturnedPayout(userId: string, payoutId: string): Promise<boolean> {
    return this.usersRepository.existsBy({ id: userId, returnedPayoutId: payoutId });
  }

  async findByStripeAccount(stripeAccountId: string): Promise<User | null> {
    return this.usersRepository.findOne({ where: { stripeAccountId } });
  }

  async findById(id: string): Promise<User | null> {
    return this.usersRepository.findOne({ where: { id } });
  }

  async create(userData: Partial<User>): Promise<User> {
    const user = this.usersRepository.create(userData);
    return this.usersRepository.save(user);
  }

  async updateUserLocation(
    userId: string,
    locationData: {
      lastLatitude: number;
      lastLongitude: number;
      lastLocationUpdatedAt: Date;
    },
  ): Promise<void> {
    await this.usersRepository.update(stillHere(userId), locationData);
  }

  async updatePushNotifications(
    userId: string,
    enabled: boolean,
  ): Promise<void> {
    await this.usersRepository.update(userId, {
      pushNotificationsEnabled: enabled,
    });
  }

  /** Writes only the given columns and returns the fresh user, or null if nothing matches `read`. */
  async update(userId: string, changes: Partial<User>, read: { password?: string } = {}): Promise<User | null> {
    if (Object.keys(changes).length > 0) {
      const { affected } = await this.usersRepository.update({ ...stillHere(userId), ...read }, changes);
      if (!affected && read.password) return null;
    }
    return this.findById(userId);
  }

  /** The caller's own stamps, worked out from the gigs they finished. */
  async getStamps(userId: string) {
    const finished = { status: OrderStatus.COMPLETED };
    const orders = await this.dataSource.getRepository(Order).find({
      select: ['id', 'requesterId', 'helperId', 'createdAt', 'acceptedAt', 'completedAt', 'updatedAt'],
      where: [
        { ...finished, requesterId: userId },
        { ...finished, helperId: userId },
      ],
    });
    const gigs = orders
      .filter((order) => order.helperId)
      // The oldest gigs didn't note when they were completed
      .map((order) => ({ ...order, finishedAt: order.completedAt ?? order.updatedAt }))
      .sort((a, b) => a.finishedAt.getTime() - b.finishedAt.getTime() || a.id.localeCompare(b.id));
    return stampsFor(gigs, userId);
  }

  /**
   * Someone logged out on this phone: it gets nobody's notifications. Without those, where
   * they were is of no use, and they may have switched alerts off while there was no connection.
   */
  async forgetPushToken(expoPushToken: string): Promise<void> {
    await this.usersRepository.update(
      { expoPushToken },
      { expoPushToken: null, lastLatitude: null, lastLongitude: null, lastLocationUpdatedAt: null },
    );
  }

  /** `login` is the account as the caller's login was checked against it. */
  async savePushToken(userId: string, expoPushToken: string, login?: Pick<User, 'sessionsValidFrom'>): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const users = manager.getRepository(User);
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext('push-token'), hashtext($1))`, [expoPushToken]);
      // Two people who swapped phones take each other's rows: always in the same order, or both wait forever.
      // NO KEY, as here and below, lets a chat message or a block that only points at the user through
      await manager.query(
        `SELECT id FROM users WHERE id = $1 OR "expoPushToken" = $2 ORDER BY id FOR NO KEY UPDATE`,
        [userId, expoPushToken],
      );
      // That login may have ended since it was checked
      if (login) {
        const now = await users.findOneBy({ id: userId });
        if (now?.sessionsValidFrom?.getTime() !== login.sessionsValidFrom?.getTime()) return;
      }
      // A phone belongs to whoever signed in last; otherwise the previous
      // account's notifications keep arriving on it.
      await users.update({ expoPushToken, id: Not(userId) }, { expoPushToken: null });
      await users.update(stillHere(userId), {
        expoPushToken,
        pushNotificationsEnabled: true, // Auto-enable when token is registered
      });
    });
  }

  /**
   * Lock a user row and make sure the account still exists. Taken before an
   * order is posted or accepted, so that can't race with deleteAccount().
   */
  async lockActiveUser(manager: EntityManager, userId: string): Promise<void> {
    const user = await manager.findOne(User, {
      where: { id: userId },
      // Deleting and suspending take FOR UPDATE, which this still keeps out
      lock: { mode: 'for_no_key_update' },
    });
    if (!user || user.deletedAt || user.suspendedAt) {
      throw new UnauthorizedException();
    }
  }

  /** No login works any more, and no alerts go to their phone. The team lifts it (scripts/moderate). */
  async suspend(userId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const user = await manager.findOneOrFail(User, { where: { id: userId }, lock: { mode: 'pessimistic_write' } });
      if (user.suspendedAt) return;
      await manager.update(User, userId, {
        suspendedAt: new Date(),
        sessionsValidFrom: User.nextSession(user.sessionsValidFrom),
        expoPushToken: null,
        lastLatitude: null,
        lastLongitude: null,
        lastLocationUpdatedAt: null,
      });
    });
    this.sessionsEnded.next(userId);
  }

  async unsuspend(userId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const { affected } = await manager.update(User, { id: userId, suspendedAt: Not(IsNull()) }, { suspendedAt: null });
      if (affected) await noteChatWasShut(manager, '$1 IN (o."requesterId", o."helperId")', [userId]);
    });
  }

  /**
   * Delete the user's account (App Store guideline 5.1.1(v)).
   *
   * Refused while the user still has open orders, because those hold escrowed
   * rewards that must be settled first. Otherwise personal data is wiped and
   * the login is made unusable; the row itself is kept so orders, chat and
   * wallet transactions of the other party stay consistent.
   */
  async deleteAccount(userId: string, unverifiedOnly = false): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const user = await manager
        .getRepository(User)
        .createQueryBuilder('u')
        .setLock('pessimistic_write')
        .where('u.id = :userId', { userId })
        .getOne();
      if (!user || user.deletedAt) {
        throw new NotFoundException('User not found');
      }
      // "Start again" is for a mistyped address, and this one was verified on another phone
      if (unverifiedOnly && user.emailVerified) {
        throw new ConflictException('Your email is verified already, so nothing was deleted.');
      }

      const [{ count }] = await manager.query(
        `SELECT COUNT(*)::int AS count FROM orders
         WHERE ("requesterId" = $1 AND status IN ('PENDING', 'ACCEPTED'))
            OR ("helperId" = $1 AND status = 'ACCEPTED')`,
        [userId],
      );
      if (count > 0) {
        throw new BadRequestException(
          `You have ${count} open gig(s). Complete or cancel them before deleting your account.`,
        );
      }

      const { email, name, password } = user;
      user.email = null;
      user.phone = null;
      user.name = 'Deleted user';
      user.avatar = null;
      user.password = await bcrypt.hash(randomBytes(32).toString('hex'), 10);
      user.lastLatitude = null;
      user.lastLongitude = null;
      user.lastLocationUpdatedAt = null;
      user.expoPushToken = null;
      user.pushNotificationsEnabled = false;
      user.emailVerificationCodeHash = null;
      user.emailVerificationExpiresAt = null;
      user.passwordResetCodeHash = null;
      user.deletedAt = new Date();
      await manager.save(User, user);
      // Whatever they called their agents can name them; the rows stay for the gigs posted with them
      await manager.query(
        `UPDATE agent_keys SET name = 'Deleted agent', "revokedAt" = COALESCE("revokedAt", now()) WHERE "userId" = $1`,
        [userId],
      );
      // One that is being sent this moment is left to the sweep, so nobody waits for the mail server
      await manager.query(
        `DELETE FROM unsent_mails WHERE id IN (SELECT id FROM unsent_mails WHERE "userId" = $1 FOR UPDATE SKIP LOCKED)`,
        [userId],
      );
      // The store's next reviewer logs in with the same address and password
      if (isReviewDemoEmail(email)) {
        await manager.save(User, manager.create(User, { email, name, password, emailVerified: true }));
      }
    });
    this.sessionsEnded.next(userId);
  }
}
