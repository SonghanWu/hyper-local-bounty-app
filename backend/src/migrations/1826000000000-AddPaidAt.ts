import { MigrationInterface, QueryRunner } from 'typeorm';

/** When helpers could first see a gig that had to be paid. Unknown for earlier ones. */
export class AddPaidAt1826000000000 implements MigrationInterface {
  name = 'AddPaidAt1826000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD "paidAt" TIMESTAMP`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN "paidAt"`);
  }
}
