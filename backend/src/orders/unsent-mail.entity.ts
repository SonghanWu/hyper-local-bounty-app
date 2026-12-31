import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

/** A mail that an outage kept back. The address is looked up when it is sent. */
@Entity('unsent_mails')
export class UnsentMail {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'uuid' })
  userId: string;

  /** The gig the news is about; none for "payout sent". */
  @Column({ type: 'uuid', nullable: true })
  orderId: string | null;

  /** The gig as it was then: news about one that has changed since is dropped. */
  @Column({ type: 'text', nullable: true })
  state: string | null;

  @Column({ type: 'text' })
  message: string;

  @Column({ type: 'timestamptz' })
  since: Date;
}
