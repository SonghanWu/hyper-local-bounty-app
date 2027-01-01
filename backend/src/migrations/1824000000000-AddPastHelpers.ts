import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPastHelpers1824000000000 implements MigrationInterface {
  name = 'AddPastHelpers1824000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "pastHelperIds" varchar array NOT NULL DEFAULT '{}'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "pastHelperIds"`);
  }
}
