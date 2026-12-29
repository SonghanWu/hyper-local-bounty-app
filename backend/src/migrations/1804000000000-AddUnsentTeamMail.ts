import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddUnsentTeamMail1804000000000 implements MigrationInterface {
  name = 'AddUnsentTeamMail1804000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "unsentTeamMail" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "unsentTeamMail"`);
  }
}
