import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOpenDisputes1811000000000 implements MigrationInterface {
  name = 'AddOpenDisputes1811000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "openDisputeIds" character varying array NOT NULL DEFAULT '{}', ADD COLUMN IF NOT EXISTS "bankReturnedAt" TIMESTAMP`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "bankReturnedAt", DROP COLUMN IF EXISTS "openDisputeIds"`);
  }
}
