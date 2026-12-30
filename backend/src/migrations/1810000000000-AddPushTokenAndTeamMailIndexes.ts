import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPushTokenAndTeamMailIndexes1810000000000 implements MigrationInterface {
  name = 'AddPushTokenAndTeamMailIndexes1810000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_users_expo_push_token" ON "users" ("expoPushToken") WHERE "expoPushToken" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_orders_unsent_team_mail" ON "orders" ("id") WHERE "unsentTeamMail" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_orders_unsent_team_mail"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_users_expo_push_token"`);
  }
}
