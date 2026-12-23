import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Email verification with 6-digit codes.
 * Users who signed up before this existed are marked verified so the change
 * doesn't lock them out of posting / accepting orders.
 */
export class AddEmailVerification1792000000000 implements MigrationInterface {
  name = 'AddEmailVerification1792000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        ADD COLUMN IF NOT EXISTS "emailVerified" BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "emailVerificationCodeHash" VARCHAR(64) NULL,
        ADD COLUMN IF NOT EXISTS "emailVerificationExpiresAt" TIMESTAMP NULL,
        ADD COLUMN IF NOT EXISTS "emailVerificationAttempts" INT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "emailVerificationSentAt" TIMESTAMP NULL
    `);
    await queryRunner.query(`UPDATE "users" SET "emailVerified" = true`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        DROP COLUMN IF EXISTS "emailVerificationSentAt",
        DROP COLUMN IF EXISTS "emailVerificationAttempts",
        DROP COLUMN IF EXISTS "emailVerificationExpiresAt",
        DROP COLUMN IF EXISTS "emailVerificationCodeHash",
        DROP COLUMN IF EXISTS "emailVerified"
    `);
  }
}
