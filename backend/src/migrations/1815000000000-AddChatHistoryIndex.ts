import { MigrationInterface, QueryRunner } from 'typeorm';

/** Opening a chat reads its newest messages, however many others there are. */
export class AddChatHistoryIndex1815000000000 implements MigrationInterface {
  name = 'AddChatHistoryIndex1815000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_chat_messages_order_created" ON "chat_messages" ("orderId", "createdAt")`,
    );
    // The new one also finds a gig's messages
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_chat_messages_orderId"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_chat_messages_orderId" ON "chat_messages" ("orderId")`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_chat_messages_order_created"`);
  }
}
