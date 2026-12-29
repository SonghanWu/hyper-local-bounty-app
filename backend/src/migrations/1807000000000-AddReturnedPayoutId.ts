import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddReturnedPayoutId1807000000000 implements MigrationInterface {
  name = 'AddReturnedPayoutId1807000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "returnedPayoutId" character varying`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "returnedPayoutId"`);
  }
}
