import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Stripe Connect payments. Existing orders get NOT_REQUIRED (virtual credits),
 * so they keep working and stay listed.
 */
export class AddStripePayments1793000000000 implements MigrationInterface {
  name = 'AddStripePayments1793000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "orders"
        ADD COLUMN IF NOT EXISTS "paymentStatus" VARCHAR(20) NOT NULL DEFAULT 'NOT_REQUIRED',
        ADD COLUMN IF NOT EXISTS "paymentIntentId" VARCHAR NULL,
        ADD COLUMN IF NOT EXISTS "stripeChargeId" VARCHAR NULL,
        ADD COLUMN IF NOT EXISTS "stripeTransferId" VARCHAR NULL,
        ADD COLUMN IF NOT EXISTS "stripeRefundId" VARCHAR NULL
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_orders_payment_intent" ON "orders" ("paymentIntentId") WHERE "paymentIntentId" IS NOT NULL`,
    );
    await queryRunner.query(`
      ALTER TABLE "users"
        ADD COLUMN IF NOT EXISTS "stripeCustomerId" VARCHAR NULL,
        ADD COLUMN IF NOT EXISTS "stripeAccountId" VARCHAR NULL,
        ADD COLUMN IF NOT EXISTS "stripePayoutsEnabled" BOOLEAN NOT NULL DEFAULT false
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_users_stripe_account" ON "users" ("stripeAccountId") WHERE "stripeAccountId" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_users_stripe_account"`);
    await queryRunner.query(`
      ALTER TABLE "users"
        DROP COLUMN IF EXISTS "stripePayoutsEnabled",
        DROP COLUMN IF EXISTS "stripeAccountId",
        DROP COLUMN IF EXISTS "stripeCustomerId"
    `);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_orders_payment_intent"`);
    await queryRunner.query(`
      ALTER TABLE "orders"
        DROP COLUMN IF EXISTS "stripeRefundId",
        DROP COLUMN IF EXISTS "stripeTransferId",
        DROP COLUMN IF EXISTS "stripeChargeId",
        DROP COLUMN IF EXISTS "paymentIntentId",
        DROP COLUMN IF EXISTS "paymentStatus"
    `);
  }
}
