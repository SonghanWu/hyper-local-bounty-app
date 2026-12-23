import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMonthlyPayouts1797000000000 implements MigrationInterface {
  name = 'AddMonthlyPayouts1797000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "stripeTransferReversalId" VARCHAR(255) NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "stripeTransferReversalId"`);
  }
}
