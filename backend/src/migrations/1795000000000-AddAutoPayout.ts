import { MigrationInterface, QueryRunner } from 'typeorm';

/** Helpers mark an order done; it is paid automatically unless disputed. */
export class AddAutoPayout1795000000000 implements MigrationInterface {
  name = 'AddAutoPayout1795000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "orders"
        ADD COLUMN IF NOT EXISTS "doneAt" TIMESTAMP NULL,
        ADD COLUMN IF NOT EXISTS "disputedAt" TIMESTAMP NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "orders"
        DROP COLUMN IF EXISTS "disputedAt",
        DROP COLUMN IF EXISTS "doneAt"
    `);
  }
}
