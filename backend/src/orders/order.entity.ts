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

  @Column({ type: 'varchar', nullable: true })
  stripeRefundId: string | null;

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

  @Column({ nullable: true })
  acceptedAt: Date;

  @Column({ nullable: true })
  completedAt: Date;
}
