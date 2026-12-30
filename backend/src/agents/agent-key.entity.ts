import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { User } from '../users/user.entity';

/** Lets one AI agent draft gigs for its owner. The key itself is shown once and never stored. */
@Entity('agent_keys')
export class AgentKey {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => User, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @Index('IDX_agent_keys_user')
  @Column()
  userId: string;

  /** What the owner calls this agent. */
  @Column({ length: 50 })
  name: string;

  @Column({ length: 64, unique: true })
  keyHash: string;

  @Column({ length: 4 })
  lastFour: string;

  /** The most this agent may offer for one gig. */
  @Column('decimal', { precision: 10, scale: 2 })
  maxRewardUsd: number;

  // Set by the server, as it is compared with User.sessionsValidFrom
  @Column({ type: 'timestamp' })
  createdAt: Date;

  @Column({ type: 'timestamp', nullable: true })
  revokedAt: Date | null;

  toJSON() {
    const { id, name, lastFour, createdAt } = this;
    return { id, name, lastFour, maxRewardUsd: Number(this.maxRewardUsd), createdAt };
  }
}
