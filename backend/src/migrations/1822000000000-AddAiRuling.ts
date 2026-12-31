import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAiRuling1822000000000 implements MigrationInterface {
  name = 'AddAiRuling1822000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Nullable, so the server before this one carries on as it did
    await queryRunner.query(`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "aiRuling" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "aiRuling"`);
  }
}
