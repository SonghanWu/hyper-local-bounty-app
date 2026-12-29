import { MigrationInterface, QueryRunner } from 'typeorm';

/** Login, sign-up and password reset look addresses up in any letter case. */
export class AddUsersLowerEmailIndex1805000000000 implements MigrationInterface {
  name = 'AddUsersLowerEmailIndex1805000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_users_lower_email" ON "users" (LOWER("email"))`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_users_lower_email"`);
  }
}
