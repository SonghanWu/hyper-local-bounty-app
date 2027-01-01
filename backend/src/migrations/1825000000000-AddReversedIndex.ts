import { MigrationInterface, QueryRunner } from 'typeorm';

/** For the sweep that pays helpers back after a chargeback was won: few gigs ever have one. */
export class AddReversedIndex1825000000000 implements MigrationInterface {
  name = 'AddReversedIndex1825000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_orders_reversed" ON "orders" ("id") WHERE "stripeTransferReversalId" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_orders_reversed"`);
  }
}
