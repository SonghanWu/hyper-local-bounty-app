import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** What the team was told of something that keeps failing, so no other server or restart tells it again. */
@Entity('team_notices')
export class TeamNotice {
  @PrimaryColumn({ type: 'text' })
  key: string;

  @CreateDateColumn()
  createdAt: Date;
}
