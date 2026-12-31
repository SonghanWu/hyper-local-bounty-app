import { MigrationInterface, QueryRunner } from 'typeorm';

/** When the team took a gig down (scripts/moderate). */
export class AddRemovedAt1820000000000 implements MigrationInterface {
  name = 'AddRemovedAt1820000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD COLUMN "removedAt" TIMESTAMP`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN "removedAt"`);
  }
}
