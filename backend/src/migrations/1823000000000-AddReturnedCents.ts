import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddReturnedCents1823000000000 implements MigrationInterface {
  name = 'AddReturnedCents1823000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Nullable: empty means the whole reward, as before, also for the server before this one
    await queryRunner.query(
      `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "bankReturnedCents" integer, ADD COLUMN IF NOT EXISTS "refundedCents" integer`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "refundedCents", DROP COLUMN IF EXISTS "bankReturnedCents"`);
  }
}
