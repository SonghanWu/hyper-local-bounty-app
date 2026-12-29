import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAiClaimedAt1806000000000 implements MigrationInterface {
  name = 'AddAiClaimedAt1806000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "aiClaimedAt" TIMESTAMP`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "aiClaimedAt"`);
  }
}
