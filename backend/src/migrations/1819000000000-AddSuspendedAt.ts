import { MigrationInterface, QueryRunner } from 'typeorm';

/** When the team suspended an account (scripts/moderate). */
export class AddSuspendedAt1819000000000 implements MigrationInterface {
  name = 'AddSuspendedAt1819000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN "suspendedAt" TIMESTAMP`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "suspendedAt"`);
  }
}
