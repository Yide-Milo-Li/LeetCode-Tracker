/**
 * Conversation state for the in-app AI chat.
 *
 * The model sees no history of its own, so this hook owns the turns and selects context for each
 * question. There is one conversation per problem plus a general one; the hook shows one of them
 * at a time, and an answer keeps streaming into its own conversation while another one is shown.
 *
 * Conversations are read from the profile database once at start and written back as they change
 * (see `chat-threads.ts`).
 *
 * An answer may carry proposals for the user to confirm or changes already saved with full access.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatContextSummary, ChatModelSelection, ChatRequest, ChatStreamEvent } from '../../../../packages/contracts/src/chat.ts';
import { api } from '../api.ts';
import { ApiError } from '../platform/index.ts';
import type { Language } from '../i18n.ts';
import { canReconcilePractice, isChatActionRefusal, type ChatChange } from './chat-changes.ts';
import { requestTurns } from './chat-history.ts';
import { HINT_COUNT } from './chat-presets.ts';
import { getChatDataAccess, getChatWritePermission } from './chat-settings.ts';
import { streamChat } from './chat-stream.ts';
import {
  CHAT_SAVED_KEY, changedThreads, createChatThreadWriter, fetchChatThreads, loadChatThreads, loadCurrentThread, mergeChatThreads, pruneThreads,
  needsWriteCheckpoint, saveCurrentThread, storedThread, type ChatState, type ChatThread, type ChatThreadChange, type ChatThreadRef,
} from './chat-threads.ts';

export interface ChatEntry {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** `stopped` is an answer the user cut short; `error` may still hold partial text. */
  state: 'streaming' | 'done' | 'stopped' | 'error';
  /** Stable code and English fallback of the failure that ended this answer. */
  error?: { code: string; message: string };
  /** Local data the server attached when producing this answer. */
  context?: ChatContextSummary;
  /** Read tools the model used for this answer, in first-use order, each once. */
  tools?: string[];
  /** While streaming: the read tool whose lookup is under way; cleared when text follows. */
  reading?: string;
  /** Changes the AI proposed or applied, in tool-call order. */
  changes?: ChatChange[];
  /** The full-access stream has yet to report whether it finished. */
  writeOutcomeUnknown?: boolean;
  /** On a question from the hint ladder: the problem and the rung it asked for. */
  hint?: ChatHint;
  /** A preset with a short display label. The full question stays in content. */
  preset?: 'review' | 'similar' | 'save-note' | 'session-note' | 'example' | 'complexity' | 'quiz';
  /** On a finished answer: the model that wrote it, or the local lookup that needed none. */
  answeredBy?: ChatAnsweredBy;
}

export type ChatAnsweredBy =
  | { provider: ChatModelSelection['provider']; model: string }
  /** Answered from the catalog or the tracker without a request to any provider. */
  | { source: 'catalog' | 'tracker' };

/** Rung of the hint ladder a question asked for; see `chat-presets.ts`. */
export interface ChatHint {
  frontendId: string;
  level: number;
}

export const CHAT_CLEAR_UNDO_MS = 15_000;

interface ClearedConversation {
  ref: ChatThreadRef;
  thread?: ChatThread;
  draft: string;
  expiresAt: number;
}

interface ChatSession extends ChatState {
  drafts: Readonly<Record<string, string>>;
  cleared: ClearedConversation | null;
}

/** Deliver an in-flight result even if the conversation just moved into the undo window. */
function updateThread(session: ChatSession, key: string, update: (thread: ChatThread) => ChatThread): ChatSession {
  const thread = session.threads[key];
  if (thread) {
    const next = update(thread);
    return next === thread ? session : { ...session, threads: { ...session.threads, [key]: next } };
  }
  const cleared = session.cleared;
  if (!cleared?.thread || cleared.ref.key !== key) return session;
  const next = update(cleared.thread);
  return next === cleared.thread ? session : { ...session, cleared: { ...cleared, thread: next } };
}

export { CHAT_REQUEST_TURNS, requestTurns } from './chat-history.ts';

/**
 * Answer text is added to the conversation at most this often. Every addition re-renders the
 * answer's Markdown from the start, so applying each fragment as it arrives costs more the longer
 * the answer gets.
 */
const DELTA_FLUSH_MS = 40;

export type ChatRecipient = Pick<ChatRequest, 'provider' | 'selection'>;

export interface ChatSendOptions extends ChatRecipient {
  /** Marks the question as a rung of the hint ladder, so the next rung can be offered. */
  hint?: ChatHint;
  preset?: ChatEntry['preset'];
  /**
   * The conversation to ask in; defaults to the one shown. A question asked from outside the
   * panel goes to the problem it was asked about, even if another conversation is shown by now.
   */
  thread?: ChatThreadRef;
}

/**
 * Whether an answer holds a change the user confirmed, which a retry must not throw away: the
 * card is the only place its result and its undo are shown.
 */
const hasActedChanges = (entry: ChatEntry | undefined) => Boolean(entry?.changes?.some(change =>
  change.state === 'applying' || change.state === 'applied' || change.state === 'undoing' || change.state === 'undone'));

/** Re-asking could repeat a write applied during this answer, including one whose receipt was lost. */
export function canRetryChatAnswer(entry: ChatEntry | undefined): boolean {
  return !entry?.writeOutcomeUnknown && !entry?.changes?.some(change =>
    change.automatic || change.undoOutcomeUnknown || change.state === 'undoing' || change.state === 'applying' || change.state === 'unconfirmed');
}

/**
 * The question that may be edited and asked again: the last one, when it was typed rather than a
 * preset and its answer can be replaced. An answer that saved something, or holds a change the
 * user acted on, stays, because its card is the only receipt and undo of that write.
 */
export function editableQuestion(entries: readonly ChatEntry[]): ChatEntry | null {
  const at = entries.findLastIndex(entry => entry.role === 'user');
  const question = entries[at];
  if (!question || question.hint || question.preset || at < entries.length - 2) return null;
  const answer = entries[at + 1];
  return canRetryChatAnswer(answer) && !hasActedChanges(answer) ? question : null;
}

/** A conversation as the switcher lists it. */
export interface ChatThreadSummary extends ChatThreadRef {
  usedAt: number;
  busy: boolean;
}

export interface ChatController {
  historyStatus: 'loading' | 'failed' | 'ready';
  retryHistory(): void;
  historySaveFailed: boolean;
  retrySavingHistory(): void;
  /** The conversation shown in the panel. */
  current: ChatThreadRef;
  entries: ChatEntry[];
  /** An answer is streaming in the current conversation. */
  busy: boolean;
  /** An answer is streaming in any conversation. */
  anyBusy: boolean;
  /** Conversations with at least one entry, most recently used first. */
  threads: ChatThreadSummary[];
  /** Show another conversation; an answer streaming elsewhere keeps going. */
  select(thread: ChatThreadRef): void;
  /**
   * Ask a question, in the current conversation unless `options.thread` names another; ignored
   * while that conversation is answering or when the text is blank. A problem's conversation
   * always sends that problem's data along.
   */
  send(text: string, options?: ChatSendOptions): void;
  /**
   * Ask the last question again. Its answer is replaced, unless it holds a change the user
   * confirmed: then it stays, and the question is asked again after it.
   */
  retry(options?: ChatRecipient): void;
  /**
   * Replace the last question with `text` and ask that instead; its earlier answer is dropped.
   * Ignored when {@link editableQuestion} offers nothing, while answering, or when the text is blank.
   */
  edit(text: string, options?: ChatRecipient): void;
  selectionOf(key: string): ChatModelSelection | undefined;
  setSelection(selection: ChatModelSelection): void;
  /** The entries of any conversation, by key; empty for one that has none. */
  entriesOf(key: string): ChatEntry[];
  stop(): void;
  /** Stop any answer and clear a conversation, keeping the latest clear briefly available for undo. */
  clear(key?: string): void;
  cleared: ChatThreadRef | null;
  undoClear(): void;
  /** Text typed but not sent in the current conversation; kept per conversation for the session. */
  draft: string;
  setDraft(text: string): void;
  /**
   * Apply a change the AI proposed in the current conversation. Ignored unless the change is
   * waiting or failed; the outcome is recorded on the change, never thrown.
   *
   * @param args The proposal's arguments as the user adjusted them; omitted applies it as proposed.
   */
  confirmChange(id: string, args?: Record<string, unknown>): void;
  /** Turn a waiting or failed proposal down; nothing is sent. */
  dismissChange(id: string): void;
  /** Take an applied change back. Ignored unless it was applied in this session; a refusal is recorded on the change. */
  undoChange(id: string): void;
}

export interface ChatOptions {
  page?: ChatRequest['page'];
  /** Chat wrote to the tracker; views showing that data should reload. */
  onDataChanged?: () => void;
}

const NO_ENTRIES: ChatEntry[] = [];

export function useChat(lang: Language, options: ChatOptions = {}): ChatController {
  const [state, renderSession] = useState<ChatSession>(() => ({ threads: {}, current: loadCurrentThread(), drafts: {}, cleared: null }));
  const stateRef = useRef(state);
  // A confirmation needs the exact updated thread before dispatch, even when React batches two card clicks.
  const setState = useCallback((update: (current: ChatSession) => ChatSession) => {
    const next = update(stateRef.current);
    stateRef.current = next;
    renderSession(next);
    return next;
  }, []);
  const [historyStatus, setHistoryStatus] = useState<ChatController['historyStatus']>('loading');
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const readyRef = useRef(false);
  const onDataChanged = useRef(options.onDataChanged);
  onDataChanged.current = options.onDataChanged;
  /** One request per conversation at most, by conversation key. */
  const controllers = useRef(new Map<string, AbortController>());
  /** Proposals whose confirmation is in flight, so a second press cannot send a second request. */
  const confirming = useRef(new Map<string, string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const langRef = useRef(lang);
  langRef.current = lang;
  const pageRef = useRef(options.page);
  pageRef.current = options.page;

  /**
   * The conversations as this tab last stored or adopted them. Another tab may have stored since;
   * only what changed here relative to this is written (see `changedThreads`).
   */
  const synced = useRef<ChatState['threads']>(state.threads);
  const writer = useRef<ReturnType<typeof createChatThreadWriter>>(null);
  writer.current ??= createChatThreadWriter();
  const [historySaveFailed, setHistorySaveFailed] = useState(false);
  const persist = useCallback(async (change: ChatThreadChange) => {
    const { written, unsaved } = await writer.current!.write(change);
    setHistorySaveFailed(unsaved);
    return written;
  }, []);
  const retrySavingHistory = () => { void persist({ upsert: [], remove: [] }); };
  // Explicit recipient choices during a stream may be saved with the last durable turns.
  const historyEdits = useRef(new Set<string>());
  const { threads: savedThreads, current: savedCurrent } = state;
  useEffect(() => {
    let cancelled = false;
    void loadChatThreads().then(threads => {
      if (cancelled) return;
      synced.current = threads;
      setState(current => ({ ...current, threads }));
      readyRef.current = true;
      setHistoryStatus('ready');
    }, () => { if (!cancelled) setHistoryStatus('failed'); });
    return () => { cancelled = true; readyRef.current = false; };
  }, [historyAttempt, setState]);
  const retryHistory = () => {
    if (historyStatus !== 'failed') return;
    setHistoryStatus('loading');
    setHistoryAttempt(attempt => attempt + 1);
  };
  useEffect(() => saveCurrentThread(savedCurrent), [savedCurrent]);
  useEffect(() => {
    if (historyStatus !== 'ready' || savedThreads !== stateRef.current.threads) return;
    const base = synced.current;
    let threads = savedThreads;
    if (busyKeys.size > 0) {
      threads = { ...savedThreads };
      for (const key of busyKeys) {
        const thread = threads[key];
        if (!thread) continue;
        if (historyEdits.current.has(key)) threads[key] = { ...thread, entries: base[key]?.entries ?? [] };
        else if (base[key]) threads[key] = base[key];
        else delete threads[key];
      }
    }
    historyEdits.current.clear();
    if (threads === base) return;
    const change = changedThreads(base, threads);
    if (change.upsert.length || change.remove.length) void persist(change);
    synced.current = threads;
  }, [savedThreads, busyKeys, historyStatus, persist]);
  // Conversations another tab stored appear here too, except where this tab has its own changes.
  useEffect(() => {
    let latestRead = 0;
    const pendingKeys = () => new Set([
      ...writer.current!.pendingKeys(), ...controllers.current.keys(), ...confirming.current.values(),
    ]);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== CHAT_SAVED_KEY || !readyRef.current) return;
      const read = ++latestRead;
      const base = synced.current;
      // The GET may see the old row even if a local write finishes before it returns.
      const pending = pendingKeys();
      void fetchChatThreads().then(theirs => {
        if (read !== latestRead) return;
        const mine = stateRef.current.threads;
        for (const key of pendingKeys()) pending.add(key);
        const merged = mergeChatThreads(base, mine, theirs, pending);
        if (merged === mine) return;
        const adopted = [...new Set([...Object.keys(mine), ...Object.keys(merged)])].filter(key => merged[key] !== mine[key]);
        // Adopted conversations are already stored, so they are not written back.
        const nextBase = { ...synced.current };
        for (const key of adopted) {
          if (merged[key]) nextBase[key] = merged[key];
          else delete nextBase[key];
        }
        synced.current = nextBase;
        setState(current => {
          const threads = { ...current.threads };
          for (const key of adopted) {
            // A conversation changed here in the meantime keeps this tab's version.
            if (current.threads[key] !== mine[key]) continue;
            if (merged[key]) threads[key] = merged[key];
            else delete threads[key];
          }
          const cleared = current.cleared;
          return { ...current, threads, cleared: cleared && threads[cleared.ref.key] ? null : cleared };
        });
      }, () => { /* The stored conversations are read again on the next change or start. */ });
    };
    window.addEventListener('storage', onStorage);
    return () => { latestRead++; window.removeEventListener('storage', onStorage); };
  }, []);
  useEffect(() => () => controllers.current.forEach(controller => controller.abort()), []);
  const undoExpiresAt = state.cleared?.expiresAt;
  useEffect(() => {
    if (undoExpiresAt === undefined) return;
    const timer = setTimeout(() => setState(current => current.cleared?.expiresAt === undoExpiresAt
      ? { ...current, cleared: null } : current), Math.max(0, undoExpiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [undoExpiresAt]);

  /** Persist the identity and arguments needed to recover a write before dispatching it. */
  const checkpoint = useCallback((thread: ChatThread): Promise<boolean> => {
    const stored = storedThread(thread);
    const retained = new Set(stored.entries.map(entry => entry.id));
    if (thread.entries.some(entry => needsWriteCheckpoint(entry) && !retained.has(entry.id))) return Promise.resolve(false);
    synced.current = { ...synced.current, [thread.key]: thread };
    return persist({ upsert: [stored], remove: [] });
  }, [persist]);

  const run = useCallback((thread: ChatThreadRef, history: ChatEntry[], recipient: ChatRecipient) => {
    const { key } = thread;
    const answerId = crypto.randomUUID();
    const dataAccess = getChatDataAccess();
    const sessionNote = history.at(-1)?.preset === 'session-note';
    const hint = history.at(-1)?.hint;
    const gradedHint = hint && hint.frontendId === thread.problem?.frontendId && hint.level >= 1 && hint.level <= HINT_COUNT;
    const fullAccess = !gradedHint && !sessionNote && dataAccess && getChatWritePermission() === 'full';
    const answer: ChatEntry = {
      id: answerId, role: 'assistant', content: '', state: 'streaming',
      ...(fullAccess ? { writeOutcomeUnknown: true } : {}),
    };
    const patch = (change: (entry: ChatEntry) => ChatEntry) => setState(current => updateThread(current, key, target => {
      const index = target.entries.findIndex(entry => entry.id === answerId);
      if (index === -1) return target;
      const entries = target.entries.slice();
      entries[index] = change(entries[index]);
      return { ...target, entries };
    }));
    const abort = new AbortController();
    controllers.current.set(key, abort);
    const inFlight = new Set(controllers.current.keys());
    const started = setState(current => ({
      ...current,
      // A question in the cleared conversation starts a fresh history.
      cleared: current.cleared?.ref.key === key ? null : current.cleared,
      // Asking is also the moment old and surplus conversations are let go.
      threads: pruneThreads({
        ...current.threads,
        [key]: { ...thread, selection: recipient.selection, entries: [...history, answer], usedAt: Date.now() },
      }, Date.now(), inFlight),
    }));
    setBusyKeys(keys => new Set(keys).add(key));
    let terminal = false;
    /** Text received but not yet shown; see {@link DELTA_FLUSH_MS}. */
    let buffered = '';
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      if (!buffered) return;
      const text = buffered;
      buffered = '';
      patch(({ reading: _reading, ...entry }) => ({ ...entry, content: entry.content + text }));
    };
    /** The answer is over: nothing is being read any more. */
    const settle = (change: (entry: ChatEntry) => ChatEntry) => patch(({ reading: _reading, ...entry }) => change(entry));

    const onEvent = (event: ChatStreamEvent) => {
      if (abort.signal.aborted) return;
      if (event.type === 'delta') {
        buffered += event.text;
        flushTimer ??= setTimeout(flush, DELTA_FLUSH_MS);
        return;
      }
      // Everything else keeps its place after the text that came before it.
      flush();
      if (event.type === 'context') patch(entry => ({ ...entry, context: event.context }));
      else if (event.type === 'tool') patch(entry => ({ ...entry, reading: event.name, tools: entry.tools?.includes(event.name) ? entry.tools : [...(entry.tools ?? []), event.name] }));
      else if (event.type === 'action') patch(entry => ({ ...entry, changes: [...(entry.changes ?? []), { ...event.action, state: 'pending' }] }));
      else if (event.type === 'action-applied') {
        const change: ChatChange = { ...event.action, state: 'applied', automatic: true, ...(event.undo ? { undo: event.undo } : {}) };
        const updated = settle(entry => ({ ...entry, changes: [...(entry.changes ?? []), change] }));
        if (updated.threads[key]) void checkpoint(updated.threads[key]);
        onDataChanged.current?.();
      } else {
        terminal = true;
        settle(({ writeOutcomeUnknown: _writeOutcomeUnknown, ...entry }) => event.type === 'done'
          ? { ...entry, state: 'done', answeredBy: 'source' in event ? { source: event.source } : { provider: event.provider, model: event.model } }
          : { ...entry, state: 'error', error: { code: event.error, message: event.message } });
      }
    };
    const fail = (code: string, message: string) => settle(entry => ({ ...entry, state: 'error', error: { code, message } }));

    const request: ChatRequest = {
      // A session note already carries this visit's evidence. Earlier visits must not leak into it.
      messages: requestTurns(sessionNote ? history.slice(-1) : history),
      ...(gradedHint ? { preset: 'hint' } : {}),
      context: thread.problem ? { frontendId: thread.problem.frontendId } : {},
      lang: langRef.current,
      ...(dataAccess && pageRef.current ? { page: pageRef.current } : {}),
      // Read when the question is sent, so a change in Settings applies to the next one.
      ...(dataAccess ? {} : { dataAccess: false }),
      ...(fullAccess ? { writePermission: 'full' } : {}),
      ...recipient,
    };
    const startStream = async () => {
      if (fullAccess && !await checkpoint(started.threads[key])) {
        terminal = true;
        settle(({ writeOutcomeUnknown: _unknown, ...entry }) => ({
          ...entry, state: 'error', error: { code: 'CHAT_HISTORY_SAVE_FAILED', message: 'Could not save the question to conversation history.' },
        }));
        return;
      }
      abort.signal.throwIfAborted();
      await streamChat(request, onEvent, abort.signal);
    };
    void startStream()
      .then(() => {
        // The connection closed without `done` or `error`: the answer is incomplete.
        if (!terminal && !abort.signal.aborted) fail('CHAT_INTERRUPTED', 'The answer was interrupted.');
      }, error => {
        if (abort.signal.aborted) return;
        if (error instanceof ApiError) fail(error.code, error.message);
        else fail('CHAT_NETWORK', 'Could not reach the local service.');
      })
      .finally(() => {
        // Text that arrived before a stop is kept.
        flush();
        if (abort.signal.aborted) settle(entry => entry.state === 'streaming' ? { ...entry, state: 'stopped' } : entry);
        if (fullAccess && !terminal) onDataChanged.current?.();
        if (controllers.current.get(key) === abort) {
          controllers.current.delete(key);
          setBusyKeys(keys => { const next = new Set(keys); next.delete(key); return next; });
        }
      });
  }, [checkpoint]);

  const select = useCallback((thread: ChatThreadRef) => setState(current => {
    const stored = current.threads[thread.key];
    // Keep the title either side knows: a view may know only the number, or learn the title later.
    const problem = thread.problem && { ...thread.problem, title: thread.problem.title ?? stored?.problem?.title };
    const next: ChatThreadRef = problem ? { key: thread.key, problem } : { key: thread.key };
    const threads = stored && problem?.title && stored.problem?.title !== problem.title
      ? { ...current.threads, [thread.key]: { ...stored, problem } }
      : current.threads;
    if (current.current.key === next.key && current.current.problem?.title === next.problem?.title && threads === current.threads) return current;
    return { ...current, threads, current: next };
  }), []);

  const send = useCallback((text: string, options: ChatSendOptions = {}) => {
    if (!readyRef.current) return;
    const { hint, preset, thread, ...recipient } = options;
    const content = text.trim();
    const { current, threads } = stateRef.current;
    const target = thread ?? current;
    if (!content || controllers.current.has(target.key)) return;
    const stored = threads[target.key];
    // Keep a title only the stored conversation knows.
    const ref: ChatThreadRef = target.problem ? { ...target, problem: { ...target.problem, title: target.problem.title ?? stored?.problem?.title } } : target;
    const question: ChatEntry = {
      id: crypto.randomUUID(), role: 'user', content, state: 'done', ...(hint ? { hint } : {}), ...(preset ? { preset } : {}),
    };
    run(ref, [...(stored?.entries ?? []), question], recipient);
  }, [run]);

  const retry = useCallback((recipient: ChatRecipient = {}) => {
    const { current, threads } = stateRef.current;
    if (controllers.current.has(current.key)) return;
    const entries = threads[current.key]?.entries ?? [];
    const lastQuestion = entries.findLastIndex(entry => entry.role === 'user');
    if (lastQuestion === -1) return;
    const question = entries[lastQuestion];
    const answer = entries[lastQuestion + 1];
    if (!canRetryChatAnswer(answer)) return;
    if (hasActedChanges(answer)) {
      // The answer and its cards stay; the model sees them, with what became of each change.
      run(current, [...entries, { ...question, id: crypto.randomUUID() }], recipient);
    } else {
      run(current, entries.slice(0, lastQuestion + 1), recipient);
    }
  }, [run]);

  const edit = useCallback((text: string, recipient: ChatRecipient = {}) => {
    const content = text.trim();
    const { current, threads } = stateRef.current;
    if (!content || controllers.current.has(current.key)) return;
    const entries = threads[current.key]?.entries ?? [];
    const question = editableQuestion(entries);
    if (!question) return;
    // A new ID: the edited question is a different entry, so nothing keyed to the old one carries over.
    run(current, [...entries.slice(0, entries.indexOf(question)), { id: crypto.randomUUID(), role: 'user', content, state: 'done' }], recipient);
  }, [run]);

  const entriesOf = useCallback((key: string) => stateRef.current.threads[key]?.entries ?? NO_ENTRIES, []);
  const selectionOf = useCallback((key: string) => stateRef.current.threads[key]?.selection, []);
  const setSelection = useCallback((selection: ChatModelSelection) => {
    if (!readyRef.current) return;
    const ref = stateRef.current.current;
    historyEdits.current.add(ref.key);
    setState(current => {
      const thread = current.threads[ref.key] ?? { ...ref, entries: [] };
      const now = Date.now();
      return { ...current, threads: pruneThreads({
        ...current.threads, [ref.key]: { ...thread, selection, usedAt: now },
      }, now, new Set([...controllers.current.keys(), ref.key])) };
    });
  }, []);

  const stop = useCallback(() => controllers.current.get(stateRef.current.current.key)?.abort(), []);

  const setDraft = useCallback((text: string) => {
    const { key } = stateRef.current.current;
    setState(current => (current.drafts[key] ?? '') === text
      ? current : { ...current, drafts: { ...current.drafts, [key]: text } });
  }, []);

  /** Keep the receipt with its answer, including when the conversation was just cleared. */
  const patchChange = useCallback(async (key: string, id: string, change: (current: ChatChange) => ChatChange) => {
    if (!readyRef.current) return false;
    const session = setState(current => updateThread(current, key, target => {
      const entries = target.entries.map(entry => entry.changes?.some(item => item.id === id)
        ? { ...entry, changes: entry.changes.map(item => item.id === id ? change(item) : item) }
        : entry);
      return { ...target, entries };
    }));
    const thread = session.threads[key];
    if (!thread) return false; // A deleted conversation stays in the undo window only.
    return checkpoint(thread);
  }, [setState, checkpoint]);
  /** A proposal of the current conversation in one of `states`, with that conversation's key. */
  const findChange = useCallback((id: string, states: ReadonlyArray<ChatChange['state']>) => {
    const { current, threads } = stateRef.current;
    const change = threads[current.key]?.entries.flatMap(entry => entry.changes ?? []).find(item => item.id === id);
    return change && states.includes(change.state) ? { key: current.key, change } : null;
  }, []);
  const openChange = useCallback((id: string) => findChange(id, ['pending', 'failed']), [findChange]);
  const failureOf = (error: unknown) => error instanceof ApiError
    ? { code: error.code, message: error.message }
    : { code: 'CHAT_NETWORK', message: 'Could not reach the local service.' };

  const confirmChange = useCallback(async (id: string, edited?: Record<string, unknown>) => {
    const open = findChange(id, ['pending', 'failed', 'unconfirmed']);
    if (!open || confirming.current.has(id)) return;
    const { key, change } = open;
    const reconciling = change.state === 'unconfirmed';
    if (reconciling && (edited || !canReconcilePractice(change))) return;
    const args = edited ?? change.args;
    confirming.current.set(id, key);
    try {
      // Store the frozen payload before sending. A restart can then recover the same card
      // even if the process disappears between the SQLite commit and the HTTP response.
      const saved = await patchChange(key, id, ({ error: _error, ...item }) => ({
        ...item, args, ...(edited ? { edited: true } : {}), state: 'applying',
      }));
      if (!saved) {
        throw new ApiError(503, 'CHAT_HISTORY_SAVE_FAILED', 'Could not save the confirmation to conversation history.');
      }
      const receipt = await api.applyChatAction({ name: change.name, args });
      if (!receipt || !receipt.result || typeof receipt.result !== 'object') throw new Error('Invalid chat action receipt.');
      patchChange(key, id, item => ({ ...item, state: 'applied', ...(receipt.undo ? { undo: receipt.undo } : {}) }));
      onDataChanged.current?.();
    } catch (error) {
      const failure = failureOf(error);
      // A refusal of a retry says nothing about the first request after its receipt was lost.
      const refused = failure.code === 'CHAT_HISTORY_SAVE_FAILED' ||
        (error instanceof ApiError && error.status >= 400 && error.status < 500 && isChatActionRefusal(failure.code));
      const unknown = reconciling || !refused;
      patchChange(key, id, item => ({ ...item, state: unknown ? 'unconfirmed' : 'failed', error: failure }));
      if (unknown) onDataChanged.current?.();
    } finally {
      confirming.current.delete(id);
    }
  }, [findChange, patchChange]);

  const undoChange = useCallback(async (id: string) => {
    const found = findChange(id, ['applied']);
    if (!found?.change.undo || confirming.current.has(id)) return;
    const { key, change } = found;
    confirming.current.set(id, key);
    try {
      if (!await patchChange(key, id, ({ error: _error, ...item }) => ({ ...item, state: 'undoing' }))) {
        throw new ApiError(503, 'CHAT_HISTORY_SAVE_FAILED', 'Could not save the undo request to conversation history.');
      }
      const receipt = await api.undoChatAction(found.change.undo);
      if (receipt?.ok !== true) throw new Error('Invalid undo receipt.');
      void patchChange(key, id, ({ undo: _undo, undoOutcomeUnknown: _unknown, ...item }) => ({ ...item, state: 'undone' }));
      onDataChanged.current?.();
    } catch (error) {
      const failure = failureOf(error);
      const stale = error instanceof ApiError && error.status === 409 && error.code === 'CHAT_UNDO_STALE';
      const refused = stale || failure.code === 'CHAT_HISTORY_SAVE_FAILED' ||
        (error instanceof ApiError && error.status >= 400 && error.status < 500 && isChatActionRefusal(error.code));
      const unknown = change.undoOutcomeUnknown || !refused;
      void patchChange(key, id, ({ undo, ...item }) => ({
        ...item, state: 'applied', error: failure, ...(unknown ? { undoOutcomeUnknown: true } : {}), ...(stale ? {} : { undo }),
      }));
      if (unknown) onDataChanged.current?.();
    } finally {
      confirming.current.delete(id);
    }
  }, [findChange, patchChange]);

  const dismissChange = useCallback((id: string) => {
    const open = openChange(id);
    if (open) patchChange(open.key, id, ({ error: _error, ...item }) => ({ ...item, state: 'dismissed' }));
  }, [openChange, patchChange]);

  const clear = useCallback((key: string = stateRef.current.current.key) => {
    historyEdits.current.add(key);
    controllers.current.get(key)?.abort();
    controllers.current.delete(key);
    setBusyKeys(keys => { const next = new Set(keys); next.delete(key); return next; });
    const expiresAt = Date.now() + CHAT_CLEAR_UNDO_MS;
    setState(current => {
      const { [key]: thread, ...threads } = current.threads;
      const { [key]: draft = '', ...drafts } = current.drafts;
      if (!thread && (!draft || current.current.key !== key)) return current;
      const { problem } = thread ?? current.current;
      const ref = problem ? { key, problem } : { key };
      // Undo can be pressed before the aborted transport settles.
      const stopped = thread?.entries.at(-1)?.state === 'streaming' ? {
        ...thread,
        entries: thread.entries.map(entry => entry.state === 'streaming'
          ? { ...entry, state: 'stopped' as const, reading: undefined } : entry),
      } : thread;
      return { ...current, threads, drafts, cleared: { ref, thread: stopped, draft, expiresAt } };
    });
  }, []);

  const undoClear = useCallback(() => {
    const snapshot = stateRef.current.cleared;
    const now = Date.now();
    if (!snapshot || now >= snapshot.expiresAt) return;
    const { key } = snapshot.ref;
    historyEdits.current.add(key);
    const keep = new Set([...controllers.current.keys(), key]);
    setState(current => {
      const cleared = current.cleared;
      if (!cleared || cleared.ref !== snapshot.ref) return current;
      // Another tab started this conversation again; its version stays.
      if (current.threads[key]) return { ...current, cleared: null };
      const threads = cleared.thread ? pruneThreads({ ...current.threads, [key]: cleared.thread }, now, keep) : current.threads;
      const draft = current.drafts[key] || cleared.draft;
      return { ...current, threads, drafts: { ...current.drafts, [key]: draft }, cleared: null };
    });
  }, []);

  const threads = useMemo(() => Object.values(state.threads)
    .filter((thread: ChatThread) => thread.entries.length > 0)
    .sort((a, b) => b.usedAt - a.usedAt)
    .map(({ key, problem, usedAt }) => ({ key, ...(problem ? { problem } : {}), usedAt, busy: busyKeys.has(key) })),
  [state.threads, busyKeys]);

  return {
    historyStatus, retryHistory, historySaveFailed, retrySavingHistory,
    current: state.current,
    entries: state.threads[state.current.key]?.entries ?? NO_ENTRIES,
    busy: busyKeys.has(state.current.key),
    anyBusy: busyKeys.size > 0,
    threads, select, send, retry, edit, entriesOf, selectionOf, setSelection, stop, clear, cleared: state.cleared?.ref ?? null, undoClear,
    draft: state.drafts[state.current.key] ?? '',
    setDraft, confirmChange, dismissChange, undoChange,
  };
}
