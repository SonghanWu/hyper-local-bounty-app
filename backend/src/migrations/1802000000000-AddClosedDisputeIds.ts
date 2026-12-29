import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddClosedDisputeIds1802000000000 implements MigrationInterface {
  name = 'AddClosedDisputeIds1802000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "closedDisputeIds" VARCHAR[] NOT NULL DEFAULT '{}'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "closedDisputeIds"`);
  }
}
