import { chatThreadsSaveSchema, type ChatThreadsResponse } from '../../../contracts/src/chat-threads.ts';
import { readChatThreads, writeChatThreads } from '../../../database/src/chat-threads-store.ts';
import type { ApplicationContext } from '../context.ts';
import { fail } from '../errors.ts';

/** Stored chat conversations of this device; see `chat-threads-store.ts` for what they are kept out of. */
export function createChatThreadOperations({ store, writeLock }: ApplicationContext) {
  return {
    list: async (): Promise<ChatThreadsResponse> => ({ threads: readChatThreads(store.db) }),
    /**
     * Store and delete conversations in one transaction.
     *
     * @throws ApplicationError 400 `INVALID_INPUT` when a conversation is malformed or too large; nothing is written.
     */
    save(input: unknown) {
      const parsed = chatThreadsSaveSchema.safeParse(input);
      if (!parsed.success) fail(400, { error: 'INVALID_INPUT', issues: parsed.error.issues });
      const { upsert, remove } = parsed.data;
      return writeLock.run(() => store.protectedTransaction(() => {
        writeChatThreads(store.db, upsert, remove);
        return { ok: true as const };
      }));
    },
  };
}
