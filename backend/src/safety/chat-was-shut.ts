import { EntityManager } from 'typeorm';

/** For a dispute going on right now: part of what there is to say about it may not be in the chat. */
export const CHAT_WAS_SHUT = 'chat was shut ';
export async function noteChatWasShut(manager: EntityManager, whose: string, ids: string[]): Promise<void> {
  await manager.query(
    `INSERT INTO team_notices (key)
     SELECT '${CHAT_WAS_SHUT}' || o.id FROM orders o
     WHERE o.status = 'ACCEPTED' AND (o."disputedAt" IS NOT NULL OR o."cancelDeclinedAt" IS NOT NULL) AND ${whose}
     ON CONFLICT DO NOTHING`,
    ids,
  );
}
