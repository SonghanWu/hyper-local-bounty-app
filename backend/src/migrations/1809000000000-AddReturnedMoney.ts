import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddReturnedMoney1809000000000 implements MigrationInterface {
  name = 'AddReturnedMoney1809000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "refundFailedAt" TIMESTAMP, ADD COLUMN IF NOT EXISTS "returnedAt" TIMESTAMP`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "returnedAt", DROP COLUMN IF EXISTS "refundFailedAt"`);
  }
}
