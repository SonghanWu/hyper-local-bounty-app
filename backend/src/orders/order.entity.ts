import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { User } from '../users/user.entity';
import type { DisputeRuling } from './dispute-judge';

export enum OrderPaymentStatus {
  NOT_REQUIRED = 'NOT_REQUIRED', // virtual-credit mode (PAYMENTS_MODE=virtual)
  REQUIRES_PAYMENT = 'REQUIRES_PAYMENT', // posted, waiting for the requester's card payment
  PAID = 'PAID', // reward collected by Stripe, held by the platform
  PAID_OUT = 'PAID_OUT', // transferred to the helper on completion
  REFUNDED = 'REFUNDED', // refunded to the requester
  CANCELLED = 'CANCELLED', // cancelled before payment
}

export enum OrderStatus {
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
}

/** Who dropped out of an older gig may be missing in pastHelperIds: it came with migration 1824. */
const PAST_HELPERS_KNOWN = new Date('2027-01-01T12:00:00Z');

@Entity('orders')
export class Order {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  title: string;

  @Column('text', { nullable: true })
  description: string;

  @Column('decimal', { precision: 10, scale: 2 })
  rewardAmount: number;

  // Amount currently held in escrow for this order. 0 for legacy orders
  // created before escrow existed, and after the order is paid or cancelled.
  @Column('decimal', { precision: 10, scale: 2, default: 0 })
  escrowedAmount: number;

  // Real-money payment state (Stripe). Orders are only listed once they are
  // NOT_REQUIRED (virtual mode) or PAID.
  @Column({ type: 'varchar', length: 20, default: OrderPaymentStatus.NOT_REQUIRED })
  paymentStatus: OrderPaymentStatus;

  @Column({ type: 'varchar', nullable: true })
  paymentIntentId: string | null;

  @Column({ type: 'varchar', nullable: true })
  stripeChargeId: string | null;

  @Column({ type: 'varchar', nullable: true })
  stripeTransferId: string | null;

  // Set while the helper's share is taken back during a chargeback.
  @Column({ type: 'varchar', length: 255, nullable: true })
  stripeTransferReversalId: string | null;

  @Column({ type: 'varchar', nullable: true })
  stripeRefundId: string | null;

  // The refund did not reach the requester's card.
  @Column({ type: 'timestamp', nullable: true })
  refundFailedAt: Date | null;

  // The requester got the money back although the helper had been paid.
  @Column({ type: 'timestamp', nullable: true })
  returnedAt: Date | null;

  @Column({
    type: 'enum',
    enum: OrderStatus,
    default: OrderStatus.PENDING,
  })
  status: OrderStatus;

  // Location of the task/order
  @Column('decimal', { precision: 10, scale: 8 })
  latitude: number;

  @Column('decimal', { precision: 11, scale: 8 })
  longitude: number;

  // Requester (user who created the order)
  @ManyToOne(() => User, { nullable: false })
  @JoinColumn({ name: 'requesterId' })
  requester: User;

  @Column()
  requesterId: string;

  // Helper (user who accepted the order, nullable initially)
  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'helperId' })
  helper: User;

  @Column({ nullable: true })
  helperId: string;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  // Helpers see a gig that has to be paid from here on. Null also for gigs from before this was noted
  @Column({ nullable: true, select: false })
  paidAt?: Date;

  // Since when it is open again after its last helper left
  @Column({ type: 'timestamp', nullable: true, select: false })
  reopenedAt?: Date | null;

  // When the requester had a paid gig cancelled (see fair-use.ts)
  @Column({ type: 'timestamp', nullable: true, select: false })
  paidCancelAt?: Date | null;

  @Column({ nullable: true })
  acceptedAt: Date;

  // The requester asked to cancel after a helper accepted. The helper answers;
  // no answer within CANCEL_RESPONSE_HOURS counts as consent.
  @Column({ type: 'timestamp', nullable: true })
  cancelRequestedAt: Date | null;

  // The helper says the work is done. The requester confirms or disputes; no
  // answer within DONE_RESPONSE_MS pays the helper automatically.
  @Column({ type: 'timestamp', nullable: true })
  doneAt: Date | null;

  // The requester objected, which stops the automatic payment. PinGig settles
  // it by hand (scripts/resolve-dispute).
  @Column({ type: 'timestamp', nullable: true })
  disputedAt: Date | null;

  // The requester's bank opened a card dispute (chargeback). The money can't be
  // refunded or paid out until the bank decides.
  @Column({ type: 'timestamp', nullable: true })
  chargebackAt: Date | null;

  // Chargebacks the bank has decided, so that a repeated or late "opened" event
  // from Stripe doesn't freeze the money again.
  @Column('varchar', { array: true, default: () => "'{}'" })
  closedDisputeIds: string[];

  // Those it hasn't decided. There can be several for one payment.
  @Column('varchar', { array: true, default: () => "'{}'" })
  openDisputeIds: string[];

  // Who took it and dropped out, so the requester can still block them.
  @Column('varchar', { array: true, default: () => "'{}'" })
  pastHelperIds: string[];

  /**
   * From when on the chat is between the requester and who helps now: a new
   * helper must not read what was said to the one before. Null for all of it,
   * as when the same one dropped out and came back.
   */
  get chatSince(): Date | null {
    const isBack =
      !!this.helperId &&
      this.createdAt > PAST_HELPERS_KNOWN &&
      this.pastHelperIds?.length > 0 &&
      this.pastHelperIds.every((id) => id === this.helperId);
    return isBack ? null : this.acceptedAt;
  }

  /** Whether the one who helps now can read what was written then. */
  helperReads(writtenAt: Date): boolean {
    return !!this.helperId && !!this.acceptedAt && (!this.chatSince || writtenAt >= this.chatSince);
  }

  // The bank gave the requester the money back after a chargeback.
  @Column({ type: 'timestamp', nullable: true })
  bankReturnedAt: Date | null;

  // News for the PinGig team about this payment, kept until the email is out
  @Column({ type: 'text', nullable: true })
  unsentTeamMail: string | null;

  // When the automatic dispute review looked at this order (once per order).
  @Column({ type: 'timestamp', nullable: true })
  aiReviewedAt: Date | null;

  // While a server is reviewing it. Runs out, in case that server stops halfway.
  @Column({ type: 'timestamp', nullable: true })
  aiClaimedAt: Date | null;

  // What the dispute judge said, so it is asked (and paid for) only once
  @Column({ type: 'jsonb', nullable: true })
  aiRuling: DisputeRuling | null;

  // The AI agent that wrote it for the requester (see AgentsService)
  @Column({ type: 'uuid', nullable: true })
  agentKeyId: string | null;

  // Posted by an App Review demo account: no money moves, and only other
  // demo accounts can see or accept it (see review-demo.ts).
  @Column({ type: 'boolean', default: false })
  isDemo: boolean;

  // Which demo accounts can see it: 'review' (App Review) or 'tester'.
  // Null for real orders.
  @Column({ type: 'varchar', length: 16, nullable: true })
  demoGroup: string | null;

  // The helper said no. PinGig settles it by hand (scripts/resolve-dispute).
  @Column({ type: 'timestamp', nullable: true })
  cancelDeclinedAt: Date | null;

  // The moments above start again after a bank review, for the full time to answer. These are the true ones
  @Column({ type: 'jsonb', nullable: true })
  happenedAt: Partial<Record<'doneAt' | 'cancelRequestedAt' | 'disputedAt' | 'cancelDeclinedAt', string>> | null;

  @Column({ nullable: true })
  completedAt: Date;

  // Null too for those cancelled before this was noted
  @Column({ type: 'timestamp', nullable: true })
  cancelledAt: Date | null;

  // What the bank returned by chargeback, if only a part of the reward; empty means all of it
  @Column({ type: 'int', nullable: true })
  bankReturnedCents: number | null;

  // What Stripe says was refunded on the payment so far
  @Column({ type: 'int', nullable: true })
  refundedCents: number | null;

  // PinGig took it down because it breaks the rules (scripts/moderate)
  @Column({ type: 'timestamp', nullable: true })
  removedAt: Date | null;

  // Runs whenever an order is sent to the app
  toJSON() {
    const { closedDisputeIds, pastHelperIds, openDisputeIds, unsentTeamMail, aiClaimedAt, aiRuling, agentKeyId, ...rest } = this;
    return { ...rest, postedByAgent: !!agentKeyId };
  }
}
