import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPasswordResetAndChargebacks1796000000000 implements MigrationInterface {
  name = 'AddPasswordResetAndChargebacks1796000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        ADD COLUMN IF NOT EXISTS "passwordResetCodeHash" VARCHAR(64) NULL,
        ADD COLUMN IF NOT EXISTS "passwordResetSentAt" TIMESTAMP NULL,
        ADD COLUMN IF NOT EXISTS "passwordResetAttempts" INT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "sessionsValidFrom" TIMESTAMP NULL
    `);
    await queryRunner.query(
      `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "chargebackAt" TIMESTAMP NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "chargebackAt"`);
    await queryRunner.query(`
      ALTER TABLE "users"
        DROP COLUMN IF EXISTS "sessionsValidFrom",
        DROP COLUMN IF EXISTS "passwordResetAttempts",
        DROP COLUMN IF EXISTS "passwordResetSentAt",
        DROP COLUMN IF EXISTS "passwordResetCodeHash"
    `);
  }
}
