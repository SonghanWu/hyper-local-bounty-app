import { MigrationInterface, QueryRunner } from 'typeorm';

/** Mails that wait for a retry, so that a restart doesn't lose them. */
export class AddUnsentMails1821000000000 implements MigrationInterface {
  name = 'AddUnsentMails1821000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // A new table only, so the server before this one carries on as it did
    await queryRunner.query(
      `CREATE TABLE "unsent_mails" ("id" SERIAL NOT NULL, "userId" uuid NOT NULL, "orderId" uuid, "state" text, "message" text NOT NULL, "since" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_unsent_mails" PRIMARY KEY ("id"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "unsent_mails"`);
  }
}
