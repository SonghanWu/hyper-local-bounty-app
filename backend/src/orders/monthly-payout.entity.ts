import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** A month whose helper payouts were made, so a server that was down on the 1st knows what it missed. */
@Entity('monthly_payouts')
export class MonthlyPayout {
  /** YYYY-MM, in UTC */
  @PrimaryColumn({ type: 'varchar', length: 7 })
  month: string;

  @CreateDateColumn()
  createdAt: Date;
}
