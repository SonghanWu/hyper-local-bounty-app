import { MigrationInterface, QueryRunner } from 'typeorm';

/** The reported words, as they were when somebody reported them. */
export class AddReportContent1817000000000 implements MigrationInterface {
  name = 'AddReportContent1817000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reports" ADD COLUMN "content" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reports" DROP COLUMN "content"`);
  }
}
