import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

@Entity('user_blocks')
export class UserBlock {
  @PrimaryColumn('uuid')
  blockerId: string;

  @PrimaryColumn('uuid')
  blockedId: string;

  @CreateDateColumn()
  createdAt: Date;
}
