import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Escrow for order rewards:
 * - orders.escrowedAmount tracks how much of the reward is currently held.
 *   Existing orders get 0 and keep using the old pay-on-completion path.
 * - New transaction types ESCROW_HOLD / ESCROW_RELEASE. The original wallet
 *   migration created transactions.type as varchar, but databases created by
 *   TypeORM synchronize have a Postgres enum, so extend it when it exists.
 */
export class AddOrderEscrow1790000000000 implements MigrationInterface {
  name = 'AddOrderEscrow1790000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "orders"
      ADD COLUMN IF NOT EXISTS "escrowedAmount" NUMERIC(10,2) NOT NULL DEFAULT 0
    `);

    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'transactions_type_enum') THEN
          ALTER TYPE "transactions_type_enum" ADD VALUE IF NOT EXISTS 'ESCROW_HOLD';
          ALTER TYPE "transactions_type_enum" ADD VALUE IF NOT EXISTS 'ESCROW_RELEASE';
        END IF;
      END
      $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Postgres cannot drop enum values; only the column is removed.
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "escrowedAmount"`);
  }
}
