import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOrderDemoGroup1801000000000 implements MigrationInterface {
  name = 'AddOrderDemoGroup1801000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "demoGroup" VARCHAR(16)`);
    // Every demo order so far came from the App Review accounts.
    await queryRunner.query(`UPDATE "orders" SET "demoGroup" = 'review' WHERE "isDemo" AND "demoGroup" IS NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "demoGroup"`);
  }
}
