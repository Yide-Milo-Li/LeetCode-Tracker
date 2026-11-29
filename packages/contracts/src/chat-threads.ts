/**
 * Contract for stored chat conversations (`GET` and `PUT /api/v1/chat/threads`).
 *
 * The server stores each conversation as the client wrote it and checks only its identity and
 * size. The client owns the shape of a turn and reads stored turns defensively, so a build can
 * add fields to a turn without a storage change.
 *
 * Conversations belong to the device: migration files and device sync leave them out.
 */
import { z } from 'zod';

/** Turns the server accepts in one conversation; the client keeps fewer. */
export const CHAT_THREAD_MAX_ENTRIES = 200;
/** Largest stored conversation, as JSON characters. */
export const CHAT_THREAD_MAX_CHARS = 2_000_000;
/** Conversations the server keeps; the least recently used ones beyond this are dropped on a write. */
export const CHAT_THREADS_MAX_STORED = 200;

/** `general`, or `problem:` followed by the problem's frontend ID. */
const chatThreadKeySchema = z.string().max(110).regex(/^(?:general|problem:.{1,100})$/s);

export const chatThreadSchema = z.object({
  key: chatThreadKeySchema,
  problem: z.object({
    frontendId: z.string().min(1).max(100),
    title: z.string().max(500).optional(),
  }).strict().optional(),
  /** The model chosen for this conversation; validated by the client when read. */
  selection: z.record(z.string(), z.unknown()).optional(),
  entries: z.array(z.record(z.string(), z.unknown())).max(CHAT_THREAD_MAX_ENTRIES),
  /** Epoch milliseconds of the last question asked. */
  usedAt: z.number().int().nonnegative().safe(),
}).strict().superRefine((thread, ctx) => {
  const expected = thread.problem ? `problem:${thread.problem.frontendId}` : 'general';
  if (thread.key !== expected) ctx.addIssue({ code: 'custom', path: ['key'], message: 'The key must name the conversation\'s problem.' });
  if (JSON.stringify(thread).length > CHAT_THREAD_MAX_CHARS) ctx.addIssue({ code: 'custom', path: ['entries'], message: 'The conversation is too large.' });
});
export type StoredChatThread = z.infer<typeof chatThreadSchema>;

/** Body of `PUT /api/v1/chat/threads`: conversations to store and to delete, applied together. */
export const chatThreadsSaveSchema = z.object({
  upsert: z.array(chatThreadSchema).max(CHAT_THREADS_MAX_STORED).default([]),
  remove: z.array(chatThreadKeySchema).max(1000).default([]),
}).strict();
export type ChatThreadsSaveInput = z.input<typeof chatThreadsSaveSchema>;

/** Response of `GET /api/v1/chat/threads`, most recently used first. */
export interface ChatThreadsResponse {
  threads: StoredChatThread[];
}
