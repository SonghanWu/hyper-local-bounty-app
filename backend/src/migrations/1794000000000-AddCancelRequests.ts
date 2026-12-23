import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cancelling an accepted order needs the helper's consent.
 * No down-time concern: both columns are nullable and unused by older code.
 */
export class AddCancelRequests1794000000000 implements MigrationInterface {
  name = 'AddCancelRequests1794000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "orders"
        ADD COLUMN IF NOT EXISTS "cancelRequestedAt" TIMESTAMP NULL,
        ADD COLUMN IF NOT EXISTS "cancelDeclinedAt" TIMESTAMP NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "orders"
        DROP COLUMN IF EXISTS "cancelDeclinedAt",
        DROP COLUMN IF EXISTS "cancelRequestedAt"
    `);
  }
}
