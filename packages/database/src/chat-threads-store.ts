/**
 * Device-local storage for chat conversations.
 *
 * `chat_threads` is not a migration table: bundles and device sync neither export nor replace
 * it, and it does not enter the sync content hash. SQLite backups copy it with the rest of the
 * file. The table is created on open without a schema version change, so an earlier build that
 * opens the same profile ignores it.
 */
import type { DatabaseSync } from 'node:sqlite';
import { CHAT_THREADS_MAX_STORED, type StoredChatThread } from '../../contracts/src/chat-threads.ts';

/** Create the conversation table when it is missing. Safe to call on every open. */
export function ensureChatThreadsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_threads (
      key TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      used_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_threads_used ON chat_threads(used_at);
  `);
}

/** Stored conversations, most recently used first. A row that is not valid JSON is skipped. */
export function readChatThreads(db: DatabaseSync): StoredChatThread[] {
  const rows = db.prepare('SELECT payload_json FROM chat_threads ORDER BY used_at DESC, key').all() as Array<{ payload_json: string }>;
  const threads: StoredChatThread[] = [];
  for (const row of rows) {
    try { threads.push(JSON.parse(row.payload_json) as StoredChatThread); } catch { /* Skipped; the next write of this conversation replaces it. */ }
  }
  return threads;
}

/**
 * Store and delete conversations, then drop the least recently used ones beyond
 * {@link CHAT_THREADS_MAX_STORED}. The caller owns the transaction.
 *
 * @param upsert Validated conversations; each replaces the stored one with the same key.
 * @param remove Keys to delete; unknown keys are ignored.
 */
export function writeChatThreads(db: DatabaseSync, upsert: StoredChatThread[], remove: string[]): void {
  const del = db.prepare('DELETE FROM chat_threads WHERE key = ?');
  for (const key of remove) del.run(key);
  const put = db.prepare('INSERT OR REPLACE INTO chat_threads (key, payload_json, used_at) VALUES (?, ?, ?)');
  for (const thread of upsert) put.run(thread.key, JSON.stringify(thread), thread.usedAt);
  db.prepare(`DELETE FROM chat_threads WHERE key IN (
    SELECT key FROM chat_threads ORDER BY used_at DESC, key LIMIT -1 OFFSET ?)`).run(CHAT_THREADS_MAX_STORED);
}
