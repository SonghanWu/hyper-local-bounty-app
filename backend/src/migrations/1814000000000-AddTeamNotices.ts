import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddTeamNotices1814000000000 implements MigrationInterface {
  name = 'AddTeamNotices1814000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "team_notices" ("key" text PRIMARY KEY, "createdAt" TIMESTAMP NOT NULL DEFAULT now())`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "team_notices"`);
  }
}
