import { MigrationInterface, QueryRunner } from 'typeorm';

/** When things happened at first, where the time to answer has started again since. */
export class AddHappenedAt1827000000000 implements MigrationInterface {
  name = 'AddHappenedAt1827000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD "happenedAt" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN "happenedAt"`);
  }
}
