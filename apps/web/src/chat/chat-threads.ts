/**
 * Conversations of the AI chat, one per problem plus a general one.
 *
 * The problem is the index: there is nothing to name, file or search. Conversations are stored in
 * the profile database through the local service, one row each, so SQLite backups include them.
 * They belong to the device: migration files and device sync leave them out. Old and surplus
 * conversations are dropped automatically.
 *
 * Earlier builds kept them in this browser's `localStorage`; {@link loadChatThreads} moves those over.
 */
import { api } from '../api.ts';
import { ApiError } from '../platform/index.ts';
import { isChatActionRefusal, isDecided, needsReceipt, type ChatChange } from './chat-changes.ts';
import type { ChatModelSelection } from '../../../../packages/contracts/src/chat.ts';
import { getSupportedReasoningEfforts } from '../../../../packages/contracts/src/llm-models.ts';
import type { ChatProblemRef } from './chat-context.ts';
import type { ChatEntry } from './useChat.ts';

/** Which conversation: the general one, or the one that belongs to `problem`. */
export interface ChatThreadRef {
  key: string;
  problem?: ChatProblemRef;
}

export interface ChatThread extends ChatThreadRef {
  selection?: ChatModelSelection;
  entries: ChatEntry[];
  /** Epoch milliseconds of the last question asked here. */
  usedAt: number;
}

export interface ChatState {
  /** Conversations that have at least one entry, by key. */
  threads: Record<string, ChatThread>;
  /** The conversation the panel shows; it may have no entries yet. */
  current: ChatThreadRef;
}

export const GENERAL_THREAD: ChatThreadRef = { key: 'general' };

/** The conversation that belongs to a problem. */
export const problemThread = (problem: ChatProblemRef): ChatThreadRef => ({ key: `problem:${problem.frontendId}`, problem });

/** Conversations as `localStorage` held them before they moved to the database. */
const LEGACY_THREADS_KEY = 'leetcode_tracker_chat_threads_v1';
/** The single conversation kept before conversations were split by problem. */
const LEGACY_STORAGE_KEY = 'leetcode_tracker_chat_v1';
/** The conversation this browser showed last. */
const CURRENT_KEY = 'leetcode_tracker_chat_current_v1';
/**
 * Written after this tab stored conversations. It holds no conversation data; its `storage`
 * event tells other tabs to read the database again.
 */
export const CHAT_SAVED_KEY = 'leetcode_tracker_chat_saved_v1';
/** Entries kept per conversation; older turns scroll out of a long one. */
export const CHAT_STORED_ENTRIES = 80;
export const MAX_THREADS = 50;
/** A conversation not used for this long is dropped. */
export const THREAD_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
/** Largest stored conversation, as JSON characters of its turns; below the service's own limit. */
export const THREAD_STORED_CHARS = 1_800_000;
/** Conversations sent in one request, as JSON characters; a larger conversation goes alone. */
const SAVE_BATCH_CHARS = 1_500_000;
/**
 * Largest undo stored with a conversation, as JSON characters. An undo of a note change holds
 * the whole earlier note; a longer one stays in memory and ends with the session.
 */
export const UNDO_STORED_CHARS = 20_000;
const UNDO_KINDS = ['practices', 'note', 'favorites', 'goal-lists'];

/** A stored undo that still looks like one. The server validates it in full and refuses it when the data moved on. */
function readUndo(value: unknown): ChatChange['undo'] | undefined {
  const kind = (value as { kind?: unknown } | null)?.kind;
  return value && typeof value === 'object' && typeof kind === 'string' && UNDO_KINDS.includes(kind) ? value as ChatChange['undo'] : undefined;
}

function readEntries(value: unknown): ChatEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is ChatEntry =>
    !!entry && typeof entry === 'object' && typeof entry.id === 'string' && typeof entry.content === 'string'
    && (entry.role === 'user' || entry.role === 'assistant'))
    // An answer that was streaming when the app closed can only be a partial one.
    .map(entry => ({
      ...entry,
      state: entry.state === 'streaming' ? 'stopped' as const : entry.state ?? 'done',
      ...(Array.isArray(entry.changes) ? { changes: readChanges(entry.changes) } : {}),
    }));
}

/**
 * Proposals as stored. A confirmation that was in flight when the app closed has an unknown
 * outcome. Keep its proposal and frozen arguments for explicit reconciliation.
 */
function readChanges(value: unknown[]): ChatChange[] {
  return value.filter((change): change is ChatChange => {
    const raw = change as Partial<ChatChange> | null;
    const labels = raw?.labels as Record<string, unknown> | undefined;
    return !!raw && typeof raw.id === 'string' && typeof raw.name === 'string' && typeof raw.state === 'string'
      && !!raw.args && typeof raw.args === 'object' && !!labels
      && ['problems', 'folders', 'lists'].every(kind => !!labels[kind] && typeof labels[kind] === 'object');
  }).map(({ undo: stored, ...change }) => {
    // Only an applied change can be taken back, including one whose undo was in flight: the
    // change itself was applied, and only whether its undo went through is unknown.
    const undo = change.state === 'applied' || change.state === 'undoing' ? readUndo(stored) : undefined;
    if (change.state === 'applying' || (change.state === 'failed' && !isChatActionRefusal(change.error?.code))) {
      return { ...change, state: 'unconfirmed' as const };
    }
    const lostUndo = change.state === 'undoing' || (change.state === 'applied' && change.error &&
      change.error.code !== 'CHAT_UNDO_STALE' && !isChatActionRefusal(change.error.code));
    return { ...change, ...(lostUndo ? { state: 'applied' as const, undoOutcomeUnknown: true } : {}), ...(undo ? { undo } : {}) };
  });
}

function readRef(value: unknown): ChatThreadRef | null {
  const raw = value as { key?: unknown; problem?: { frontendId?: unknown; title?: unknown } } | null;
  if (!raw || typeof raw.key !== 'string') return null;
  if (raw.key === GENERAL_THREAD.key) return GENERAL_THREAD;
  if (typeof raw.problem?.frontendId !== 'string' || raw.key !== problemThread({ frontendId: raw.problem.frontendId }).key) return null;
  return problemThread({ frontendId: raw.problem.frontendId, ...(typeof raw.problem.title === 'string' ? { title: raw.problem.title } : {}) });
}

/**
 * Drop conversations idle for {@link THREAD_IDLE_MS}, then the least recently used ones beyond
 * {@link MAX_THREADS}. `keep` names conversations that must stay, such as one still streaming.
 */
export function pruneThreads(threads: Record<string, ChatThread>, now: number, keep: ReadonlySet<string> = new Set()): Record<string, ChatThread> {
  const kept = Object.values(threads)
    .filter(thread => (thread.entries.length > 0 || thread.selection) && (keep.has(thread.key) || now - thread.usedAt < THREAD_IDLE_MS))
    .sort((a, b) => Number(keep.has(b.key)) - Number(keep.has(a.key)) || b.usedAt - a.usedAt)
    .slice(0, MAX_THREADS);
  return Object.fromEntries(kept.map(thread => [thread.key, thread]));
}

/** Conversations read from stored form, by key; anything malformed is skipped. Not pruned. */
export function readThreads(stored: unknown, now: number): Record<string, ChatThread> {
  const threads: Record<string, ChatThread> = {};
  for (const raw of Array.isArray(stored) ? stored as Array<Partial<ChatThread>> : []) {
    const ref = readRef(raw);
    if (!ref) continue;
    const pick = raw.selection;
    const valid = pick && ['openai', 'gemini', 'deepseek'].includes(pick.provider)
      && typeof pick.model === 'string' && pick.model.length > 0 && pick.model.length <= 160
      && getSupportedReasoningEfforts(pick.provider, pick.model).includes(pick.reasoningEffort);
    threads[ref.key] = {
      ...ref, entries: readEntries(raw.entries), usedAt: typeof raw.usedAt === 'number' ? raw.usedAt : now,
      ...(valid ? { selection: { provider: pick.provider, model: pick.model, reasoningEffort: pick.reasoningEffort } } : {}),
    };
  }
  return threads;
}

/** What `localStorage` still holds from before the move, or `null` when there is nothing readable. */
function readLegacy(now: number): { threads: Record<string, ChatThread>; current: ChatThreadRef | null } | null {
  try {
    const stored = JSON.parse(localStorage.getItem(LEGACY_THREADS_KEY) ?? 'null') as { threads?: unknown; current?: unknown } | null;
    if (stored && typeof stored === 'object') return { threads: readThreads(stored.threads, now), current: readRef(stored.current) };
    // Older still: the single conversation becomes the general one.
    const single = readEntries(JSON.parse(localStorage.getItem(LEGACY_STORAGE_KEY) ?? '[]'));
    return single.length ? { threads: { [GENERAL_THREAD.key]: { ...GENERAL_THREAD, entries: single, usedAt: now } }, current: null } : null;
  } catch {
    return null;
  }
}

/** The conversation this browser showed last; the general one when nothing readable is stored. */
export function loadCurrentThread(): ChatThreadRef {
  try {
    return readRef(JSON.parse(localStorage.getItem(CURRENT_KEY) ?? 'null')) ?? readLegacy(Date.now())?.current ?? GENERAL_THREAD;
  } catch {
    return GENERAL_THREAD;
  }
}

/** Remember the conversation shown. A refusal by the browser is left alone. */
export function saveCurrentThread(current: ChatThreadRef): void {
  try { localStorage.setItem(CURRENT_KEY, JSON.stringify(current)); } catch { /* The choice still holds for this session. */ }
}

/**
 * The stored conversations, pruned. Rows that pruning drops are deleted from the database.
 *
 * @throws ApiError when the local service refuses or cannot be reached.
 */
export async function fetchChatThreads(now = Date.now()): Promise<Record<string, ChatThread>> {
  const stored = readThreads((await api.getChatThreads()).threads, now);
  const kept = pruneThreads(stored, now);
  const expired = Object.keys(stored).filter(key => !kept[key]);
  if (expired.length) void api.saveChatThreads({ remove: expired }).catch(() => { /* Tried again on the next start. */ });
  return kept;
}

/**
 * The conversations to start with. Conversations still in `localStorage` from before the move are
 * written to the database and removed from `localStorage` once that write succeeded; a
 * conversation the database already has wins over its `localStorage` copy.
 *
 * A failed database read rejects before migrating or writing anything. A retry reads both
 * sources again so a browser copy cannot replace a conversation already in the database.
 */
export async function loadChatThreads(now = Date.now()): Promise<Record<string, ChatThread>> {
  const stored = await fetchChatThreads(now);
  const legacy = readLegacy(now);
  if (!legacy) return stored;
  const moved = Object.values(pruneThreads(legacy.threads, now)).filter(thread => !stored[thread.key]);
  try {
    for (const batch of saveBatches(moved.map(storedThread), [])) await api.saveChatThreads(batch);
    localStorage.removeItem(LEGACY_THREADS_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch { /* Both copies stay; the move is tried again on the next start. */ }
  return pruneThreads({ ...Object.fromEntries(moved.map(thread => [thread.key, thread])), ...stored }, now);
}

/**
 * An entry as it is stored. A decided proposal no longer shows or sends the text it would have
 * written, which for a note can be tens of thousands of characters, so that text is left out.
 * Undo details are stored up to {@link UNDO_STORED_CHARS}, so a change can still be taken back
 * after a restart; the server refuses an undo once the data has changed again.
 */
function storedEntry({ reading: _reading, ...entry }: ChatEntry): ChatEntry {
  if (!entry.changes) return entry;
  return {
    ...entry,
    changes: entry.changes.map(({ undo, ...rest }) => {
      const change = undo && JSON.stringify(undo).length <= UNDO_STORED_CHARS ? { ...rest, undo } : rest;
      if (!isDecided(change) || typeof change.args.content !== 'string') return change;
      const { content: _content, ...args } = change.args;
      return { ...change, args };
    }),
  };
}

export const needsWriteCheckpoint = (entry: ChatEntry) => entry.writeOutcomeUnknown || entry.changes?.some(needsReceipt);

/**
 * An unresolved confirmation must survive a restart with its original arguments, including
 * when the card was confirmed after scrolling far back. Reserve those answers and their
 * questions first, then fill the remaining entry and character budgets with recent turns.
 */
export function storedThread(thread: ChatThread): ChatThread {
  const entries = thread.entries;
  const protectedIndexes = entries.flatMap((entry, index) => needsWriteCheckpoint(entry) ? [index] : []);
  if (!protectedIndexes.length) {
    // Ordinary conversations keep the existing window, including the most recent exchange.
    let recent = entries.slice(-CHAT_STORED_ENTRIES).map(storedEntry);
    while (recent.length > 2 && JSON.stringify(recent).length > THREAD_STORED_CHARS) recent = recent.slice(Math.ceil(recent.length / 4));
    return { ...thread, entries: recent };
  }
  const kept = new Map<number, ChatEntry>();
  let chars = 2; // JSON array brackets
  function keep(index: number): boolean {
    if (kept.has(index)) return true;
    if (kept.size >= CHAT_STORED_ENTRIES) return false;
    const entry = storedEntry(entries[index]);
    const size = JSON.stringify(entry).length + (kept.size ? 1 : 0);
    if (chars + size > THREAD_STORED_CHARS) return false;
    kept.set(index, entry);
    chars += size;
    return true;
  }
  for (const index of protectedIndexes) keep(index);
  for (const index of protectedIndexes) {
    if (index && entries[index - 1].role === 'user') keep(index - 1);
  }
  for (let index = entries.length - 1; index >= 0 && kept.size < CHAT_STORED_ENTRIES; index--) {
    if (!keep(index)) break;
  }
  return { ...thread, entries: [...kept.keys()].sort((a, b) => a - b).map(index => kept.get(index)!) };
}

/** Stored form of a conversation as text, kept per object: an unchanged conversation keeps its object. */
const storedText = new WeakMap<ChatThread, string>();
function storedForm(thread: ChatThread): string {
  let text = storedText.get(thread);
  if (text === undefined) {
    text = JSON.stringify(storedThread(thread));
    storedText.set(thread, text);
  }
  return text;
}

/**
 * Combine this tab's conversations with the stored ones, which another tab may have written,
 * conversation by conversation.
 *
 * `base` is what this tab last stored or adopted. A conversation this tab changed or deleted since
 * keeps its version here; any other takes the stored one, which another tab may have changed,
 * created or deleted. A stored version that matches this tab's own is not adopted, because only
 * this tab's copy holds what storage leaves out, such as the undo of a change just made.
 *
 * @returns `mine` itself when nothing is adopted.
 */
export function mergeChatThreads(
  base: Record<string, ChatThread>, mine: Record<string, ChatThread>, theirs: Record<string, ChatThread>,
  pending: ReadonlySet<string> = new Set(),
): Record<string, ChatThread> {
  const merged: Record<string, ChatThread> = {};
  let adopted = false;
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs), ...Object.keys(base)])) {
    const local = mine[key];
    let next = local;
    if (!pending.has(key) && local === base[key]) {
      const stored = theirs[key];
      next = stored && local && storedForm(local) === storedForm(stored) ? local : stored;
    }
    if (next !== local) adopted = true;
    if (next) merged[key] = next;
  }
  return adopted ? merged : mine;
}

export interface ChatThreadChange {
  /** Conversations in stored form. */
  upsert: ChatThread[];
  remove: string[];
}

/** What storing `threads` changes relative to `base`, which is what the database holds as far as this tab knows. */
export function changedThreads(base: Record<string, ChatThread>, threads: Record<string, ChatThread>): ChatThreadChange {
  const change: ChatThreadChange = { upsert: [], remove: [] };
  for (const key of new Set([...Object.keys(base), ...Object.keys(threads)])) {
    const next = threads[key];
    if (next === base[key]) continue;
    if (!next) change.remove.push(key);
    else if (!base[key] || storedForm(next) !== storedForm(base[key])) change.upsert.push(storedThread(next));
  }
  return change;
}

/** Split a change into requests of bounded size. Deletions travel with the first one. */
function* saveBatches(upsert: ChatThread[], remove: string[]): Generator<ChatThreadChange> {
  let batch: ChatThread[] = [];
  let size = 0;
  let first = true;
  for (const thread of upsert) {
    const chars = JSON.stringify(thread).length;
    if (batch.length && size + chars > SAVE_BATCH_CHARS) {
      yield { upsert: batch, remove: first ? remove : [] };
      first = false;
      batch = [];
      size = 0;
    }
    batch.push(thread);
    size += chars;
  }
  if (batch.length || (first && remove.length)) yield { upsert: batch, remove: first ? remove : [] };
}

/**
 * Writes conversation changes to the database, one request after another in the order given.
 *
 * A failed write stays available for retry. New changes supersede pending copies of the same
 * conversations and travel separately from older failures, so one refused row cannot block a
 * confirmation in another conversation.
 */
export function createChatThreadWriter() {
  const upserts = new Map<string, ChatThread>();
  const removes = new Set<string>();
  const queued = new Set<ChatThreadChange>();
  let queue: Promise<void> = Promise.resolve();

  async function flush(change: ChatThreadChange) {
    const changed = new Set([...change.upsert.map(thread => thread.key), ...change.remove]);
    const retries = saveBatches([...upserts.values()].filter(thread => !changed.has(thread.key)),
      [...removes].filter(key => !changed.has(key)));
    for (const thread of change.upsert) { upserts.set(thread.key, thread); removes.delete(thread.key); }
    for (const key of change.remove) { removes.add(key); upserts.delete(key); }
    let saved = false;
    for (const batch of [...saveBatches(change.upsert, change.remove), ...retries]) {
      try {
        await api.saveChatThreads(batch);
        saved = true;
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 400)) break;
        continue;
      }
      for (const thread of batch.upsert) upserts.delete(thread.key);
      for (const key of batch.remove) removes.delete(key);
    }
    if (saved) {
      // Other tabs learn that the stored conversations changed.
      try { localStorage.setItem(CHAT_SAVED_KEY, crypto.randomUUID()); } catch { /* They catch up on their next start. */ }
    }
    return {
      written: [...changed].every(key => !upserts.has(key) && !removes.has(key)),
      unsaved: upserts.size > 0 || removes.size > 0,
    };
  }

  return {
    pendingKeys(): Set<string> {
      const keys = new Set([...upserts.keys(), ...removes]);
      for (const change of queued) {
        for (const thread of change.upsert) keys.add(thread.key);
        for (const key of change.remove) keys.add(key);
      }
      return keys;
    },
    write(change: ChatThreadChange) {
      queued.add(change);
      const attempt = queue.then(() => {
        queued.delete(change);
        return flush(change);
      });
      queue = attempt.then(() => {});
      return attempt;
    },
  };
}
