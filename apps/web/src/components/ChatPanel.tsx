/**
 * Non-modal AI chat panel.
 *
 * The page behind stays usable, so the panel traps no focus and carries no overlay marker; global
 * shortcuts keep working whenever the cursor is outside its text field.
 *
 * It shows one conversation at a time: a problem's, or the general one. History lists recent
 * conversations for switching and deletion.
 *
 * Change cards show what the AI proposed for confirmation or already saved with full access.
 */
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, CalendarCheck, ChartNoAxesColumn, Check, ChevronDown, ClipboardCheck, ClipboardCopy, Eraser, GraduationCap, History, Lightbulb,
  ListOrdered, Maximize2, Minimize2, NotebookPen, Pencil, RefreshCw, Shapes, SquareSlash, Square, Target, Timer, Trash2, X,
} from 'lucide-react';
import { api } from '../api.ts';
import { getDefaultReasoningEffort } from '../../../../packages/contracts/src/llm-models.ts';
import { ChatModelPicker, conversationRecipient, providerNames } from './ChatModelPicker.tsx';
import { CHAT_MAX_MESSAGE_CHARS } from '../../../../packages/contracts/src/chat-limits.ts';
import type { ChatStatus, ChatWritePermission } from '../../../../packages/contracts/src/chat.ts';
import type { Language } from '../i18n.ts';
import { ApiError } from '../platform/index.ts';
import { localizeApiError } from '../error-i18n.ts';
import { useWorkspace } from '../workspace.tsx';
import { useAsyncResource } from '../hooks/useAsyncResource.ts';
import { applyDraft, canReconcilePractice, describeChange, draftOf, isDecided, type AttemptDraft, type ChangeDraft, type ChatChange } from '../chat/chat-changes.ts';
import type { ChatAction, ChatAsk, ChatProblemRef } from '../chat/chat-context.ts';
import { commandQuery, matchCommands, type ChatCommand } from '../chat/chat-commands.ts';
import {
  complexityPrompt, conversationMarkdown, examplePrompt, hintLabel, hintPrompt, nextHintLevel, presetLabel, quizPrompt, reviewPrompt, saveNotePrompt,
  similarPrompt,
} from '../chat/chat-presets.ts';
import { setChatWritePermission, useChatDataAccess, useChatWritePermission } from '../chat/chat-settings.ts';
import { toolLabel } from '../chat/chat-tools.ts';
import type { ChatDock, Point } from '../chat/chat-position.ts';
import { GENERAL_THREAD, problemThread, type ChatThreadRef } from '../chat/chat-threads.ts';
import { canRetryChatAnswer, editableQuestion, type ChatAnsweredBy, type ChatController, type ChatEntry } from '../chat/useChat.ts';
import { CopyButton } from './CopyButton.tsx';
import { RenderedMarkdown, WorkspaceAnchor } from './NotesMarkdownPreview.tsx';
import { problemWorkspaceHref, type WorkspaceLink } from '../../../../packages/contracts/src/workspace-links.ts';
import { chatLanguageHint } from '../../../../packages/contracts/src/chat-language.ts';
import { Feedback, IconButton, useActionPopover } from './ui.tsx';

/** How close to the end of the log still counts as reading the newest text. */
const LATEST_SLACK_PX = 48;
/** Conversations from which History offers a search field; a shorter list is read at a glance. */
const HISTORY_SEARCH_FROM = 6;
/** How long a confirmation such as "copied" stays. */
const NOTICE_MS = 2400;
/** Share of the message limit from which the composer shows the count. */
const COUNTER_FROM = 0.9;

/** Codes for which asking again cannot help until Settings change. */
const SETTINGS_ERRORS = new Set(['CHAT_NOT_CONFIGURED', 'CHAT_AUTH_ERROR', 'OPENAI_OAUTH_RECONNECT_REQUIRED']);

export interface ChatPanelProps {
  id: string;
  lang: Language;
  chat: ChatController;
  /**
   * A preset asked for from outside the panel; it runs once the provider status is known, in the
   * conversation of the problem it was asked about.
   */
  pending: Required<ChatAsk> | null;
  /** The pending preset was sent or dropped; either way it must not run again. */
  onPendingHandled: () => void;
  /** Display form of the toggle shortcut, such as `Ctrl+J`. */
  shortcut: string;
  onClose: () => void;
  onOpenAiSettings: () => void;
  onWorkspaceLink: (link: WorkspaceLink) => void;
  practiceNote?: {
    available: boolean;
    fromHistory: boolean;
    insertedAnswer: string | null;
    prompt(): string | null;
    view(): void;
    addDraft(id: string, text: string): void;
  };
  /** Omitted in practice, where the workspace owns placement and pins the conversation. */
  floating?: {
    position: Point;
    side: ChatDock['side'];
    dragging: boolean;
    onDragStart: (event: React.PointerEvent) => void;
    large: boolean;
    onToggleSize: () => void;
  };
}

/** Name of a conversation: its problem, or the general one. */
function threadName(thread: ChatThreadRef, lang: Language): string {
  if (!thread.problem) return lang === 'zh' ? '通用对话' : 'General';
  return `#${thread.problem.frontendId}${thread.problem.title ? ` ${thread.problem.title}` : ''}`;
}

/** How long ago a conversation was last used, to the coarsest unit that still tells them apart. */
function lastUsed(usedAt: number, lang: Language, now = Date.now()): string {
  const zh = lang === 'zh';
  const minutes = Math.floor((now - usedAt) / 60_000);
  if (minutes < 1) return zh ? '刚刚' : 'just now';
  if (minutes < 60) return zh ? `${minutes} 分钟前` : `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return zh ? `${hours} 小时前` : `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return zh ? `${days} 天前` : `${days} d ago`;
}

/** Why a confirmation, or the undo of an applied change, was refused, in terms of what to do next. */
function changeError(error: { code: string; message: string }, lang: Language, undoing: boolean): string {
  const zh = lang === 'zh';
  if (error.code === 'CHAT_HISTORY_SAVE_FAILED') {
    return zh ? '无法保存本次确认。请在对话历史可用后重试。' : 'Could not save the confirmation. Try again when conversation history is available.';
  }
  if (error.code === 'NOTE_CHANGED') {
    return zh ? '笔记在 AI 读取之后有了改动。请让它重新准备这次修改。' : 'The note changed after the AI read it. Ask it to prepare the change again.';
  }
  if (error.code === 'CHAT_UNDO_STALE') {
    return zh
      ? '这项数据在保存之后又有改动，所以没有自动撤销。仍想改回去的话，请到对应页面手动处理。'
      : 'This data changed after it was saved, so it was not undone. To change it back, edit it where it lives.';
  }
  return localizeApiError(new ApiError(0, error.code, error.message), lang, undoing
    ? (zh ? '没有撤销成功，这项改动仍然有效。' : 'The undo did not go through. The change is still in place.')
    : (zh ? '这次改动没有保存，数据没有变化。' : 'The change was not saved. Nothing changed.'));
}

/** The values of a proposal the user may adjust before confirming it. */
function ChangeForm({ change, draft, lang, onChange }: {
  change: ChatChange; draft: ChangeDraft; lang: Language; onChange: (draft: ChangeDraft) => void;
}) {
  const zh = lang === 'zh';
  if (draft.kind === 'note') {
    return (
      <textarea className="chat-change-text" rows={7} value={draft.content} maxLength={50_000}
        aria-label={zh ? '将写入的内容' : 'Text to be written'}
        onChange={event => onChange({ kind: 'note', content: event.target.value })} />
    );
  }
  const set = (index: number, patch: Partial<AttemptDraft>) =>
    onChange({ kind: 'practices', attempts: draft.attempts.map((attempt, at) => at === index ? { ...attempt, ...patch } : attempt) });
  return (
    <div className="chat-change-attempts">
      {draft.attempts.map((attempt, index) => {
        const name = `#${attempt.frontendId}${change.labels.problems[attempt.frontendId] ? ` ${change.labels.problems[attempt.frontendId]}` : ''}`;
        return (
          <div key={index} className="chat-change-attempt" role="group" aria-label={name}>
            <span className="chat-change-attempt-name">{name}</span>
            <select value={attempt.outcome} aria-label={zh ? '结果' : 'Result'}
              onChange={event => set(index, { outcome: event.target.value as AttemptDraft['outcome'] })}>
              <option value="independent">{zh ? '独立完成' : 'Solved independently'}</option>
              <option value="assisted">{zh ? '借助提示或题解完成' : 'Solved with help'}</option>
              <option value="unsolved">{zh ? '未解出' : 'Not solved'}</option>
            </select>
            <label className="chat-change-minutes">
              <input type="number" inputMode="numeric" min={1} max={1440} step={1} value={attempt.minutes}
                aria-label={zh ? '用时（分钟）' : 'Duration in minutes'}
                onChange={event => set(index, { minutes: event.target.value })} />
              <span aria-hidden="true">{zh ? '分钟' : 'min'}</span>
            </label>
          </div>
        );
      })}
    </div>
  );
}

/** One proposed change: what it will do, and the buttons that decide it. */
function ChangeCard({ change, lang, onConfirm, onDismiss, onUndo }: {
  change: ChatChange; lang: Language; onConfirm: (args?: Record<string, unknown>) => void; onDismiss: () => void; onUndo: () => void;
}) {
  const zh = lang === 'zh';
  const { timezone } = useWorkspace();
  const view = describeChange(change, lang, timezone);
  const applying = change.state === 'applying';
  const decided = isDecided(change);
  // A change built on an older note fails the same way every time; only a new proposal helps.
  const retryable = change.error?.code !== 'NOTE_CHANGED';
  const open = change.state === 'pending' || (change.state === 'failed' && retryable);
  /** The adjusted values while the user is editing; `null` shows the proposal as it stands. */
  const [draft, setDraft] = useState<ChangeDraft | null>(null);
  const editing = open && draft !== null;
  const edited = editing ? applyDraft(change, draft) : null;
  const startEditing = open ? draftOf(change) : null;
  return (
    <section className="chat-change" data-state={change.state} aria-label={view.title}>
      <h3>{view.title}</h3>
      {/* The practice form names each attempt itself; a note keeps saying where its text goes. */}
      {(!editing || draft.kind === 'note') && (
        <ul>
          {view.lines.map((line, index) => <li key={index}>{line}</li>)}
        </ul>
      )}
      {editing ? <ChangeForm change={change} draft={draft} lang={lang} onChange={setDraft} /> : (
        <>
          {view.body && !decided && (
            <div className="notes-preview-pane chat-answer chat-change-body" tabIndex={0} aria-label={zh ? '将写入的内容' : 'Text to be written'}>
              <RenderedMarkdown content={view.body} lang={lang} />
            </div>
          )}
        </>
      )}
      {change.error && !change.undoOutcomeUnknown && (change.state === 'failed' || change.state === 'applied') && (
        <p className="chat-change-error" role="alert">{changeError(change.error, lang, change.state === 'applied')}</p>
      )}
      {change.state === 'unconfirmed' ? (
        <div className="chat-change-actions">
          <p role="status">{canReconcilePractice(change)
            ? (zh ? '未收到保存回执。可使用原操作编号重试这次记录。' : 'No save receipt arrived. Retry this record with its original operation ID.')
            : (zh ? '未收到保存回执。请在对应页面核对这项改动。' : 'No save receipt arrived. Check this change in the tracker.')}</p>
          {canReconcilePractice(change) && <button type="button" className="btn btn-primary btn-sm" onClick={() => onConfirm()}>
            {zh ? '重试原记录' : 'Retry original record'}
          </button>}
        </div>
      ) : decided ? (
        <div className="chat-change-status">
          <p role="status">
            {change.state === 'applied' && !change.undoOutcomeUnknown && <Check size={14} aria-hidden="true" />}
            {change.state === 'applied' ? (change.undoOutcomeUnknown
              ? (zh ? '未收到撤销回执。请在对应页面核对当前数据。' : 'No undo receipt arrived. Check the current data in the tracker.')
              : view.done)
              : change.state === 'undoing' ? (zh ? '正在撤销…' : 'Undoing…')
              : change.state === 'undone' ? (zh ? '已撤销，数据恢复到了改动之前' : 'Undone. The data is as it was before.')
              : (zh ? '已取消，没有改动' : 'Dismissed, nothing changed')}
          </p>
          {change.state === 'applied' && change.undo && (
            <button type="button" className="text-link" onClick={onUndo}>
              {change.undoOutcomeUnknown ? (zh ? '重试原撤销操作' : 'Retry original undo') : (zh ? '撤销' : 'Undo')}
            </button>
          )}
        </div>
      ) : editing ? (
        <div className="chat-change-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={!edited}
            onClick={() => { if (edited) { setDraft(null); onConfirm(edited); } }}>{view.confirm}</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDraft(null)}>{zh ? '放弃修改' : 'Discard edits'}</button>
        </div>
      ) : (
        <div className="chat-change-actions">
          {(change.state !== 'failed' || retryable) && (
            <button type="button" className="btn btn-primary btn-sm" disabled={applying} onClick={() => onConfirm()}>
              {applying ? (zh ? '正在保存…' : 'Saving…') : change.state === 'failed' ? (zh ? '再试一次' : 'Try again') : view.confirm}
            </button>
          )}
          {startEditing && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDraft(startEditing)}>{zh ? '修改' : 'Edit'}</button>}
          <button type="button" className="btn btn-ghost btn-sm" disabled={applying} onClick={onDismiss}>{zh ? '不用了' : 'Dismiss'}</button>
        </div>
      )}
    </section>
  );
}

/**
 * One question. A typed question can be copied, and the last one edited and asked again; a preset
 * shows its short label and has neither, because its text was never the user's own.
 *
 * @param onEdit Present on the question {@link editableQuestion} offers.
 */
function Question({ entry, lang, editing, onEdit }: { entry: ChatEntry; lang: Language; editing: boolean; onEdit?: () => void }) {
  const zh = lang === 'zh';
  const label = presetLabel(entry, lang);
  return (
    <div className="chat-entry chat-entry-user" data-editing={editing ? true : undefined}>
      {!label && (
        <div className="chat-question-actions">
          <CopyButton text={() => entry.content} label={zh ? '复制提问' : 'Copy question'} copiedLabel={zh ? '已复制' : 'Copied'} />
          {onEdit && <IconButton icon={Pencil} size={14} label={zh ? '编辑并重新提问' : 'Edit and ask again'} onClick={onEdit} />}
        </div>
      )}
      <div className="chat-bubble">
        {label ? (
          <details className="chat-preset">
            <summary aria-label={zh ? `${label}，查看完整提问` : `${label}, view full question`}>{label}</summary>
            <p>{entry.content}</p>
          </details>
        ) : <p>{entry.content}</p>}
      </div>
    </div>
  );
}

/** Whole seconds since the caller mounted, for waits long enough that a bare label looks stalled. */
function useElapsedSeconds(): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return seconds;
}

/** Seconds before a wait shows its length; a high reasoning effort can think for much longer. */
const ELAPSED_AFTER_SECONDS = 5;

/** What the answer is waiting on. The count is left out of the live region, which would otherwise announce every second. */
function Waiting({ label, lang, className = '' }: { label: string; lang: Language; className?: string }) {
  const seconds = useElapsedSeconds();
  return (
    <p className={`chat-thinking ${className}`} role="status">
      {label}
      {seconds >= ELAPSED_AFTER_SECONDS && <span className="chat-elapsed" aria-hidden="true">{lang === 'zh' ? `${seconds} 秒` : `${seconds}s`}</span>}
    </p>
  );
}

/** Who wrote a finished answer, read defensively because entries come back from storage. */
function answeredByLabel(by: ChatAnsweredBy | undefined, lang: Language): { text: string; title: string } | null {
  const zh = lang === 'zh';
  const raw = by as { provider?: unknown; model?: unknown; source?: unknown } | undefined;
  if (raw?.source === 'catalog' || raw?.source === 'tracker') {
    return {
      text: zh ? '本地查询' : 'Local lookup',
      title: zh ? '直接从本机的题库和记录得出，没有请求 AI 服务。' : 'Answered from your catalog and records on this device, without a request to an AI provider.',
    };
  }
  if (typeof raw?.model !== 'string' || !raw.model || typeof raw.provider !== 'string' || !(raw.provider in providerNames)) return null;
  const provider = providerNames[raw.provider as keyof typeof providerNames];
  const model = raw.model.replace(/^models\//, '');
  return { text: `${provider} · ${model}`, title: zh ? `由 ${provider} 的 ${model} 回答` : `Answered by ${model} from ${provider}` };
}

function AnswerSources({ context, tools, lang, onWorkspaceLink }: Pick<ChatEntry, 'context' | 'tools'> & {
  lang: Language; onWorkspaceLink: (link: WorkspaceLink) => void;
}) {
  const zh = lang === 'zh';
  const count = context?.recentAttemptCount;
  const problem = context?.problem;
  const source = (view: 'notes' | 'problems', label: string) => problem
    ? <WorkspaceAnchor href={problemWorkspaceHref(view, problem.frontendId)} route={{ view, targetId: problem.frontendId }}
        onNavigate={onWorkspaceLink}>{label}</WorkspaceAnchor>
    : label;
  const attached = [
    problem && source('problems', `#${problem.frontendId} ${problem.title}`),
    count === undefined ? null : (zh ? '练习概况' : 'Practice summary'),
    typeof count === 'number' && count > 0 ? (zh ? `最近 ${count} 次练习` : `Recent attempts (${count})`) : null,
    context?.savedNote === 'full' ? source('notes', zh ? '已保存的笔记' : 'Saved note') : null,
    context?.savedNote === 'excerpt' ? source('notes', zh ? '已保存的笔记（节选）' : 'Saved note excerpt') : null,
    context?.savedNote === 'headings' ? source('notes', zh ? '已保存笔记的小节标题' : 'Saved note headings') : null,
  ].filter(Boolean);
  if (!attached.length && !tools?.length) return null;
  const separator = zh ? '、' : ', ';
  return (
    <details className="chat-sources chat-entry-note">
      <summary>{zh ? '查看参考资料' : 'View sources'}</summary>
      {attached.length > 0 && <p>{zh ? '随提问附带 ' : 'Attached · '}{attached.map((item, index) =>
        <React.Fragment key={index}>{index > 0 && separator}{item}</React.Fragment>)}</p>}
      {!!tools?.length && <p>{zh ? '按需查询 ' : 'Lookups · '}{tools.map(name => toolLabel(name, lang)).join(separator)}</p>}
    </details>
  );
}

function WritePermission({ lang, dataAccess }: { lang: Language; dataAccess: boolean }) {
  const zh = lang === 'zh';
  const permission = useChatWritePermission();
  const disclosure = useRef<HTMLDetailsElement>(null);
  const summary = useRef<HTMLElement>(null);
  const labels: Record<ChatWritePermission, string> = {
    confirm: zh ? '写入前询问' : 'Ask before saving',
    full: zh ? '自动保存改动' : 'Save changes automatically',
  };
  const select = (next: ChatWritePermission) => {
    setChatWritePermission(next);
    if (disclosure.current) disclosure.current.open = false;
    summary.current?.focus();
  };

  return (
    <details className="chat-permissions" ref={disclosure} data-automatic={dataAccess && permission === 'full' ? true : undefined}>
      <summary ref={summary}>
        {dataAccess ? labels[permission] : (zh ? '新消息仅回答' : 'Answer only')}
        <ChevronDown size={14} aria-hidden="true" />
      </summary>
      {dataAccess ? (
        <div className="chat-permission-options" role="group" aria-label={zh ? '写入权限' : 'Write permissions'}>
          <p className="chat-entry-note">{zh ? '适用于本设备上的新消息。' : 'Applies to new messages on this device.'}</p>
          <button type="button" aria-pressed={permission === 'confirm'} onClick={() => select('confirm')}>
            <span><strong>{labels.confirm}</strong><small>{zh ? '先让你确认，再保存改动。' : 'Review proposed changes before they are saved.'}</small></span>
            {permission === 'confirm' && <Check size={14} aria-hidden="true" />}
          </button>
          <button type="button" aria-pressed={permission === 'full'} onClick={() => select('full')}>
            <span>
              <strong>{labels.full}</strong>
              <small>{zh ? 'AI 可直接保存练习记录、笔记、收藏和目标题单的改动。'
                : 'Let AI save changes to practice records, notes, favorites, and goal lists without asking.'}</small>
            </span>
            {permission === 'full' && <Check size={14} aria-hidden="true" />}
          </button>
        </div>
      ) : <p className="chat-entry-note">{zh ? '在 AI 设置中允许查阅数据后，可选择写入方式。' : 'Enable AI data access in Settings to choose how changes are saved.'}</p>}
    </details>
  );
}

function Answer({ entry, conversationLanguage, lang, isLast, busy, onRetry, onSaveNote, onOpenAiSettings, onWorkspaceLink, onConfirmChange, onDismissChange, onUndoChange }: {
  entry: ChatEntry; lang: Language; isLast: boolean; busy: boolean; onRetry: () => void; onOpenAiSettings: () => void;
  onSaveNote?: () => void;
  conversationLanguage?: Language;
  onWorkspaceLink: (link: WorkspaceLink) => void;
  onConfirmChange: (id: string, args?: Record<string, unknown>) => void; onDismissChange: (id: string) => void; onUndoChange: (id: string) => void;
}) {
  const zh = lang === 'zh';
  const changes = entry.changes ?? [];
  const settled = entry.state !== 'streaming';
  const canRetry = isLast && !busy && canRetryChatAnswer(entry);
  // Say what is being read instead of a bare "thinking", before any text and between paragraphs.
  const reading = entry.reading ? toolLabel(entry.reading, lang) : undefined;
  const readingLabel = reading && (zh ? `正在查看${reading}…` : `Reading ${reading}…`);
  const answeredBy = settled ? answeredByLabel(entry.answeredBy, lang) : null;
  return (
    <div className="chat-entry chat-entry-assistant">
      {entry.content
        ? <div className="notes-preview-pane chat-answer" data-streaming={!settled && !reading ? true : undefined}><RenderedMarkdown content={entry.content} lang={lang}
            conversationLanguage={conversationLanguage} problem={entry.context?.problem} copyCode colourCode onWorkspaceLink={onWorkspaceLink} /></div>
        // Keyed by what is awaited, so the count starts over when a lookup begins.
        : !settled && changes.length === 0 && <Waiting key={readingLabel ?? ''} label={readingLabel ?? (zh ? '正在思考…' : 'Thinking…')} lang={lang} />}
      {entry.content && !settled && readingLabel && <Waiting key={readingLabel} className="chat-reading" label={readingLabel} lang={lang} />}
      {changes.map(change => (
        <ChangeCard key={change.id} change={change} lang={lang}
          onConfirm={args => onConfirmChange(change.id, args)} onDismiss={() => onDismissChange(change.id)}
          onUndo={() => onUndoChange(change.id)} />
      ))}
      {entry.state === 'stopped' && (
        <p className="chat-entry-note">
          {zh ? '已停止。' : 'Stopped.'}
          {canRetry && <button type="button" className="text-link" onClick={onRetry}>{zh ? '重新回答' : 'Ask again'}</button>}
        </p>
      )}
      {entry.state === 'error' && entry.error && (
        SETTINGS_ERRORS.has(entry.error.code)
          ? <Feedback retry={{ label: zh ? '打开 AI 设置' : 'Open AI settings', run: onOpenAiSettings }}>
            {localizeApiError(new ApiError(0, entry.error.code, entry.error.message), lang)}
          </Feedback>
          : <Feedback retry={canRetry ? { label: zh ? '重试' : 'Try again', run: onRetry } : undefined}>
            {localizeApiError(new ApiError(0, entry.error.code, entry.error.message), lang)}
          </Feedback>
      )}
      {settled && entry.writeOutcomeUnknown && (
        <p className="chat-entry-note">{zh ? '部分改动可能已经保存。再次提问前，请先查看对应数据。'
          : 'A change may already have been saved. Check the tracker before asking again.'}</p>
      )}
      {entry.content && settled && (
        <div className="chat-entry-foot">
          <CopyButton text={() => entry.content} label={zh ? '复制回答' : 'Copy answer'} copiedLabel={zh ? '已复制' : 'Copied'} />
          {/* An answer with a change can carry the only receipt or undo for that write. */}
          {canRetry && entry.state === 'done' && changes.length === 0 && (
            <IconButton icon={RefreshCw} size={14} label={zh ? '重新回答' : 'Answer again'} onClick={onRetry} />
          )}
          {onSaveNote && <button type="button" className="chat-action" onClick={onSaveNote}>
            <NotebookPen size={14} aria-hidden="true" />{zh ? '整理进笔记' : 'Save to my note'}
          </button>}
          {answeredBy && <span className="chat-answered-by" title={answeredBy.title}>{answeredBy.text}</span>}
        </div>
      )}
      {settled && (entry.content || changes.length > 0) && <AnswerSources context={entry.context} tools={entry.tools} lang={lang} onWorkspaceLink={onWorkspaceLink} />}
    </div>
  );
}

export function ChatPanel({
  id, lang, chat, pending, onPendingHandled, shortcut, onClose, onOpenAiSettings, onWorkspaceLink, floating, practiceNote,
}: ChatPanelProps) {
  const zh = lang === 'zh';
  const dataAccess = useChatDataAccess();
  const problem = chat.current.problem ?? null;
  const switcher = useActionPopover({ align: 'end' });
  const modelPicker = useActionPopover({ align: 'end', side: 'top' });
  const closeModelPicker = modelPicker.close;
  useLayoutEffect(() => { closeModelPicker(); }, [chat.current.key, closeModelPicker]);
  const { revision } = useWorkspace();
  const [connection, setConnection] = useState<ChatStatus | 'failed' | null>(null);
  const status = connection === 'failed' ? null : connection;
  /** Bumped to read the provider again; see the status effect below. */
  const [statusCheck, setStatusCheck] = useState(0);
  const panel = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const focusAfterSelection = useRef(false);
  const log = useRef<HTMLDivElement>(null);
  const historyRows = useRef(new Map<string, HTMLButtonElement>());
  const undoDeletion = useRef<HTMLButtonElement>(null);
  const historyFocus = useRef<{ key?: string } | null>(null);
  const lostUndoFocus = useRef(false);
  const attachUndoDeletion = useCallback((button: HTMLButtonElement | null) => {
    if (!button && document.activeElement === undoDeletion.current) lostUndoFocus.current = true;
    undoDeletion.current = button;
  }, []);
  /**
   * What the log does as text arrives. `latest` keeps the newest text in view. `question` follows
   * only until the question just asked reaches the top, so a long answer can be read from its
   * start while it is still being written. `free` leaves the reader where they scrolled.
   */
  const follow = useRef<'latest' | 'question' | 'free'>('latest');
  /** The position this panel last scrolled the log to, to tell its own scrolling from the reader's. */
  const scripted = useRef<number | null>(null);
  /** The newest text is in view; otherwise a button offers the way back to it. */
  const [atLatest, setAtLatest] = useState(true);
  /** The edit belongs to this panel. Closing it leaves the controller's per-thread draft intact. */
  const [editing, setEditing] = useState<{ id: string; key: string; text: string } | null>(null);
  const waitingQuestion = useRef<{ key: string; text: string } | null>(null);
  /**
   * The command list. `forced` is the button opening it over any draft; `dismissed` is the draft
   * it was closed on with Esc, so it stays closed until the text changes.
   */
  const [commandMenu, setCommandMenu] = useState<{ forced: boolean; dismissed: string | null; active: number }>({ forced: false, dismissed: null, active: 0 });
  const commandListId = useId();
  /** A short confirmation shown above the conversation, such as a finished copy. */
  const [notice, setNotice] = useState<string | null>(null);
  const [historyQuery, setHistoryQuery] = useState('');

  // The panel stays open while Settings are used, so the provider it names is read again after a
  // saved change (which bumps the workspace revision), when the window regains focus, and when an
  // answer was refused because the provider changed.
  useEffect(() => {
    let current = true;
    api.getChatStatus().then(value => { if (current) setConnection(value); },
      () => { if (current) setConnection('failed'); });
    return () => { current = false; };
  }, [revision, statusCheck]);
  useEffect(() => {
    const refresh = () => setStatusCheck(count => count + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const refused = chat.entries.at(-1)?.error?.code === 'CHAT_PROVIDER_CHANGED' ? chat.entries.at(-1)!.id : null;
  useEffect(() => { if (refused) setStatusCheck(count => count + 1); }, [refused]);
  const { ready: providerReady, provider, selection, unavailableModel } = conversationRecipient(status, chat.selectionOf(chat.current.key));
  const ready = providerReady && chat.historyStatus === 'ready';
  const canSubmit = providerReady && chat.historyStatus !== 'failed';
  const editable = ready && !chat.busy ? editableQuestion(chat.entries) : null;
  const editingId = editing && editing.key === chat.current.key && editable?.id === editing.id ? editing.id : null;
  const draft = editingId ? editing!.text : chat.draft;
  const setDraft = (text: string) => {
    if (editingId) setEditing({ ...editing!, text });
    else chat.setDraft(text);
  };
  useLayoutEffect(() => {
    if (!focusAfterSelection.current) return;
    focusAfterSelection.current = false;
    input.current?.focus();
  }, [selection]);
  const frontendId = problem?.frontendId;
  const empty = chat.entries.length === 0;
  const practice = useAsyncResource(async signal => {
    const { total } = await api.getPracticeRecords({ questionFrontendId: frontendId, limit: 1, status: 'active' }, { signal });
    return { frontendId, revision, available: total > 0 };
  }, [frontendId, revision], ready && Boolean(frontendId));
  const hasPractice = !practice.loading && !practice.error && practice.data?.frontendId === frontendId
    && practice.data?.revision === revision && practice.data.available;
  // The field is disabled until the provider status arrives, so the panel takes focus first; that
  // keeps Esc working from the moment it opens. The field takes over unless focus has moved on.
  useEffect(() => { if (document.activeElement?.getAttribute('role') !== 'tab') panel.current?.focus(); }, []);
  useEffect(() => {
    if (ready && document.activeElement === panel.current) input.current?.focus();
  }, [ready]);
  // Another conversation opens at its latest turn, whatever the scroll position was before.
  useLayoutEffect(() => { follow.current = 'latest'; }, [chat.current.key]);
  // After every render, not only when turns change: the log also grows or shrinks when the field
  // gains a line, the follow-ups appear, the provider status arrives or the panel is resized.
  useLayoutEffect(() => {
    const node = log.current;
    if (!node) return;
    const end = node.scrollHeight - node.clientHeight;
    let target: number | null = follow.current === 'latest' ? end : null;
    if (follow.current === 'question') {
      const question = Array.from(node.querySelectorAll<HTMLElement>('.chat-entry-user')).at(-1);
      // Measured from the log's content box, so it holds whatever the log's offset parent is.
      const top = question ? question.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop - 12 : end;
      target = Math.min(end, Math.max(0, top));
    }
    if (target !== null && Math.abs(node.scrollTop - target) > 1) {
      scripted.current = target;
      node.scrollTop = target;
    }
    setAtLatest(end - node.scrollTop < LATEST_SLACK_PX);
  });
  const showLatest = () => {
    const node = log.current;
    if (!node) return;
    follow.current = 'latest';
    scripted.current = node.scrollHeight - node.clientHeight;
    node.scrollTop = scripted.current;
    setAtLatest(true);
    focusComposer();
  };
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, 148)}px`;
  }, [draft]);

  // The edit ends when its question is no longer the one that can be replaced: another
  // conversation is shown, the conversation was cleared, or an answer started some other way.
  useEffect(() => { if (editing && !editingId) setEditing(null); }, [editing, editingId]);
  const startEditing = (entry: ChatEntry) => {
    setEditing({ id: entry.id, key: chat.current.key, text: entry.content });
    input.current?.focus();
    // The question being replaced stays in sight while its text is edited below.
    follow.current = 'free';
    Array.from(log.current?.querySelectorAll<HTMLElement>('.chat-entry-user') ?? []).at(-1)?.scrollIntoView?.({ block: 'nearest' });
  };
  const cancelEditing = () => {
    if (!editing) return;
    setEditing(null);
    input.current?.focus();
  };

  const ask = (text: string) => {
    if (!canSubmit || chat.busy || !text.trim()) return;
    if (chat.historyStatus === 'loading') {
      waitingQuestion.current = { key: chat.current.key, text };
      return;
    }
    follow.current = 'question';
    if (editingId) {
      chat.edit(text, { provider, selection });
      setEditing(null);
    } else {
      chat.send(text, { provider, selection });
      setDraft('');
    }
    // A suggestion button disappears once the conversation starts; keep the keyboard in the field.
    input.current?.focus();
  };
  // Honor a send pressed during a successful initial read. A failed read, another draft,
  // closing the panel or changing conversations cancels it before a later retry.
  useEffect(() => {
    const waiting = waitingQuestion.current;
    if (!waiting) return;
    if (waiting.key !== chat.current.key || waiting.text !== chat.draft || chat.historyStatus === 'failed') {
      waitingQuestion.current = null;
    } else if (chat.historyStatus === 'ready') {
      waitingQuestion.current = null;
      if (ready) ask(waiting.text);
    }
  }, [chat.current.key, chat.draft, chat.historyStatus, ready]);
  /**
   * Send a preset about a problem, by default this conversation's; hints climb one rung per
   * request. A preset about another problem goes to that problem's conversation.
   */
  const runAction = (action: ChatAction, about: ChatProblemRef | null = problem) => {
    if (!about) return;
    const thread = problemThread(about);
    const recipient = conversationRecipient(status, chat.selectionOf(thread.key));
    if (!recipient.ready || chat.historyStatus !== 'ready') return;
    const shown = thread.key === chat.current.key;
    if (shown && chat.busy) return;
    const target = shown && chat.current.problem ? chat.current.problem : about;
    const options = { provider: recipient.provider, selection: recipient.selection, thread: shown ? chat.current : thread };
    if (action.kind === 'hint') {
      const level = nextHintLevel(shown ? chat.entries : chat.entriesOf(thread.key), target.frontendId);
      if (!hintLabel(level, lang)) return;
      chat.send(hintPrompt(level, lang, target), { ...options, hint: { frontendId: target.frontendId, level } });
    } else if (action.kind === 'review') {
      chat.send(reviewPrompt(lang, target, action.attempt), { ...options, preset: action.kind });
    } else if (action.kind === 'session-note') {
      chat.send(action.prompt, { ...options, preset: 'session-note' });
    } else {
      const prompts = { similar: similarPrompt, 'save-note': saveNotePrompt, example: examplePrompt, complexity: complexityPrompt, quiz: quizPrompt };
      chat.send(prompts[action.kind](lang, target), { ...options, preset: action.kind });
    }
    if (shown) follow.current = 'question';
    input.current?.focus();
  };
  useEffect(() => {
    if (!pending || !status || chat.historyStatus === 'loading') return;
    onPendingHandled();
    // The problem it was asked about, even if another one's conversation is shown by now.
    runAction(pending.action, pending.problem);
  }, [pending, status, chat.historyStatus]);

  const providerName = provider ? providerNames[provider] : '';
  const nextHint = problem ? hintLabel(nextHintLevel(chat.entries, problem.frontendId), lang) : null;
  const title = threadName(chat.current, lang);
  const general = chat.threads.find(thread => thread.key === GENERAL_THREAD.key);
  const listed = [
    ...(general ? [general] : []),
    ...chat.threads.filter(thread => thread.key !== GENERAL_THREAD.key),
  ];
  const draftOnly = empty && Boolean(chat.draft);
  const historyThreads = draftOnly ? [chat.current, ...listed] : listed;
  const historyRowsShown = historyThreads.map(thread => {
    const question = chat.entriesOf(thread.key).findLast(entry => entry.role === 'user');
    return { thread, name: threadName(thread, lang), preview: question ? (presetLabel(question, lang) ?? question.content) : undefined };
  }).filter(({ name, preview }) => `${name}\n${preview ?? ''}`.toLowerCase().includes(historyQuery.trim().toLowerCase()));
  const todayQuestion = zh ? '今天的计划里，我应该先做哪道题？' : "Which problem in today's plan should I start with?";
  const weakQuestion = zh ? '我最近哪类题最薄弱？接下来该怎么补？' : 'Which topics am I weakest at lately, and how should I work on them?';
  const weekQuestion = zh ? '我这周练得怎么样？接下来应该重点练什么？' : 'How did my practice go this week, and what should I focus on next?';
  const cannotSend = !ready || chat.busy;
  const presetName = (preset: NonNullable<ChatEntry['preset']>) => presetLabel({ preset }, lang)!;
  /** Presets about the conversation's problem, as the starters, follow-ups and commands offer them. */
  const problemActions = {
    hint: { id: 'hint', label: nextHint ?? '', keywords: 'hint clue 提示 线索', icon: Lightbulb, run: () => runAction({ kind: 'hint' }) },
    review: { id: 'review', label: presetName('review'), keywords: 'review retro 复盘 回顾', icon: ClipboardCheck, run: () => runAction({ kind: 'review' }) },
    similar: { id: 'similar', label: presetName('similar'), keywords: 'similar related 相似 类似', icon: Shapes, run: () => runAction({ kind: 'similar' }) },
    example: { id: 'example', label: presetName('example'), keywords: 'example trace walk 例子 演示', icon: ListOrdered, run: () => runAction({ kind: 'example' }) },
    complexity: { id: 'complexity', label: presetName('complexity'), keywords: 'complexity big-o time space 复杂度', icon: Timer, run: () => runAction({ kind: 'complexity' }) },
    quiz: { id: 'quiz', label: presetName('quiz'), keywords: 'quiz test recall 考 测验 自测', icon: GraduationCap, run: () => runAction({ kind: 'quiz' }) },
  } satisfies Record<string, ChatCommand>;
  /** Questions about the whole tracker; each takes a lookup. */
  const trackerQuestions: ChatCommand[] = [
    { id: 'today', label: zh ? '今天先做哪道题' : 'Where to start today', text: todayQuestion, keywords: 'today plan 今天 计划', icon: CalendarCheck, run: () => ask(todayQuestion) },
    { id: 'weak', label: zh ? '我的薄弱题型' : 'My weakest topics', text: weakQuestion, keywords: 'weak topics 薄弱 弱项', icon: Target, run: () => ask(weakQuestion) },
    { id: 'week', label: zh ? '本周练习小结' : 'This week in review', text: weekQuestion, keywords: 'week summary 本周 总结', icon: ChartNoAxesColumn, run: () => ask(weekQuestion) },
  ];
  // Questions that take a lookup are offered only while data access provides one.
  const starters: ChatCommand[] = problem
    ? [
      problemActions.hint,
      ...(hasPractice ? [problemActions.review] : []),
      ...(dataAccess ? [problemActions.similar] : []),
      problemActions.quiz,
    ]
    : dataAccess ? trackerQuestions : [];
  // After an answer: the next rung first, then ways to go deeper that the last question did not just use.
  const lastPreset = chat.entries.findLast(entry => entry.role === 'user')?.preset;
  const followUps: ChatCommand[] = problem && !empty
    ? [
      ...(nextHint ? [problemActions.hint] : []),
      ...[problemActions.example, problemActions.quiz, problemActions.complexity].filter(action => action.id !== lastPreset),
    ].slice(0, 3)
    : [];
  const focusComposer = () => (ready ? input.current : panel.current)?.focus();

  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(noticeTimer.current), []);
  const flash = (text: string) => {
    setNotice(text);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), NOTICE_MS);
  };
  const copyConversation = () => {
    const failed = () => flash(zh ? '没有复制成功：浏览器未允许访问剪贴板。' : 'Not copied: the browser did not allow clipboard access.');
    if (!navigator.clipboard) failed();
    else void navigator.clipboard.writeText(conversationMarkdown(chat.entries, lang, title))
      .then(() => flash(zh ? '已复制整段对话（Markdown）' : 'Conversation copied as Markdown'), failed);
  };
  const commands: ChatCommand[] = [
    ...(problem
      ? [
        ...(nextHint ? [problemActions.hint] : []),
        problemActions.example, problemActions.complexity, problemActions.quiz,
        ...(dataAccess && hasPractice ? [problemActions.review] : []),
        ...(dataAccess ? [problemActions.similar] : []),
      ]
      : dataAccess ? trackerQuestions : []).map(command => ({ ...command, disabled: cannotSend })),
    ...(empty ? [] : [
      { id: 'copy', label: zh ? '复制整段对话' : 'Copy conversation', keywords: 'copy export markdown 复制 导出', icon: ClipboardCopy, run: copyConversation },
      { id: 'clear', label: zh ? '清空这段对话' : 'Clear conversation', keywords: 'clear delete reset new 清空 删除 重置', icon: Eraser, run: () => chat.clear() },
    ]),
  ];
  const typedCommand = commandQuery(draft);
  const commandFilter = typedCommand ?? (commandMenu.forced ? '' : null);
  const shownCommands = commandFilter !== null && commandMenu.dismissed !== draft ? matchCommands(commands, commandFilter) : [];
  const activeCommand = Math.min(commandMenu.active, shownCommands.length - 1);
  const closedCommandMenu = { forced: false, dismissed: null, active: 0 };
  const activeCommandId = shownCommands.length ? `${commandListId}-${shownCommands[activeCommand].id}` : undefined;
  useEffect(() => {
    if (activeCommandId) document.getElementById(activeCommandId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeCommandId]);
  const runCommand = (command: ChatCommand) => {
    if (command.disabled) return;
    // The typed command is spent; a draft the list was opened over stays for later.
    if (typedCommand !== null) setDraft('');
    setCommandMenu(closedCommandMenu);
    command.run();
    input.current?.focus();
  };
  const openConversation = (thread: ChatThreadRef) => {
    switcher.close();
    chat.select(thread);
    focusComposer();
  };
  useLayoutEffect(() => {
    const next = historyFocus.current;
    const undoLostFocus = lostUndoFocus.current;
    historyFocus.current = null;
    lostUndoFocus.current = false;
    if ((!next && !undoLostFocus) || !switcher.open) return;
    const row = next?.key ? historyRows.current.get(next.key) : undefined;
    (row ?? undoDeletion.current ?? switcher.triggerProps.ref.current)?.focus();
  }, [chat.cleared, switcher.open, switcher.triggerProps.ref]);

  const clearConversation = (key: string, index: number) => {
    historyFocus.current = { key: (historyRowsShown[index + 1] ?? historyRowsShown[index - 1])?.thread.key };
    chat.clear(key);
  };
  // A search belongs to one opening of the list.
  useEffect(() => { if (!switcher.open) setHistoryQuery(''); }, [switcher.open]);
  const undoClear = () => {
    if (switcher.open) historyFocus.current = { key: chat.cleared?.key };
    else focusComposer();
    chat.undoClear();
  };
  const deletionFeedback = (
    <div className="chat-clear-feedback" data-visible={chat.cleared ? 'true' : undefined}>
      <p role="status">{chat.cleared
        ? (zh ? `已删除对话「${threadName(chat.cleared, lang)}」` : `Deleted conversation “${threadName(chat.cleared, lang)}”`)
        : null}</p>
      {chat.cleared && (
        <button ref={attachUndoDeletion} type="button" className="text-link" onClick={undoClear}>
          {zh ? '撤销删除' : 'Undo deletion'}
        </button>
      )}
    </div>
  );

  const last = chat.entries.at(-1);
  const isSessionDraft = chat.entries.at(-2)?.preset === 'session-note';
  const noteChanges = last?.changes?.filter(change => change.name === 'tracker_patch_note' && change.args.frontendId === frontendId) ?? [];
  // Carry the user's language forward through ID-only questions, including conversations reopened from storage.
  let conversationLanguage: Language | undefined;
  return (
    <aside
      id={id}
      ref={panel}
      tabIndex={-1}
      className={'chat-panel' + (floating?.dragging ? ' is-dragging' : '')}
      data-side={floating?.side}
      data-size={floating?.large ? 'large' : undefined}
      style={floating?.position}
      aria-label={zh ? 'AI 对话' : 'AI chat'}
      onKeyDown={event => {
        // Esc closes the conversation list first when that is open.
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && !switcher.open && !modelPicker.open) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      {floating && <header
        className="chat-header"
        title={floating ? (zh ? '拖动以移动' : 'Drag to move') : undefined}
        onPointerDown={event => { if (!(event.target as Element).closest('button, .chat-thread-menu')) floating?.onDragStart(event); }}
        // Grabbing the header must not take focus from the text field, or Esc would stop closing the panel.
        onMouseDown={event => { if (!(event.target as Element).closest('button, .chat-thread-menu')) event.preventDefault(); }}
      >
        <div className="chat-heading">
          <h2 title={title}>{title}</h2>
        </div>
        {floating && <button type="button" className="chat-thread-button" {...switcher.triggerProps}>
          <History size={15} aria-hidden="true" />{zh ? '历史记录' : 'History'}
        </button>}
        {switcher.rendered && (
          <div {...switcher.panelProps} className="notes-dropdown-menu chat-thread-menu" role="group" aria-label={zh ? '对话历史' : 'Conversation history'}>
            {!listed.length && !draftOnly && <p className="chat-history-empty">{zh ? '暂无历史对话' : 'No conversation history yet'}</p>}
            {!general && problem && (
              <button type="button" className="notes-dropdown-item" onClick={() => openConversation(GENERAL_THREAD)}>
                {zh ? '开始通用对话' : 'Start a general conversation'}
              </button>
            )}
            {switcher.open && deletionFeedback}
            {historyThreads.length >= HISTORY_SEARCH_FROM && (
              <input type="search" className="chat-history-search" value={historyQuery} onChange={event => setHistoryQuery(event.target.value)}
                placeholder={zh ? '搜索题号、题名或提问' : 'Search by number, title or question'}
                aria-label={zh ? '搜索对话' : 'Search conversations'} />
            )}
            {historyThreads.length > 0 && !historyRowsShown.length && (
              <p className="chat-history-empty" role="status">{zh ? `没有匹配「${historyQuery.trim()}」的对话` : `No conversation matches “${historyQuery.trim()}”`}</p>
            )}
            {historyRowsShown.map(({ thread, name, preview }, index) => {
              const stored = chat.threads.find(candidate => candidate.key === thread.key);
              return (
                <div key={thread.key} className="chat-thread-row">
                  <button type="button" className="notes-dropdown-item" aria-current={thread.key === chat.current.key ? 'true' : undefined}
                    ref={node => {
                      if (node) historyRows.current.set(thread.key, node);
                      else historyRows.current.delete(thread.key);
                    }}
                    onClick={() => openConversation(thread)}>
                    <span className="chat-thread-summary">
                      <span className="chat-thread-name">{name}</span>
                      {preview && <span className="chat-thread-preview">{preview.slice(0, 120)}</span>}
                      {!stored && <span className="chat-thread-preview">{zh ? '未发送的草稿' : 'Unsent draft'}</span>}
                    </span>
                    {stored && <span className="chat-thread-time">{stored.busy ? (zh ? '回答中' : 'answering') : lastUsed(stored.usedAt, lang)}</span>}
                  </button>
                  <button type="button" className="chat-thread-delete"
                    aria-label={zh ? `删除对话：${name}` : `Delete conversation: ${name}`}
                    onClick={() => clearConversation(thread.key, index)}>
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
            <p className="chat-history-note">{zh
              ? '对话保存在本设备的数据库中，随本地备份保留；迁移文件和设备同步不包含对话。'
              : 'Conversations are stored in this device\'s database and kept in its local backups. Migration files and device sync do not include them.'}</p>
          </div>
        )}
        {floating && <IconButton icon={floating.large ? Minimize2 : Maximize2} label={floating.large ? (zh ? '还原面板大小' : 'Restore panel size') : (zh ? '放大面板' : 'Enlarge panel')}
          onClick={floating.onToggleSize} tooltipSide="bottom" />}
        <IconButton icon={X} label={zh ? '关闭' : 'Close'} shortcut={shortcut} onClick={onClose} tooltipSide="bottom" />
      </header>}

      {!switcher.open && deletionFeedback}
      <p className="chat-notice" role="status" data-visible={notice ? 'true' : undefined}>{notice}</p>
      <div className="chat-body">
      <div
        ref={log}
        className="chat-log"
        role="log"
        aria-label={zh ? '对话内容' : 'Conversation'}
        tabIndex={0}
        onScroll={event => {
          const node = event.currentTarget;
          const near = node.scrollHeight - node.clientHeight - node.scrollTop < LATEST_SLACK_PX;
          setAtLatest(near);
          // A scroll this panel made says nothing about where the reader wants to be.
          const own = scripted.current;
          if (own !== null && Math.abs(node.scrollTop - own) <= 2) return;
          if (!near) follow.current = 'free';
          // Reading along at the end of a long answer; the end of a short one is where the question mode already rests.
          else if (follow.current !== 'question' || own === null || node.scrollTop > own) follow.current = 'latest';
        }}
      >
        {connection === 'failed' ? (
          <Feedback retry={{
            label: zh ? '重试连接' : 'Retry connection',
            run: () => { panel.current?.focus(); setConnection(null); setStatusCheck(count => count + 1); },
          }}>
            {zh ? '暂时无法读取 AI 连接状态。' : 'Could not check the AI connection.'}
          </Feedback>
        ) : connection === null ? (
          <p className="chat-thinking" role="status">{zh ? '正在检查 AI 连接…' : 'Checking the AI connection…'}</p>
        ) : !providerReady && (
          <div className="chat-empty">
            <p>{unavailableModel
              ? (zh ? '当前连接已不支持此模型。请在输入框下方选择其他模型。' : 'This connection no longer supports the selected model. Choose another below the input.')
              : status?.providers?.some(item => item.configured)
              ? (zh ? `${providerName} 尚未连接。你可以在输入框下方选择已连接的模型。` : `${providerName} is not connected. Choose a connected model below the input.`)
              : (zh ? '连接一个 AI 服务后，就可以在这里提问。' : 'Connect an AI provider to ask questions here.')}</p>
            <button type="button" className="btn btn-secondary" onClick={onOpenAiSettings}>{zh ? '打开 AI 设置' : 'Open AI settings'}</button>
          </div>
        )}
        {chat.historySaveFailed && (
          <Feedback retry={{ label: zh ? '重试保存对话' : 'Retry saving history', run: chat.retrySavingHistory }}>
            {zh ? '部分对话改动尚未保存。请在关闭应用前重试。' : 'Some conversation changes could not be saved. Retry before closing the app.'}
          </Feedback>
        )}
        {chat.historyStatus === 'failed' && (
          <Feedback retry={{ label: zh ? '重新读取对话' : 'Retry loading history', run: chat.retryHistory }}>
            {zh ? '无法读取已保存的对话。请重新读取后再发送。' : 'Could not read your saved conversations. Reload history before sending.'}
          </Feedback>
        )}
        {chat.historyStatus === 'loading' && providerReady && <p role="status">{zh ? '正在读取对话…' : 'Loading conversations…'}</p>}
        {ready && empty && (
          <div className="chat-empty">
            <div className="chat-empty-intro">
              <h3>{problem ? (zh ? '问问这道题' : 'Ask about this problem') : (zh ? '问问你的练习' : 'Ask about your practice')}</h3>
              <p>{problem
                ? (zh ? '提示分三级给出：方向、关键观察、伪代码，之后才是完整解法。' : 'Hints come in three steps: a direction, the key observation, then pseudocode. The full solution comes after.')
                : dataAccess
                  ? (zh ? '回答可以参考今日计划、练习记录和笔记。' : "Answers can draw on today's plan, your practice records and your notes.")
                  : (zh ? '按需查阅已关闭，回答只依据这段对话。' : 'Lookups are off, so answers use this conversation alone.')}</p>
            </div>
            {starters.length > 0 && (
              <ul className="chat-suggestions">
                {starters.map(({ id, label, text, icon: Icon, run }) => (
                  <li key={id}>
                    <button type="button" onClick={run}><Icon size={15} aria-hidden="true" /><span>{text ?? label}</span></button>
                  </li>
                ))}
              </ul>
            )}
            <details className="chat-data-note chat-entry-note">
              <summary>{zh ? `发送给 ${providerName} 的数据` : `What goes to ${providerName}`}</summary>
              <p>
                {problem
                  ? (zh ? '三级提示按钮会发送提问、对话和题目资料。其他模型请求还可能附带近期练习和已保存的笔记。'
                    : 'Hint buttons send your question, conversation and problem details. Other model requests can also include recent attempts and your saved note.')
                  : (zh ? '每次发送本次提问及相关的近期对话。' : 'Each request includes your question and recent turns from this conversation.')}
              </p>
              {dataAccess && <p>{zh
                ? 'AI 会看到当前页面的名称，也可以按需查阅题库、练习记录和笔记。可在 AI 设置中关闭按需查阅。'
                : 'The AI sees the current page name and can look up and send data from your catalog, practice records and notes. You can turn off lookups in AI settings.'}</p>}
            </details>
            <p className="chat-empty-keys">{zh
              ? <>输入 <kbd className="shortcut-kbd">/</kbd> 使用快捷指令，<kbd className="shortcut-kbd">Shift</kbd> + <kbd className="shortcut-kbd">Enter</kbd> 换行。</>
              : <>Type <kbd className="shortcut-kbd">/</kbd> for commands. <kbd className="shortcut-kbd">Shift</kbd> + <kbd className="shortcut-kbd">Enter</kbd> adds a line.</>}</p>
          </div>
        )}
        {chat.entries.map((entry, index) => {
          if (entry.role === 'user') {
            conversationLanguage = chatLanguageHint(entry.content) ?? conversationLanguage;
            return <Question key={entry.id} entry={entry} lang={lang} editing={entry.id === editingId}
              onEdit={editable?.id === entry.id ? () => startEditing(entry) : undefined} />;
          }
          const isLast = index === chat.entries.length - 1;
          // The preset refers to the last answer, so put the action on that answer alone.
          const canSaveNote = !practiceNote && isLast && ready && !chat.busy && problem && dataAccess
            && entry.state === 'done' && entry.content.trim() && !entry.changes?.length;
          return <Answer key={entry.id} entry={entry} lang={lang} isLast={isLast} busy={chat.busy || !ready}
            conversationLanguage={conversationLanguage}
            onRetry={() => { follow.current = 'question'; chat.retry({ provider, selection }); }} onSaveNote={canSaveNote ? () => runAction({ kind: 'save-note' }) : undefined}
            onOpenAiSettings={onOpenAiSettings} onWorkspaceLink={onWorkspaceLink} onConfirmChange={chat.confirmChange}
            onDismissChange={chat.dismissChange} onUndoChange={chat.undoChange} />;
        })}
        {practiceNote?.available && ready && !chat.busy && last?.role === 'assistant' && last.state === 'done' && (
          <div className="practice-note-action">
            {!isSessionDraft ? <button type="button" className="chat-action" onClick={() => {
              const prompt = practiceNote.prompt();
              if (prompt) runAction({ kind: 'session-note', prompt });
            }}><NotebookPen size={14} />{practiceNote.fromHistory ? (zh ? '从历史对话生成笔记' : 'Draft note from chat history')
              : (zh ? '从本次对话生成笔记' : 'Draft note from this chat')}</button>
              : (practiceNote.insertedAnswer === last.id || noteChanges.some(change => change.state === 'applied')) ? <button className="text-link" onClick={practiceNote.view}>{zh ? '查看本题笔记' : 'View problem note'}</button>
              : !noteChanges.length && last.content.trim() && <button className="chat-action" onClick={() => practiceNote.addDraft(last.id, last.content)}>
                <NotebookPen size={14} />{zh ? '添加到笔记草稿' : 'Add to note draft'}</button>}
          </div>
        )}
      </div>
        {!atLatest && (
          <button type="button" className="chat-jump" aria-label={zh ? '回到最新内容' : 'Jump to latest'} title={zh ? '回到最新内容' : 'Jump to latest'}
            onClick={showLatest}>
            <ArrowDown size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      <form className="chat-composer" onSubmit={event => {
        event.preventDefault();
        // Send on a command being typed runs it, as Enter does.
        if (typedCommand !== null && shownCommands.length) runCommand(shownCommands[activeCommand]);
        else ask(draft);
      }}>
        {shownCommands.length > 0 && (
          <ul className="chat-commands" role="listbox" id={commandListId} aria-label={zh ? '快捷指令' : 'Commands'}>
            {shownCommands.map((command, index) => {
              const Icon = command.icon;
              return (
                <li key={command.id} id={`${commandListId}-${command.id}`} role="option" aria-selected={index === activeCommand}
                  aria-disabled={command.disabled ? true : undefined} title={command.label}
                  // The field keeps focus, so typing and the arrow keys go on working.
                  onMouseDown={event => event.preventDefault()}
                  onMouseEnter={() => setCommandMenu(menu => menu.active === index ? menu : { ...menu, active: index })}
                  onClick={() => runCommand(command)}>
                  <Icon size={15} aria-hidden="true" />
                  <span className="chat-command-label">{command.label}</span>
                  <span className="chat-command-id">/{command.id}</span>
                </li>
              );
            })}
          </ul>
        )}
        {editingId && (
          <div className="chat-editing">
            <Pencil size={13} aria-hidden="true" />
            <p role="status">{zh ? '正在编辑上一条提问，发送后会替换原来的回答。' : 'Editing your last question. Sending replaces its answer.'}</p>
            <button type="button" className="text-link" onClick={cancelEditing}>{zh ? '取消' : 'Cancel'}</button>
          </div>
        )}
        {followUps.length > 0 && !editingId && (
          <div className="chat-context">
            {followUps.map(({ id, label, icon: Icon, run }) => (
              <button key={id} type="button" className="chat-action" data-action={id} disabled={cannotSend} onClick={run}>
                <Icon size={14} aria-hidden="true" />{label}
              </button>
            ))}
          </div>
        )}
        <div className="chat-input-row">
          <button type="button" className="chat-commands-button" disabled={!ready || !commands.length}
            aria-label={zh ? '快捷指令' : 'Commands'} title={zh ? '快捷指令（输入 /）' : 'Commands (type /)'}
            aria-haspopup="listbox" aria-expanded={shownCommands.length > 0}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              setCommandMenu(shownCommands.length ? { forced: false, dismissed: draft, active: 0 } : { forced: true, dismissed: null, active: 0 });
              input.current?.focus();
            }}>
            <SquareSlash size={16} aria-hidden="true" />
          </button>
          <textarea
            ref={input}
            rows={1}
            value={draft}
            maxLength={CHAT_MAX_MESSAGE_CHARS}
            disabled={!providerReady}
            aria-label={zh ? '向 AI 提问' : 'Ask AI a question'}
            placeholder={zh ? '输入问题，Enter 发送' : 'Ask a question, Enter to send'}
            aria-autocomplete="list"
            aria-controls={shownCommands.length ? commandListId : undefined}
            aria-activedescendant={activeCommandId}
            onChange={event => {
              setDraft(event.target.value);
              setCommandMenu(menu => menu.forced || menu.dismissed !== null || menu.active ? closedCommandMenu : menu);
            }}
            // Away from the field the list has no keyboard, so it closes; it returns with the focus.
            onBlur={() => setCommandMenu(menu => shownCommands.length ? { forced: false, dismissed: draft, active: 0 } : menu)}
            onFocus={() => setCommandMenu(menu => menu.dismissed !== null ? closedCommandMenu : menu)}
            onKeyDown={event => {
              const composing = event.nativeEvent.isComposing || event.keyCode === 229;
              if (shownCommands.length && !composing) {
                const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
                if (step) {
                  event.preventDefault();
                  setCommandMenu(menu => ({ ...menu, active: (activeCommand + step + shownCommands.length) % shownCommands.length }));
                  return;
                }
                if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
                  event.preventDefault();
                  runCommand(shownCommands[activeCommand]);
                  return;
                }
                if (event.key === 'Escape') {
                  // Esc closes the innermost thing first: the list, then an edit, then the panel.
                  event.preventDefault();
                  event.stopPropagation();
                  setCommandMenu({ forced: false, dismissed: draft, active: 0 });
                  return;
                }
              }
              if (event.key === 'Escape' && editingId && !composing) {
                event.preventDefault();
                event.stopPropagation();
                cancelEditing();
                return;
              }
              // Enter confirms an IME candidate first; only a plain Enter sends.
              if (event.key === 'Enter' && !event.shiftKey && !composing) {
                event.preventDefault();
                ask(draft);
              }
              // In an empty field, Up brings the last question back for editing.
              if (event.key === 'ArrowUp' && !draft && !event.nativeEvent.isComposing) {
                const last = chat.entries.findLast(entry => entry.role === 'user');
                if (last && canRetryChatAnswer(chat.entries.at(-1))) {
                  event.preventDefault();
                  setDraft(last.content);
                }
              }
            }}
          />
          {chat.busy
            ? <button type="button" className="chat-send" aria-label={zh ? '停止回答' : 'Stop answering'} onClick={chat.stop}><Square size={14} aria-hidden="true" /></button>
            // The field keeps focus on a press, so a command being typed is still listed when the click lands.
            : <button type="submit" className="chat-send" aria-label={zh ? '发送' : 'Send'} disabled={!canSubmit || !draft.trim()}
              onMouseDown={event => event.preventDefault()}><ArrowUp size={16} aria-hidden="true" /></button>}
        </div>
        <div className="chat-composer-controls">
          <WritePermission lang={lang} dataAccess={dataAccess} />
          {draft.length >= CHAT_MAX_MESSAGE_CHARS * COUNTER_FROM && (
            <span className="chat-counter" data-full={draft.length >= CHAT_MAX_MESSAGE_CHARS ? true : undefined}
              role={draft.length >= CHAT_MAX_MESSAGE_CHARS ? 'status' : undefined}
              title={zh ? '单条消息的字数上限' : 'Length limit of one message'}>
              {draft.length.toLocaleString(zh ? 'zh-CN' : 'en-US')} / {CHAT_MAX_MESSAGE_CHARS.toLocaleString(zh ? 'zh-CN' : 'en-US')}
            </span>
          )}
          {provider && status && chat.historyStatus === 'ready' && <ChatModelPicker key={chat.current.key} lang={lang} popover={modelPicker} busy={chat.busy}
            providers={status.providers ?? []} active={selection ?? { provider, model: status.model, reasoningEffort: getDefaultReasoningEffort(provider, status.model) }}
            hasHistory={!empty} hasProblem={Boolean(problem)} onSettings={onOpenAiSettings}
            onApply={next => {
              focusAfterSelection.current = true;
              chat.setSelection(next);
              modelPicker.close();
            }} />}
        </div>
      </form>
    </aside>
  );
}
