import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { User } from '../users/user.entity';

export enum ReportReason {
  SPAM = 'SPAM',
  INAPPROPRIATE = 'INAPPROPRIATE',
  HARASSMENT = 'HARASSMENT',
  SCAM = 'SCAM',
  SAFETY = 'SAFETY',
  OTHER = 'OTHER',
}

export enum ReportStatus {
  OPEN = 'OPEN',
  RESOLVED = 'RESOLVED',
}

@Entity('reports')
export class Report {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => User, { nullable: false })
  @JoinColumn({ name: 'reporterId' })
  reporter: User;

  @Column()
  reporterId: string;

  @Column({ nullable: true })
  reportedUserId: string;

  @Column({ nullable: true })
  orderId: string;

  @Column({ nullable: true })
  messageId: string;

  @Column({ type: 'varchar', length: 32 })
  reason: ReportReason;

  @Column({ type: 'text', nullable: true })
  details: string;

  /** The gig's or the message's words at that moment: a gig can be edited afterwards. */
  @Column({ type: 'text', nullable: true })
  content: string | null;

  @Column({ type: 'varchar', length: 16, default: ReportStatus.OPEN })
  status: ReportStatus;

  @CreateDateColumn()
  createdAt: Date;

  /** When the team was told. */
  @Column({ type: 'timestamp', nullable: true })
  mailedAt: Date | null;
}
