import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Exclude } from 'class-transformer';
import { demoGroupOf } from '../orders/review-demo';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ unique: true, nullable: true })
  email: string;

  @Column({ unique: true, nullable: true })
  phone: string;

  @Column()
  @Exclude()
  password: string;

  @Column()
  name: string;

  @Column({ nullable: true })
  avatar: string;

  @Column({ type: 'decimal', precision: 3, scale: 2, default: 0 })
  rating: number;

  // Wallet balance (virtual currency)
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 100 })
  balance: number;

  // Location fields
  @Column({ type: 'decimal', precision: 10, scale: 8, nullable: true })
  lastLatitude: number;

  @Column({ type: 'decimal', precision: 11, scale: 8, nullable: true })
  lastLongitude: number;

  @Column({ type: 'timestamp', nullable: true })
  lastLocationUpdatedAt: Date;

  // Future extension: Background location updates (Phase 4+)
  @Column({ default: false })
  backgroundLocationEnabled: boolean;

  // Push notification control
  @Column({ default: true })
  pushNotificationsEnabled: boolean;

  // Expo push token for mobile notifications
  @Column({ nullable: true })
  expoPushToken: string;

  // Push notification radius in meters (500m, 1km, 2km, 5km)
  @Column({ type: 'int', default: 2000 })
  notificationRadius: number;

  @Column({ default: false })
  emailVerified: boolean;

  // Stripe: customer (pays for tasks) and Express account (receives payouts)
  @Column({ type: 'varchar', nullable: true })
  stripeCustomerId: string | null;

  @Column({ type: 'varchar', nullable: true })
  stripeAccountId: string | null;

  @Column({ default: false })
  stripePayoutsEnabled: boolean;

  // The last payout their bank sent back that we told them about
  @Column({ type: 'varchar', nullable: true, select: false })
  @Exclude()
  returnedPayoutId?: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  @Exclude()
  emailVerificationCodeHash: string | null;

  @Column({ type: 'timestamp', nullable: true })
  @Exclude()
  emailVerificationExpiresAt: Date | null;

  @Column({ type: 'int', default: 0 })
  @Exclude()
  emailVerificationAttempts: number;

  @Column({ type: 'timestamp', nullable: true })
  @Exclude()
  emailVerificationSentAt: Date | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  @Exclude()
  passwordResetCodeHash: string | null;

  @Column({ type: 'timestamp', nullable: true })
  @Exclude()
  passwordResetSentAt: Date | null;

  @Column({ type: 'int', default: 0 })
  @Exclude()
  passwordResetAttempts: number;

  // Logins from before this moment are refused (set by a password reset)
  @Column({ type: 'timestamp', nullable: true })
  @Exclude()
  sessionsValidFrom: Date | null;

  // Set when the user deletes their account. Personal data is wiped at the
  // same time; the row is kept so past orders and transactions still add up.
  @Column({ type: 'timestamp', nullable: true })
  deletedAt: Date | null;

  // Set by the team (scripts/moderate): no login works until it is lifted
  @Column({ type: 'timestamp', nullable: true })
  @Exclude()
  suspendedAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  /**
   * What a User looks like whenever an entity ends up in a response, e.g. as
   * order.requester. Only public fields, so loading a relation can never leak
   * the password hash, contact details or location. Endpoints that return the
   * caller's own profile use toOwnProfile() instead.
   */
  toJSON() {
    return { id: this.id, name: this.name, avatar: this.avatar, rating: this.rating };
  }

  /**
   * A `sessionsValidFrom` that ends every login so far. Tokens only know the
   * second they were issued in, so it takes effect from the next one, or from
   * the one after the last time if that was just now.
   */
  static nextSession(last: Date | null): Date {
    const next = (Math.floor(Date.now() / 1000) + 1) * 1000;
    return new Date(Math.max(next, last ? new Date(last).getTime() + 1000 : 0));
  }

  /** What a new token says. Right after nextSession() it is dated a moment ahead, so it counts. */
  tokenPayload(at = Date.now()) {
    const from = this.sessionsValidFrom ? new Date(this.sessionsValidFrom).getTime() : 0;
    return { sub: this.id, iat: Math.floor(Math.max(at, from) / 1000) };
  }

  /** Whether a token issued at `iat` (seconds, from the JWT) may still be used. */
  acceptsTokenFrom(iat: number): boolean {
    if (this.deletedAt || this.suspendedAt) return false;
    // iat has no milliseconds, so compare whole seconds
    return !this.sessionsValidFrom || iat >= Math.floor(new Date(this.sessionsValidFrom).getTime() / 1000);
  }

  /** The caller's own profile, without login and verification secrets. */
  toOwnProfile() {
    const {
      password,
      emailVerificationCodeHash,
      emailVerificationExpiresAt,
      emailVerificationAttempts,
      emailVerificationSentAt,
      passwordResetCodeHash,
      passwordResetSentAt,
      passwordResetAttempts,
      sessionsValidFrom,
      suspendedAt,
      ...profile
    } = this;
    return {
      ...profile,
      demo: demoGroupOf(this.email) !== null,
      // Cleared when a mail fails, which can be after sign-up has answered
      ...(!this.emailVerified && !emailVerificationSentAt ? { codeSent: false } : {}),
    };
  }
}
