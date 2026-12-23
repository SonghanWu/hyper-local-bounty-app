import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOrderIsDemo1800000000000 implements MigrationInterface {
  name = 'AddOrderIsDemo1800000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "isDemo" BOOLEAN NOT NULL DEFAULT false`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "isDemo"`);
  }
}
