/**
 * Floating AI chat in the web client: event decoding, turn selection and the rendered panel.
 *
 * The local service is a synthetic `fetch` that streams scripted events; no provider is involved.
 * Stored conversations live in an in-memory stand-in for the profile database.
 */
import { afterEach, beforeEach, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { ChatRequest, ChatStatus, ChatStreamEvent } from '../packages/contracts/src/chat.ts';
import { chatRequestSchema } from '../packages/contracts/src/chat.ts';
import type { ChatEntry } from '../apps/web/src/chat/useChat.ts';
import type { ChatState } from '../apps/web/src/chat/chat-threads.ts';
import { handoffFixture } from './fixtures/chat-handoff.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, location: dom.window.location, HTMLElement: dom.window.HTMLElement,
  KeyboardEvent: dom.window.KeyboardEvent, Event: dom.window.Event, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
const React = await import('react');
const { render, fireEvent, screen, act, cleanup, waitFor, within } = await import('@testing-library/react');
const { api } = await import('../apps/web/src/api.ts');
const { createChatEventDecoder } = await import('../apps/web/src/chat/chat-stream.ts');
const { CHAT_CLEAR_UNDO_MS, requestTurns } = await import('../apps/web/src/chat/useChat.ts');
const {
  CHAT_SAVED_KEY, GENERAL_THREAD, MAX_THREADS, THREAD_IDLE_MS, changedThreads, loadChatThreads, loadCurrentThread, mergeChatThreads, problemThread,
  pruneThreads, readThreads, saveCurrentThread, storedThread,
} = await import('../apps/web/src/chat/chat-threads.ts');
const { setChatProblem } = await import('../apps/web/src/chat/chat-context.ts');
const { getChatDataAccess, setChatDataAccess, setChatWritePermission } = await import('../apps/web/src/chat/chat-settings.ts');
const { ChatLauncher, LAUNCHER_REST_MS } = await import('../apps/web/src/components/ChatLauncher.tsx');
const { DEFAULT_CHAT_POSITION, dockAt, dockForPanel, launcherPoint, panelPoint } = await import('../apps/web/src/chat/chat-position.ts');

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  mock.restoreAll();
  globalThis.fetch = originalFetch;
  localStorage.clear();
  database.clear();
  setChatProblem(null);
});

/** Stand-in for the profile database: conversations in stored form, by key. Empty at the start of each test. */
const database = new Map<string, unknown>();
let readStored: ReturnType<typeof mock.method<typeof api, 'getChatThreads'>>;
beforeEach(() => {
  readStored = mock.method(api, 'getChatThreads', async () => ({ threads: [...database.values()] as never }));
  mock.method(api, 'saveChatThreads', async (input: { upsert?: object[]; remove?: string[] }) => {
    for (const key of input.remove ?? []) database.delete(key);
    for (const thread of input.upsert ?? []) database.set((thread as { key: string }).key, JSON.parse(JSON.stringify(thread)));
    return { ok: true as const };
  });
});

/** Put conversations in the database as an earlier session stored them, with the one it showed last. */
function saveChatState(state: ChatState): void {
  database.clear();
  for (const thread of Object.values(state.threads)) database.set(thread.key, JSON.parse(JSON.stringify(storedThread(thread))));
  saveCurrentThread(state.current);
}

/** What a start reads back: the stored conversations and the one shown last. */
const loadChatState = (now = Date.now()): ChatState => ({ threads: pruneThreads(readThreads([...database.values()], now), now), current: loadCurrentThread() });

/** The database and the conversation shown last, as JSON text. */
const storedJson = () => JSON.stringify({ threads: [...database.values()], current: loadCurrentThread() });

/** Fill the database with rows as given, including ones no build would have written. */
function seedStored(json: string): void {
  database.clear();
  (JSON.parse(json) as { threads: unknown[] }).threads.forEach((raw, index) => database.set((raw as { key?: string } | null)?.key ?? `row:${index}`, raw));
}

const encode = (events: ChatStreamEvent[]) => new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));

/** Local service stub: records request bodies and answers each call with the next script. */
function serveChat(...scripts: Array<ChatStreamEvent[] | { status: number; body: unknown }>) {
  const requests: ChatRequest[] = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(url), 'http://localhost/api/v1/chat/stream');
    requests.push(JSON.parse(String(init!.body)));
    const script = scripts[Math.min(requests.length - 1, scripts.length - 1)];
    if (!Array.isArray(script)) return new Response(JSON.stringify(script.body), { status: script.status });
    const bytes = encode(script);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        // Uneven chunks split events and multi-byte characters.
        for (let offset = 0; offset < bytes.length; offset += 11) controller.enqueue(bytes.slice(offset, offset + 11));
        controller.close();
      },
    }), { status: 200 });
  }) as typeof fetch;
  return requests;
}

async function openPanel(lang: 'en' | 'zh' = 'en') {
  const settings = mock.fn();
  await act(async () => { render(<ChatLauncher lang={lang} onOpenAiSettings={settings} />); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: lang === 'zh' ? '问 AI' : 'Ask AI' })); });
  await waitFor(() => screen.getByRole('complementary'));
  return settings;
}

const ask = async (text: string) => {
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  await act(async () => { fireEvent.change(field, { target: { value: text } }); });
  await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });
};

async function openHistory(lang: 'en' | 'zh' = 'en') {
  const trigger = screen.getByRole('button', { name: lang === 'zh' ? '历史记录' : 'History' });
  if (trigger.getAttribute('aria-expanded') === 'false') {
    await act(async () => { fireEvent.click(trigger); });
  }
}

async function deleteConversation(name: string) {
  await openHistory();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Delete conversation: ${name}` })); });
}

it('decodes chat events across arbitrary chunk boundaries and skips malformed blocks', () => {
  const seen: ChatStreamEvent[] = [];
  const decoder = createChatEventDecoder(event => seen.push(event));
  const bytes = new TextEncoder().encode(
    'data: {"type":"delta","text":"单调栈 ✓"}\r\n\r\n: comment\n\ndata: not json\n\ndata: {"type":"done","provider":"openai","model":"m"}');
  for (let offset = 0; offset < bytes.length; offset += 3) decoder.push(bytes.slice(offset, offset + 3));
  assert.deepEqual(seen, [{ type: 'delta', text: '单调栈 ✓' }]);
  // The final event had no terminating blank line.
  decoder.end();
  assert.deepEqual(seen.at(-1), { type: 'done', provider: 'openai', model: 'm' });
});

it('sends the newest turns within the request limits and never starts with an answer', () => {
  const entry = (role: 'user' | 'assistant', content: string) => ({ id: content.slice(0, 8) + Math.random(), role, content, state: 'done' as const });
  assert.deepEqual(requestTurns([entry('user', 'a'), entry('assistant', ''), entry('user', ' b ')]),
    [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }]);

  const long = Array.from({ length: 30 }, (_, index) => [entry('user', `q${index}`), entry('assistant', `a${index}`)]).flat();
  const kept = requestTurns([...long, entry('user', 'latest')]);
  assert.equal(kept.length, 12);
  assert.equal(kept[0].content, 'q0');
  assert.equal(kept[0].role, 'user');
  assert.equal(kept.at(-1)?.content, 'latest');

  // A large older answer leaves room for the opening constraint and the current request.
  const heavy = requestTurns([entry('user', 'old'), entry('assistant', 'x'.repeat(24_000)), ...Array.from({ length: 5 }, () => entry('user', 'y'.repeat(24_000))), entry('user', 'now')]);
  assert.equal(heavy.reduce((total, turn) => total + turn.content.length, 0) <= 120_000, true);
  assert.equal(heavy.at(-1)?.content, 'now');
  assert.equal(heavy[0].content, 'old');
  assert.ok(chatRequestSchema.safeParse({ messages: heavy }).success);
});

it('recalls the original goal, correction and cited evidence with their original roles in English and Chinese', () => {
  for (const lang of ['en', 'zh'] as const) {
    const { entries, facts } = handoffFixture(lang);
    const messages = requestTurns(entries);
    assert.ok(chatRequestSchema.safeParse({ messages }).success);
    let previous = -1;
    for (const [i, fact] of facts.entries()) {
      const index = messages.findIndex(turn => turn.content.includes(fact));
      assert.ok(index > previous, fact);
      assert.equal(messages[index].role, i === 2 || i === 4 ? 'assistant' : 'user');
      previous = index;
    }
    assert.match(messages.find(turn => turn.content.includes(facts[2]))!.content, /\[…\]/u);
    assert.deepEqual(requestTurns(entries), messages);
    const size = messages.reduce((sum, turn) => sum + turn.content.length, 0);
    const oldWindowSize = entries.slice(-11).reduce((sum, entry) => sum + entry.content.length, 0);
    assert.ok(size < oldWindowSize * 0.7, `${lang}: ${size} / ${oldWindowSize}`);
  }
});

it('keeps the current input and preceding code intact at the message limit, and reports uncertain writes', () => {
  const entry = (role: ChatEntry['role'], content: string): ChatEntry => ({ id: 'test', role, content, state: 'done' });
  const source = '0123456789'.repeat(2400);
  const current = '😀'.repeat(12000);
  const messages = requestTurns([entry('user', source), entry('assistant', source), entry('user', current)]);
  assert.deepEqual(messages.map(turn => turn.content), [source, source, current]);
  assert.ok(chatRequestSchema.safeParse({ messages }).success);

  const question = entry('user', 'Save this to my note.');
  const followup = entry('user', 'Did it save?');
  const stopped: ChatEntry = { ...entry('assistant', ''), state: 'stopped', writeOutcomeUnknown: true };
  assert.match(requestTurns([question, stopped, followup])[1].content, /Write outcome unknown/);
  assert.match(requestTurns([question, { ...stopped, content: 'I started', writeOutcomeUnknown: false }, followup])[1].content, /Incomplete answer/);
  assert.deepEqual(requestTurns([stopped, followup]), [{ role: 'user', content: followup.content }]);
  for (const [state, expected] of [['applying', 'application in progress'], ['undoing', 'undo in progress']] as const) {
    const updating: ChatEntry = { ...entry('assistant', ''), changes: [{
      id: 'write', name: 'tracker_patch_note', state, args: {}, labels: { problems: {}, folders: {}, lists: {} },
    }] };
    assert.ok(requestTurns([question, updating, followup])[1].content.includes(expected));
  }
});

it('recalls the exact problem ID among similar numbers and cuts Unicode excerpts on code point boundaries', () => {
  const entries: ChatEntry[] = [];
  const add = (role: ChatEntry['role'], content: string) => entries.push({ id: String(entries.length), role, content, state: 'done' });
  add('user', 'Compare these problems.');
  add('assistant', 'Which ones?');
  for (const id of [42, 420, 421, 422, 3, 4, 5]) {
    add('user', `Problem #${id}`);
    add('assistant', `Case ${id}: ${'😀'.repeat(1300)}`);
  }
  add('user', '回到42，继续。');
  const turns = requestTurns(entries);
  assert.ok(turns.some(turn => turn.role === 'assistant' && turn.content.startsWith('Case 42:')));
  for (const turn of turns) assert.doesNotMatch(turn.content, /[\uD800-\uDFFF]/u);
});

it('streams an answer, lists what the AI looked up and keeps the conversation', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const requests = serveChat([
    { type: 'context', context: {} },
    { type: 'tool', name: 'tracker_get_today' },
    { type: 'tool', name: 'tracker_list_practices' },
    // A repeated lookup is listed once; a tool this build cannot name keeps its name.
    { type: 'tool', name: 'tracker_get_today' },
    { type: 'tool', name: 'tracker_future_tool' },
    { type: 'delta', text: 'Start with **Two' },
    { type: 'delta', text: ' Sum**, 先做简单题。' },
    { type: 'done', provider: 'openai', model: 'gpt-6-luna' },
  ]);
  await openPanel();
  assert.ok(screen.getByRole('button', { name: /Choose model · OpenAI · gpt-6-luna/ }));
  assert.doesNotMatch(document.querySelector('.chat-header')!.textContent!, /OpenAI|gpt-6/);
  const privacy = screen.getByText('What goes to OpenAI');
  assert.equal(privacy.closest('details')?.open, false);
  await act(async () => { fireEvent.click(privacy); });
  assert.equal(privacy.closest('details')?.open, true);
  assert.match(privacy.closest('details')?.textContent ?? '', /look up and send data from your catalog/);
  // With no problem in view the composer is the text field alone.
  assert.equal(document.querySelector('.chat-context'), null);

  await ask('What first?');
  await waitFor(() => screen.getByText(/先做简单题/));
  assert.equal(screen.getByText('Two Sum').tagName, 'STRONG');
  const sources = screen.getByText('View sources').closest('details')!;
  assert.equal(sources.open, false);
  await act(async () => { fireEvent.click(screen.getByText('View sources')); });
  assert.equal(sources.open, true);
  assert.equal(sources.querySelector('p')?.textContent, "Lookups · today's plan, practice records, tracker_future_tool");
  assert.deepEqual(requests[0], { messages: [{ role: 'user', content: 'What first?' }], context: {}, lang: 'en', provider: 'openai' });
  assert.equal((screen.getByRole('textbox') as HTMLTextAreaElement).value, '');

  // The follow-up carries the earlier turns, because the server keeps none.
  await ask('Why?');
  await waitFor(() => assert.equal(requests.length, 2));
  assert.deepEqual(requests[1].messages.map(turn => turn.role), ['user', 'assistant', 'user']);
  assert.equal(requests[1].messages[1].content, 'Start with **Two Sum**, 先做简单题。');

  // Closing keeps the conversation; a reload restores it from this device.
  const stored = () => JSON.parse(storedJson() ?? '{"threads":[]}') as { threads: Array<{ key: string; entries: unknown[] }> };
  await waitFor(() => assert.deepEqual(stored().threads.map(thread => [thread.key, thread.entries.length]), [['general', 4]]));
  await act(async () => { fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' }); });
  assert.equal(screen.queryByRole('complementary'), null);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI' })); });
  await waitFor(() => screen.getByText('What first?'));

  assert.equal(screen.queryByRole('button', { name: /delete conversation/i }), null);
  await act(async () => { fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unsaved follow-up' } }); });
  await deleteConversation('General');
  assert.equal(screen.queryByText('What first?'), null);
  assert.equal((screen.getByRole('textbox') as HTMLTextAreaElement).value, '');
  await waitFor(() => assert.deepEqual(stored().threads, []));
  assert.ok(screen.getByRole('button', { name: 'History', expanded: true }));
  assert.ok(screen.getByText('No conversation history yet'));
  assert.equal(screen.queryByRole('button', { name: 'Delete conversation: General' }), null);
  const history = within(screen.getByRole('group', { name: 'Conversation history' }));
  const undo = history.getByRole('button', { name: 'Undo deletion' });
  assert.equal(document.activeElement, undo);
  await act(async () => { fireEvent.click(undo); });
  assert.equal(document.activeElement, history.getByRole('button', { name: /^General/ }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'History', expanded: true })); });
  assert.ok(screen.getByText('What first?'));
  assert.equal((screen.getByRole('textbox') as HTMLTextAreaElement).value, 'Unsaved follow-up');
  await waitFor(() => assert.deepEqual(stored().threads.map(thread => [thread.key, thread.entries.length]), [['general', 4]]));
});

it('keeps partial text on a failure and retries the same question', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'deepseek', model: 'deepseek-flash' }));
  const requests = serveChat(
    [{ type: 'context', context: {} }, { type: 'delta', text: 'Half an ans' }, { type: 'error', error: 'CHAT_INTERRUPTED', message: 'The answer was interrupted.' }],
    // The stream closes without a terminal event.
    [{ type: 'context', context: {} }, { type: 'delta', text: 'Cut' }],
    { status: 503, body: { error: 'CHAT_NOT_CONFIGURED', message: 'Configure an AI provider in Settings.' } },
  );
  const settings = await openPanel();
  await ask('Explain');
  await waitFor(() => screen.getByRole('alert'));
  assert.equal(screen.getByText('Half an ans').tagName, 'P');
  assert.match(screen.getByRole('alert').textContent ?? '', /interrupted before it finished/);

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  await waitFor(() => screen.getByText('Cut'));
  await waitFor(() => screen.getByRole('alert'));
  // The retry replaced the failed answer and resent only the question.
  assert.equal(screen.queryByText('Half an ans'), null);
  assert.deepEqual(requests[1].messages, [{ role: 'user', content: 'Explain' }]);
  assert.match(screen.getByRole('alert').textContent ?? '', /interrupted before it finished/);

  // A refusal before the stream opened points to Settings instead of offering another try.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  await waitFor(() => screen.getByRole('button', { name: 'Open AI settings' }));
  assert.equal(screen.queryByRole('button', { name: 'Try again' }), null);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open AI settings' })); });
  assert.equal(settings.mock.callCount(), 1);
  assert.equal(screen.queryByRole('complementary'), null);
});

it('switches chat recipients with a preview, keeping the draft, recent turns and per-chat choice', async () => {
  const status: ChatStatus = {
    configured: true, provider: 'deepseek', model: 'deepseek-flash', providers: [
      { provider: 'openai', model: 'account-small', reasoningEffort: 'medium', configured: true, accountModels: true },
      { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high', configured: true, accountModels: false },
      { provider: 'gemini', model: 'models/gemini-4-hydrogen', reasoningEffort: 'high', configured: false, accountModels: false },
    ],
  };
  mock.method(api, 'getChatStatus', async () => status);
  mock.method(api, 'getOpenAIChatGPTModels', async () => ({ models: [
    { slug: 'account-large', displayName: 'Account Large', reasoningEfforts: ['low', 'high'], defaultEffort: 'high' },
  ] }));
  const requests = serveChat(answer('First answer'), answer('Second answer'), answer('Retried answer'));
  const click = async (button: HTMLElement) => act(async () => { fireEvent.click(button); });
  const trigger = () => screen.getByRole('button', { name: /Choose model/ });
  const dismissPicker = async () => act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  await openPanel();
  await click(trigger());
  await click(screen.getByRole('button', { name: 'OpenAI' }));
  assert.ok(screen.getByText('Your next message goes to OpenAI.'));
  await click(screen.getByRole('button', { name: 'DeepSeek' }));
  await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: 'Reasoning effort' }), { target: { value: 'none' } }); });
  assert.equal(screen.queryByText(/Your next message goes to/), null);
  await dismissPicker();

  await ask('Remember this');
  await screen.findByText('First answer');
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  await act(async () => { fireEvent.change(field, { target: { value: 'Continue here' } }); });
  await click(trigger());
  await click(screen.getByRole('button', { name: 'Gemini (not connected)' }));
  assert.ok(screen.getByRole('button', { name: 'Open AI settings' }));
  await click(screen.getByRole('button', { name: 'OpenAI' }));
  assert.ok(screen.getByText('Your next message goes to OpenAI with recent messages and selected earlier excerpts (up to 11 messages from this chat).'));
  assert.equal(screen.queryByText('What gets sent'), null);
  await dismissPicker();
  assert.equal(document.activeElement, trigger());
  assert.match(trigger().ariaLabel!, /DeepSeek/);
  await click(trigger());
  await click(screen.getByRole('button', { name: 'OpenAI' }));
  await click(await screen.findByRole('button', { name: 'Account Large' }));
  const effort = screen.getByRole('combobox', { name: 'Reasoning effort' }) as HTMLSelectElement;
  assert.deepEqual(Array.from(effort.options, item => item.value), ['low', 'high']);
  assert.equal(effort.value, 'high');
  await act(async () => { fireEvent.change(effort, { target: { value: 'low' } }); });
  await click(screen.getByRole('button', { name: 'Apply to this chat' }));
  assert.equal(requests.length, 1);
  assert.equal(field.value, 'Continue here');
  assert.equal(document.activeElement, field);
  assert.equal(screen.queryByText(/Your next message goes to|will answer your next message/), null);
  assert.match(trigger().ariaLabel!, /OpenAI · account-large · Low/);
  await ask(field.value);
  await screen.findByText('Second answer');
  assert.deepEqual(requests[1].selection, { provider: 'openai', model: 'account-large', reasoningEffort: 'low' });
  assert.deepEqual(requests[1].messages.map(item => item.content), ['Remember this', 'First answer', 'Continue here']);
  assert.deepEqual(loadChatState().threads.general.selection, requests[1].selection);
  await click(screen.getByRole('button', { name: 'Answer again' }));
  await screen.findByText('Retried answer');
  assert.deepEqual(requests[2], requests[1]);
  await act(async () => { setChatProblem({ frontendId: '42' }); });
  await waitFor(() => assert.match(trigger().ariaLabel!, /DeepSeek/));
  await click(trigger());
  await click(screen.getByRole('button', { name: 'OpenAI' }));
  assert.ok(screen.getByText('Your next message goes to OpenAI.'));
  const summary = screen.getByText('What gets sent');
  const details = summary.closest('details')!;
  assert.equal(details.open, false);
  await click(summary);
  assert.equal(details.open, true);
  assert.match(details.textContent ?? '', /Hint buttons attach problem details/);
  assert.match(details.textContent ?? '', /Other model requests can also include recent attempts and your saved note/);
  await dismissPicker();
  await openHistory();
  await click(screen.getByRole('button', { name: /^General/ }));
  await waitFor(() => assert.match(trigger().ariaLabel!, /account-large/));
});

it('sends the same selected evidence from a restored chat on follow-up and retry with another provider', async () => {
  const providers: NonNullable<ChatStatus['providers']> = [
    { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high', configured: true, accountModels: false },
    { provider: 'gemini', model: 'models/gemini-4-hydrogen', reasoningEffort: 'high', configured: true, accountModels: false },
  ];
  mock.method(api, 'getChatStatus', async () => ({ ...providers[0], providers }));
  const { entries, facts } = handoffFixture('en');
  const other = problemThread({ frontendId: '42' });
  const unrelated = 'Private correction from a different conversation';
  saveChatState({ current: GENERAL_THREAD, threads: {
    general: { ...GENERAL_THREAD, entries: entries.slice(0, -1), usedAt: Date.now() },
    [other.key]: { ...other, entries: [{ ...entries[0], content: unrelated }], usedAt: Date.now() },
  } });
  const requests = serveChat(
    [{ type: 'delta', text: 'First follow-up' }, { type: 'done', provider: 'deepseek', model: providers[0].model }],
    [{ type: 'delta', text: 'Retried with Gemini' }, { type: 'done', provider: 'gemini', model: providers[1].model }],
  );
  await openPanel();
  await ask(entries.at(-1)!.content);
  await screen.findByText('First follow-up');
  const click = async (button: HTMLElement) => act(async () => { fireEvent.click(button); });
  await click(screen.getByRole('button', { name: /Choose model/ }));
  await click(screen.getByRole('button', { name: 'Gemini' }));
  await click(screen.getByRole('button', { name: 'Apply to this chat' }));
  assert.equal(requests.length, 1);
  await click(screen.getByRole('button', { name: 'Answer again' }));
  await screen.findByText('Retried with Gemini');
  assert.equal(requests[1].selection?.provider, 'gemini');
  assert.deepEqual(requests[1].messages, requests[0].messages);
  const history = requests[1].messages.map(turn => turn.content);
  for (const fact of facts) assert.ok(history.some(text => text.includes(fact)), fact);
  assert.ok(history.every(text => !text.includes(unrelated)));
});

it('explains a missing provider and toggles with the keyboard shortcut', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: false, model: '' }));
  const requests = serveChat([]);
  await act(async () => { render(<ChatLauncher lang="en" onOpenAiSettings={() => {}} />); });
  await act(async () => { fireEvent.keyDown(window, { key: 'j', ctrlKey: true }); });
  await waitFor(() => screen.getByText('Connect an AI provider to ask questions here.'));
  assert.equal(screen.queryByRole('button', { name: 'Retry connection' }), null);
  assert.ok(screen.getByRole('button', { name: 'Open AI settings' }));
  assert.equal((screen.getByRole('textbox') as HTMLTextAreaElement).disabled, true);
  assert.equal((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled, true);
  assert.equal(requests.length, 0);

  await act(async () => { fireEvent.keyDown(window, { key: 'j', ctrlKey: true }); });
  assert.equal(screen.queryByRole('complementary'), null);
  // A plain J, or the shortcut while a modal dialog is open, does nothing.
  await act(async () => { fireEvent.keyDown(window, { key: 'j' }); });
  const overlay = document.body.appendChild(Object.assign(document.createElement('div'), {}));
  overlay.setAttribute('data-overlay-host', '');
  await act(async () => { fireEvent.keyDown(window, { key: 'j', ctrlKey: true }); });
  assert.equal(screen.queryByRole('complementary'), null);
  overlay.remove();
});

it('retries a failed connection check in the panel and preserves the draft', async () => {
  let available = true;
  const status = mock.method(api, 'getChatStatus', async () => {
    if (!available) throw new Error('Local service unavailable');
    return { configured: true, provider: 'openai', model: 'gpt-6-luna' };
  });
  const requests = serveChat(answer('Recovered.'));
  const settings = await openPanel();
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  await act(async () => { fireEvent.change(field, { target: { value: 'My pending question' } }); });
  available = false;
  await act(async () => { fireEvent.focus(window); });
  const retry = await screen.findByRole('button', { name: 'Retry connection' });
  assert.match(screen.getByRole('alert').textContent ?? '', /Could not check the AI connection/);
  assert.equal(screen.queryByRole('button', { name: 'Open AI settings' }), null);
  assert.equal(field.disabled, true);
  assert.equal(field.value, 'My pending question');
  available = true;
  await act(async () => { fireEvent.click(retry); });
  await waitFor(() => assert.equal(field.disabled, false));
  assert.equal(document.activeElement, field);
  assert.equal(field.value, 'My pending question');
  assert.equal(status.mock.callCount(), 3);
  assert.equal(settings.mock.callCount(), 0);
  assert.equal(requests.length, 0);
  await ask(field.value);
  await screen.findByText('Recovered.');
});

it('expires clear undo and keeps a new draft if the conversation is restored', async t => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  serveChat(answer('Done.'));
  await openPanel();
  await ask('Original question');
  await screen.findByText('Done.');
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  await act(async () => { fireEvent.change(field, { target: { value: 'Original draft' } }); });
  await deleteConversation('General');
  await act(async () => { fireEvent.change(field, { target: { value: 'New draft' } }); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo deletion' })); });
  assert.equal(field.value, 'New draft');
  assert.ok(within(screen.getByRole('log')).getByText('Original question'));

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  await deleteConversation('General');
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'Undo deletion' }));
  await act(async () => { t.mock.timers.tick(CHAT_CLEAR_UNDO_MS - 1); });
  assert.ok(screen.getByRole('button', { name: 'Undo deletion' }));
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(screen.queryByRole('button', { name: 'Undo deletion' }), null);
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'History', expanded: true }));
  assert.equal(screen.queryByText('Original question'), null);
  assert.equal(loadChatState().threads.general, undefined);
});

it('does not send while an IME candidate is being confirmed', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const requests = serveChat([{ type: 'context', context: {} }, { type: 'delta', text: 'ok' }, { type: 'done', provider: 'openai', model: 'm' }]);
  await openPanel('zh');
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  await act(async () => { fireEvent.change(field, { target: { value: '动态规划' } }); });
  await act(async () => { fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 }); });
  await act(async () => { fireEvent.keyDown(field, { key: 'Enter', shiftKey: true }); });
  assert.equal(requests.length, 0);
  assert.equal(field.value, '动态规划');
  await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });
  await waitFor(() => assert.equal(requests.length, 1));
});

it('docks the launcher beside the nearer edge and opens the panel next to it', () => {
  const viewport = { width: 1280, height: 800 };
  assert.deepEqual(launcherPoint(DEFAULT_CHAT_POSITION.dock, viewport, false), { left: 1228, top: 736 });
  // Tucked, it sits flush against its edge, where it is drawn as a bar.
  assert.deepEqual(launcherPoint(DEFAULT_CHAT_POSITION.dock, viewport, true), { left: 1240, top: 736 });
  assert.deepEqual(launcherPoint({ side: 'left', bottom: 300 }, viewport, true), { left: 0, top: 460 });

  assert.deepEqual(dockAt({ left: 60, top: 100 }, viewport), { side: 'left', bottom: 660 });
  assert.deepEqual(dockAt({ left: 1230, top: 500 }, viewport), { side: 'right', bottom: 260 });
  assert.deepEqual(panelPoint({ dock: { side: 'left', bottom: 660 } }, viewport), { left: 24, top: 24 });
  assert.deepEqual(panelPoint(DEFAULT_CHAT_POSITION, viewport), { left: 836, top: 156 });

  // A dragged panel is kept where it was dropped, and pulled back inside a smaller window.
  assert.deepEqual(panelPoint({ dock: DEFAULT_CHAT_POSITION.dock, panel: { left: 300, top: 60 } }, viewport), { left: 300, top: 60 });
  assert.deepEqual(panelPoint({ dock: DEFAULT_CHAT_POSITION.dock, panel: { left: 900, top: 400 } }, { width: 1024, height: 700 }), { left: 596, top: 72 });
  assert.deepEqual(panelPoint(DEFAULT_CHAT_POSITION, { width: 390, height: 844 }), { left: 24, top: 200 });
  assert.deepEqual(dockForPanel({ left: 100, top: 60 }, viewport, DEFAULT_CHAT_POSITION.dock), { side: 'left', bottom: 120 });

  // The top and bottom edges dock too: the nearest edge wins and the horizontal spot is kept.
  assert.deepEqual(dockAt({ left: 600, top: 30 }, viewport), { side: 'top', left: 600 });
  assert.deepEqual(dockAt({ left: 1200, top: 770 }, viewport), { side: 'bottom', left: 1200 });
  assert.deepEqual(dockAt({ left: 20, top: 400 }, viewport), { side: 'left', bottom: 360 });
  assert.deepEqual(launcherPoint({ side: 'top', left: 600 }, viewport, false), { left: 600, top: 12 });
  assert.deepEqual(launcherPoint({ side: 'top', left: 600 }, viewport, true), { left: 600, top: 0 });
  assert.deepEqual(launcherPoint({ side: 'bottom', left: 600 }, viewport, true), { left: 600, top: 760 });
  assert.deepEqual(panelPoint({ dock: { side: 'top', left: 600 } }, viewport), { left: 600, top: 24 });
  assert.deepEqual(panelPoint({ dock: { side: 'bottom', left: 1228 } }, viewport), { left: 836, top: 156 });
  // A dragged panel leaves the launcher on the kind of edge it was on.
  assert.deepEqual(dockForPanel({ left: 300, top: 150 }, viewport, { side: 'top', left: 600 }), { side: 'bottom', left: 300 });
});

for (const side of ['left', 'right', 'top', 'bottom'] as const) {
  it(`tucks the chat against the ${side} edge during a sustained header drag`, async t => {
    mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'test' }));
    await openPanel();
    const large = side === 'top';
    if (large) fireEvent.click(screen.getByRole('button', { name: 'Enlarge panel' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep this draft' } });
    const panel = screen.getByRole('complementary');
    const x = Number.parseFloat(panel.style.left) + 100;
    const y = Number.parseFloat(panel.style.top) + 14;
    const header = screen.getByRole('heading', { name: 'General' });
    fireEvent.pointerDown(header, { button: 0, clientX: x, clientY: y, pointerId: 1 });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    // The top grab has only 22px of physical travel beyond contact.
    const clientX = side === 'left' ? 50 : side === 'right' ? window.innerWidth - 100 : x;
    const clientY = side === 'top' ? 0 : side === 'bottom' ? y + 65 : y;
    fireEvent.pointerMove(window, { clientX, clientY, pointerId: 1 });
    await act(async () => { t.mock.timers.tick(449); });
    assert.ok(panel.isConnected);
    await act(async () => { t.mock.timers.tick(1); });
    assert.equal(panel.isConnected, false);
    const dock = screen.getByRole('button', { name: 'Ask AI' }).closest('.chat-launcher')!;
    assert.equal(dock.getAttribute('data-side'), side);
    assert.ok(dock.classList.contains('is-tucked'));
    fireEvent.pointerUp(window, { clientX, clientY, pointerId: 1 });
    assert.equal(document.documentElement.classList.contains('chat-dragging'), false);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI' })); });
    assert.equal((screen.getByRole('textbox') as HTMLTextAreaElement).value, 'Keep this draft');
    if (large) assert.equal(screen.getByRole('complementary').getAttribute('data-size'), 'large');
  });
}

it('keeps the panel open on edge contact, sliding, retreat, early release and pointer cancellation', async t => {
  mock.method(api, 'getChatStatus', async () => ({ configured: false, model: '' }));
  await openPanel();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const panel = screen.getByRole('complementary');
  const header = screen.getByRole('heading', { name: 'General' });
  const start = () => fireEvent.pointerDown(header, { button: 0, clientX: 700, clientY: 150, pointerId: 1 });
  const move = (x: number, y = 150, pointerId = 1) => fireEvent.pointerMove(window, { clientX: x, clientY: y, pointerId });
  const stillOpen = async () => {
    await act(async () => { t.mock.timers.tick(500); });
    assert.ok(panel.isConnected);
  };
  start();
  move(716); // The default placement is 16px from the right drag limit.
  await stillOpen();
  move(743);
  await stillOpen();
  move(760, 150, 2);
  await stillOpen();
  move(760);
  move(760, 175);
  await stillOpen();
  move(768, 175);
  move(758, 175);
  await stillOpen();
  move(775, 175);
  fireEvent.pointerUp(window, { pointerId: 1 });
  await stillOpen();
  start();
  move(760);
  fireEvent.pointerCancel(window, { pointerId: 1 });
  await stillOpen();
});

it('drags the launcher to an edge, remembers it and tucks away when left alone', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: false, model: '' }));
  const stored = () => JSON.parse(localStorage.getItem('leetcode_tracker_chat_position_v1') ?? 'null');
  const view = await act(async () => render(<ChatLauncher lang="en" onOpenAiSettings={() => {}} />));
  const button = screen.getByRole('button', { name: 'Ask AI' });
  const dock = button.closest('.chat-launcher') as HTMLElement;
  const width = window.innerWidth;
  const height = window.innerHeight;
  assert.equal(dock.style.transform, `translate3d(${width - 52}px, ${height - 64}px, 0)`);

  // A small wobble is still a click.
  await act(async () => { fireEvent.pointerDown(button, { button: 0, clientX: 500, clientY: 500 }); });
  await act(async () => { fireEvent.pointerMove(window, { clientX: 502, clientY: 501 }); });
  await act(async () => { fireEvent.pointerUp(window, { clientX: 502, clientY: 501 }); });
  assert.equal(stored(), null);

  await act(async () => { fireEvent.pointerDown(button, { button: 0, clientX: width - 30, clientY: height - 40 }); });
  await act(async () => { fireEvent.pointerMove(window, { clientX: 130, clientY: 240 }); });
  assert.equal(dock.classList.contains('is-dragging'), true);
  assert.equal(dock.style.transform, `translate3d(108px, ${240 - 24}px, 0)`);
  // The click that a browser reports for the release does not open the panel.
  await act(async () => {
    fireEvent.pointerUp(window, { clientX: 130, clientY: 240 });
    fireEvent.click(button);
  });
  assert.equal(screen.queryAllByRole('complementary').length, 0);
  assert.deepEqual(stored(), { dock: { side: 'left', bottom: height - 216 - 40 } });
  assert.equal(dock.style.transform, `translate3d(12px, 216px, 0)`);

  await act(async () => { await new Promise(resolve => setTimeout(resolve, LAUNCHER_REST_MS + 50)); });
  assert.equal(dock.classList.contains('is-tucked'), false);
  assert.equal(button.textContent, 'Ask AI');

  // The panel opens on the launcher's side; dragging its header moves it and the dock with it.
  await act(async () => { fireEvent.click(button); });
  const panel = await waitFor(() => screen.getByRole('complementary'));
  assert.equal(panel.getAttribute('data-side'), 'left');
  assert.equal(panel.style.left, '24px');
  await act(async () => { fireEvent.pointerDown(screen.getByRole('heading', { name: 'General' }), { button: 0, clientX: 100, clientY: 100 }); });
  await act(async () => { fireEvent.pointerMove(window, { clientX: 100 + width, clientY: 100 }); });
  await act(async () => { fireEvent.pointerUp(window, { clientX: 100 + width, clientY: 100 }); });
  assert.equal(panel.style.left, `${width - 420 - 8}px`);
  assert.equal(stored().dock.side, 'right');
  assert.equal(stored().panel.left, width - 420 - 8);

  // A reload restores the placement.
  view.unmount();
  await act(async () => { render(<ChatLauncher lang="en" onOpenAiSettings={() => {}} />); });
  const returningButton = screen.getByRole('button', { name: 'Ask AI' });
  const returningDock = returningButton.closest('.chat-launcher') as HTMLElement;
  assert.equal(returningButton.textContent, '');
  await waitFor(() => assert.equal(returningDock.classList.contains('is-tucked'), true), { timeout: LAUNCHER_REST_MS + 1500 });
  assert.equal(returningDock.getAttribute('data-side'), 'right');
  await act(async () => { fireEvent.pointerEnter(returningButton); });
  assert.equal(returningDock.classList.contains('is-tucked'), true);
  assert.equal(screen.queryByRole('complementary'), null);
  await act(async () => { fireEvent.keyDown(window, { key: 'j', ctrlKey: true }); });
  assert.equal((await waitFor(() => screen.getByRole('complementary'))).style.left, `${width - 420 - 8}px`);
});

const { attemptLabel, hintLabel, hintPrompt, nextHintLevel, reviewPrompt, saveNotePrompt, similarPrompt } = await import('../apps/web/src/chat/chat-presets.ts');
const { WorkspaceContext } = await import('../apps/web/src/workspace.tsx');
const { parseWorkspaceLink, problemWorkspaceHref } = await import('../packages/contracts/src/workspace-links.ts');

it('recognizes exact workspace fragments and round-trips encoded catalog IDs', () => {
  for (const id of ['1', 'LCR 007', '面试题 02.01', 'a/b (c)#50%']) {
    assert.deepEqual(parseWorkspaceLink(problemWorkspaceHref('notes', id)), { view: 'notes', targetId: id });
  }
  for (const href of ['#notes/', '#notes/%', '#notes/a/b', '#notes/%00', '#records/1', '#settings/unknown', '#unknown', '/notes/1']) {
    assert.equal(parseWorkspaceLink(href), null, href);
  }
  assert.deepEqual(parseWorkspaceLink('#settings/ai'), { view: 'settings', targetId: 'ai' });
  assert.deepEqual(parseWorkspaceLink('/#notes/42'), { view: 'notes', targetId: '42' });
  assert.equal(parseWorkspaceLink('#settings/clients'), null);
  assert.deepEqual(parseWorkspaceLink('#settings/clients', true), { view: 'settings', targetId: 'clients' });
  assert.deepEqual(parseWorkspaceLink('#statistics'), { view: 'statistics' });
});

it('repairs link labels in the conversation language without rewriting notes, code or unknown paths', async () => {
  const { RenderedMarkdown } = await import('../apps/web/src/components/NotesMarkdownPreview.tsx');
  const { chatLanguageHint } = await import('../packages/contracts/src/chat-language.ts');
  assert.equal(chatLanguageHint('请用英文变量名解释这道题。'), 'zh');
  assert.equal(chatLanguageHint('不要用英文回答，请用中文。'), 'zh');
  const navigate = mock.fn();
  const content = [
    '先看 **[\`#notes/42\`](#notes/42)**，再去 /#settings/ai。',
    '[打开原题](https://leetcode.com/problems/two-sum/) 或 https://leetcode.com/problems/trapping-rain-water/',
    '保留 \`#notes/42\`、#unknown、/#settings/clients 和 #notes/42/extra。',
    '\`\`\`text\n#records\n\`\`\`',
  ].join('\n\n');
  const problem = { frontendId: '42', title: 'Trapping Rain Water' };
  const view = render(<RenderedMarkdown content={content} lang="en" conversationLanguage={chatLanguageHint('我的双指针笔记在哪？')} problem={problem} onWorkspaceLink={navigate} />);
  const note = screen.getByRole('link', { name: '查看 #42 Trapping Rain Water 的笔记' });
  assert.equal(note.getAttribute('href'), '#notes/42');
  assert.equal(note.parentElement?.tagName, 'STRONG');
  const settings = screen.getByRole('link', { name: '设置中的「AI 助手」' });
  assert.equal(settings.getAttribute('href'), '#settings/ai');
  fireEvent.click(settings);
  assert.deepEqual(navigate.mock.calls[0].arguments, [{ view: 'settings', targetId: 'ai' }]);
  assert.ok(screen.getByRole('link', { name: '在 LeetCode 打开《Trapping Rain Water》' }));
  assert.ok(screen.getByRole('link', { name: '打开原题' }).querySelector('svg[aria-hidden="true"]'));
  assert.equal(screen.getAllByRole('link').length, 4);
  assert.equal(view.container.querySelector('pre code')?.textContent?.trim(), '#records');
  view.rerender(<RenderedMarkdown lang="zh" content="[查看题目详情](/#problems/42)" conversationLanguage={chatLanguageHint('Show me the tracker details for #42 接雨水.')} problem={problem} onWorkspaceLink={navigate} />);
  const details = screen.getByRole('link', { name: 'View tracker details for #42 Trapping Rain Water' });
  assert.equal(details.getAttribute('href'), '#problems/42');
  view.rerender(<RenderedMarkdown lang="zh" content="[#notes/42](#notes/42)" conversationLanguage={chatLanguageHint('请用英文回答，打开我的笔记。')} onWorkspaceLink={navigate} />);
  assert.ok(screen.getByRole('link', { name: 'View notes for #42' }));
  view.rerender(<RenderedMarkdown lang="zh" conversationLanguage="zh" onWorkspaceLink={navigate} content={
    '[查看详情与笔记](https://example.com/#problems/42) · [说明](https://example.com/guide#notes/42) · [Other site](https://another.test/#notes/42)'
  } />);
  const repaired = screen.getByRole('link', { name: '查看 #42 的题目详情' });
  assert.equal(repaired.getAttribute('href'), '#problems/42');
  assert.equal(repaired.getAttribute('target'), null);
  assert.equal(screen.getByRole('link', { name: '说明' }).getAttribute('target'), '_blank');
  assert.equal(screen.getByRole('link', { name: 'Other site' }).getAttribute('target'), '_blank');
  view.rerender(<RenderedMarkdown lang="zh" content="My literal reference is #notes/42." />);
  assert.equal(screen.queryByRole('link'), null);
});

it('renders structured recommendations and follows note links from a reopened conversation', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'synthetic' }));
  const navigate = mock.fn();
  const workspace = { revision: 0, timezone: 'UTC', navigate, notifyMutation() {}, openPractice() {} };
  const content = [
    '### Practice next', '1. **Track the complement.** Try [Two Sum](https://leetcode.com/problems/two-sum/).',
    '2. Read [your note](#notes/LCR%20007).', '',
    '[Details](#problems/1) · [Today](#today) · [Bogus](#missing) · [Relative](/api/v1/settings) · [Unsafe](javascript:alert).',
    '', 'A footnote[^tip].', '', '[^tip]: More detail.',
  ].join('\n');
  serveChat([{ type: 'delta', text: content }, { type: 'done', provider: 'openai', model: 'synthetic' }]);
  await act(async () => { render(<WorkspaceContext.Provider value={workspace}><ChatLauncher lang="en" onOpenAiSettings={() => {}} /></WorkspaceContext.Provider>); });
  const open = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI' })); });
  await open();
  await ask('Recommend a practice problem.');
  const log = within(screen.getByRole('log'));
  assert.ok(await log.findByRole('heading', { name: 'Practice next' }));
  assert.equal(log.getByText('Track the complement.').tagName, 'STRONG');
  assert.equal(log.getByText('Track the complement.').closest('ol')?.children.length, 2);
  const external = log.getByRole('link', { name: 'Two Sum' });
  assert.equal(external.getAttribute('href'), 'https://leetcode.com/problems/two-sum/');
  assert.equal(external.getAttribute('target'), '_blank');
  for (const name of ['Relative', 'Bogus', 'Unsafe']) assert.equal(log.queryByRole('link', { name }), null);
  const footnote = document.querySelector('.chat-answer a[data-footnote-ref]')!;
  assert.ok(footnote);
  fireEvent.click(footnote);
  assert.equal(navigate.mock.callCount(), 0);
  await act(async () => { fireEvent.click(log.getByRole('link', { name: 'View tracker details for #1' })); });
  assert.deepEqual(navigate.mock.calls[0].arguments, ['problems', '1']);
  assert.equal(screen.queryByRole('log'), null);
  await open();
  await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'your note' })); });
  assert.deepEqual(navigate.mock.calls[1].arguments, ['notes', 'LCR 007']);
});
const { TodayProblemRow } = await import('../apps/web/src/components/TodayProblemRow.tsx');
const { PracticeRecordCard } = await import('../apps/web/src/components/PracticeRecordCard.tsx');

const rain = { frontendId: '42', title: 'Trapping Rain Water' };
const threeSum = { frontendId: '15', title: '3Sum' };
const answer = (text: string): ChatStreamEvent[] => [
  { type: 'context', context: { problem: { frontendId: '42', title: 'Trapping Rain Water' } } },
  { type: 'delta', text },
  { type: 'done', provider: 'openai', model: 'gpt-6-luna' },
];

it('continues a problem chat in the workspace and drafts from this visit alone with review', async () => {
  const { PRACTICE_OPEN, PRACTICE_SHORTCUT } = await import('../apps/web/src/platform/practice.ts');
  const { setChatWritePermission } = await import('../apps/web/src/chat/chat-settings.ts');
  const calls: string[] = [];
  const origin = 'https://leetcode.com/problems/';
  let pageUrl: string | null = origin + 'trapping-rain-water/';
  let resolveSlow!: (result: { problem: null }) => void;
  const slowLookup = new Promise<{ problem: null }>(resolve => { resolveSlow = resolve; });
  const lookup = mock.method(api, 'getCatalogProblemBySlug', async (slug: string) => {
    if (slug === 'slow') return slowLookup;
    return { problem: slug === '3sum' ? { title: '3Sum', questionFrontendId: '15' } : null };
  });
  let finishReply: (() => void) | undefined;
  let delayReply = false;
  let saved = 'Initial observation';
  const note = () => ({ questionId: '42', questionFrontendId: '42', updatedAt: 1, content: saved });
  mock.method(api, 'getSettings', async () => ({ notesFormatOnSave: false }));
  mock.method(api, 'getNote', async (id: string) => ({ note: id === '42' ? note() : null, contentHash: 'base' }));
  /** Set to hold the next save until it settles. */
  let saveGate: Promise<void> | null = null;
  const save = mock.method(api, 'upsertNote', async (id: string, text: string, hash: string) => {
    if (id === '15') return { note: { ...note(), questionFrontendId: id, content: text }, contentHash: 'other' };
    assert.equal(id, '42');
    assert.equal(hash, 'base');
    if (saveGate) await saveGate;
    saved = text;
    return { note: note(), contentHash: 'saved' };
  });
  let proposeNote = false;
  const apply = mock.method(api, 'applyChatAction', async () => {
    saved += '\n\nTrack the right maximum.';
    return { result: {} };
  });
  const requests: ChatRequest[] = [];
  const dialogs = dom.window.HTMLDialogElement.prototype;
  Object.assign(dialogs, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} } });
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  Object.assign(window, { __TAURI_INTERNALS__: {
    transformCallback: () => 1,
    async invoke(command: string, args: { body: string; onChunk: { onmessage(chunk: number[]): void } }) {
      calls.push(command);
      if (command === 'api_stream') {
        requests.push(JSON.parse(args.body));
        if (delayReply) {
          delayReply = false;
          await new Promise<void>(resolve => { finishReply = resolve; });
        }
        const events = answer('Look at the boundary.');
        if (proposeNote) events.unshift({ type: 'action', action: noteCard });
        args.onChunk.onmessage(Array.from(encode(events)));
        return { status: 200, body: '' };
      }
      if (command === 'practice_location') return pageUrl;
    },
  } });
  try {
    const thread = problemThread(rain);
    saveChatState({ current: thread, threads: { [thread.key]: { ...thread, entries: [
      { id: 'old', role: 'user', state: 'done', content: 'Old visit only' },
      { id: 'old-answer', role: 'assistant', state: 'done', content: 'Prior answer' },
    ], usedAt: Date.now() } } });
    setChatWritePermission('full');
    function PracticeTest() {
      const workspace = React.useContext(WorkspaceContext);
      const [revision, setRevision] = React.useState(0);
      return <WorkspaceContext.Provider value={{ ...workspace, desktopAgentRevision: revision }}>
        <ChatLauncher lang="en" onOpenAiSettings={() => {}} onDataChanged={() => setRevision(n => n + 1)} />
      </WorkspaceContext.Provider>;
    }
    await act(async () => { render(<PracticeTest />); });
    await act(async () => { window.dispatchEvent(new dom.window.CustomEvent(PRACTICE_OPEN, {
      detail: { ...rain, url: 'https://leetcode.com/problems/trapping-rain-water/' },
    })); });
    await screen.findByRole('button', { name: 'Ask LCT' });
    assert.equal(screen.queryByRole('tab', { name: 'Note' }), null);
    assert.equal(screen.queryByRole('combobox'), null);
    await act(async () => { window.dispatchEvent(new Event(PRACTICE_SHORTCUT)); });
    await waitFor(() => screen.getByRole('textbox'));
    assert.ok(screen.getByRole('button', { name: 'Draft note from chat history' }));
    await ask('Why compare the two boundaries?');
    await act(async () => { fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' }); });
    assert.equal(screen.queryByRole('textbox'), null);
    await act(async () => { window.dispatchEvent(new Event(PRACTICE_SHORTCUT)); });
    await ask('What if both sides are equal?');
    const clickTab = (name: string) => act(async () => { fireEvent.click(screen.getByRole('tab', { name })); });
    await clickTab('Note');
    const editor = await screen.findByRole('textbox', { name: 'Problem note' }) as HTMLTextAreaElement;
    await waitFor(() => assert.equal(editor.value, 'Initial observation'));
    await act(async () => { fireEvent.change(editor, { target: { value: 'My own thought' } }); });
    await clickTab('Chat');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Draft note from this chat' })); });
    await waitFor(() => assert.equal(requests.length, 3));
    assert.equal(requests[0].writePermission, 'full');
    assert.equal(requests[2].writePermission, undefined);
    assert.equal(requests[2].context?.frontendId, '42');
    assert.equal(requests[2].messages.length, 1);
    assert.match(requests[2].messages[0].content, /Why compare the two boundaries\?/);
    assert.match(requests[2].messages[0].content, /What if both sides are equal\?/);
    assert.doesNotMatch(requests[2].messages[0].content, /Old visit only/);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Add to note draft' })); });
    await waitFor(() => assert.equal(editor.value, 'My own thought\n\nLook at the boundary.'));
    await act(async () => { fireEvent.keyDown(editor, { key: 'z', ctrlKey: true }); });
    assert.equal(editor.value, 'My own thought');
    await act(async () => { fireEvent.keyDown(editor, { key: 'z', ctrlKey: true, shiftKey: true }); });
    assert.equal(editor.value, 'My own thought\n\nLook at the boundary.');
    assert.equal(save.mock.callCount(), 0);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close panel' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back to LCT' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep editing' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save note' })); });
    await waitFor(() => assert.equal(saved, 'My own thought\n\nLook at the boundary.'));
    await clickTab('Chat');
    assert.ok(screen.getByRole('button', { name: 'View problem note' }));
    assert.equal(screen.queryByRole('button', { name: 'Add to note draft' }), null);
    await ask('How do I track the right maximum?');
    proposeNote = true;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Draft note from this chat' })); });
    assert.equal(apply.mock.callCount(), 0);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'View problem note' })); });
    await waitFor(() => assert.equal(editor.value, 'My own thought\n\nLook at the boundary.\n\nTrack the right maximum.'));
    assert.equal(apply.mock.callCount(), 1);
    const move = async (slug: string | null) => {
      pageUrl = slug ? origin + slug + '/' : null;
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    };
    const visibleEditor = () => screen.getByRole('textbox', { name: 'Problem note' }) as HTMLTextAreaElement;
    await act(async () => { fireEvent.change(editor, { target: { value: 'Unfinished rain note' } }); });
    await clickTab('Chat');
    proposeNote = false;
    delayReply = true;
    await ask('One more rain question');
    await waitFor(() => assert.ok(finishReply));
    await move('slow');
    await waitFor(() => assert.ok(lookup.mock.calls.some(call => call.arguments[0] === 'slow')));
    await move('3sum');
    await act(async () => { resolveSlow({ problem: null }); finishReply!(); });
    await waitFor(() => assert.match(document.querySelector('.practice-title')!.textContent!, /#15 3Sum/));
    assert.equal(screen.queryByText('One more rain question'), null);
    assert.equal(screen.queryByText('Look at the boundary.'), null);
    await ask('A question for 3Sum');
    await waitFor(() => assert.equal(requests.at(-1)?.context?.frontendId, '15'));
    await clickTab('Note');
    await waitFor(() => assert.equal(visibleEditor().disabled, false));
    assert.equal(visibleEditor().value, '');
    await act(async () => { fireEvent.change(visibleEditor(), { target: { value: 'Only for 3Sum' } }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save note' })); });
    await waitFor(() => assert.deepEqual(save.mock.calls.at(-1)?.arguments.slice(0, 2), ['15', 'Only for 3Sum']));
    await move('not-imported');
    await waitFor(() => assert.match(document.querySelector('.practice-title')!.textContent!, /No unique catalog match/));
    assert.equal(screen.queryByRole('textbox'), null);
    await move(null);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back to LCT' })); });
    assert.match(screen.getByRole('alert').textContent!, /#42/);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep editing' })); });
    await move('trapping-rain-water');
    await waitFor(() => assert.equal(visibleEditor().value, 'Unfinished rain note'));
    await clickTab('Chat');
    assert.ok(await screen.findByText('One more rain question'));
    assert.equal(screen.queryByText('A question for 3Sum'), null);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Draft note from this chat' })); });
    await waitFor(() => assert.match(requests.at(-1)!.messages[0].content, /One more rain question/));
    assert.doesNotMatch(requests.at(-1)!.messages[0].content, /A question for 3Sum|Old visit only/);
    await clickTab('Note');
    // Leaving while the note is still saving waits for the save, then leaves without a second click.
    let finishSave!: () => void;
    saveGate = new Promise<void>(resolve => { finishSave = resolve; });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save note' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back to LCT' })); });
    assert.equal(screen.queryByRole('alert'), null);
    assert.equal(calls.includes('practice_close'), false);
    await act(async () => { finishSave(); });
    await waitFor(() => assert.equal(saved, 'Unfinished rain note'));
    assert.equal(calls.filter(name => name === 'practice_open').length, 1);
    await waitFor(() => assert.ok(calls.includes('practice_close')));
  } finally {
    cleanup();
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    Reflect.deleteProperty(globalThis, 'ResizeObserver');
    Reflect.deleteProperty(dialogs, 'showModal');
    Reflect.deleteProperty(dialogs, 'close');
  }
});

it('climbs the hint ladder one answered rung at a time and describes an attempt', () => {
  const turn = (level: number, text: string, frontendId = '42') => [
    { id: `q${level}${Math.random()}`, role: 'user' as const, content: hintPrompt(level, 'en', rain), state: 'done' as const, hint: { frontendId, level } },
    { id: `a${level}${Math.random()}`, role: 'assistant' as const, content: text, state: text ? 'done' as const : 'error' as const },
  ];
  assert.equal(nextHintLevel([], '42'), 1);
  assert.equal(nextHintLevel(turn(1, 'Think about two pointers.'), '42'), 2);
  // A rung whose answer produced no text is asked again, and each problem has its own ladder.
  assert.equal(nextHintLevel([...turn(1, 'ok'), ...turn(2, '')], '42'), 2);
  assert.equal(nextHintLevel(turn(1, 'ok'), '11'), 1);
  assert.equal(nextHintLevel([1, 2, 3, 4].flatMap(level => turn(level, 'ok')), '42'), 5);
  // A tag that came back from storage in the wrong shape is ignored.
  const [question, reply] = turn(1, 'ok');
  assert.equal(nextHintLevel([{ ...question, hint: { frontendId: '42', level: 'x' } }, reply] as never, '42'), 1);

  assert.deepEqual([1, 2, 3, 4, 5].map(level => hintLabel(level, 'en')),
    ['Give me a hint', 'Next hint (2/3)', 'Next hint (3/3)', 'Show the solution', null]);
  assert.deepEqual([1, 2, 3, 4, 5].map(level => hintLabel(level, 'zh')),
    ['给个提示', '下一个提示（2/3）', '下一个提示（3/3）', '看完整解法', null]);
  assert.match(hintPrompt(1, 'en', rain), /^Hint 1 of 3 for #42 Trapping Rain Water: /);
  assert.match(hintPrompt(3, 'zh', rain), /^#42 Trapping Rain Water 的提示 3\/3：/);
  // A problem known only by its number is named by the number.
  assert.match(hintPrompt(4, 'en', { frontendId: '7' }), /^Show me the full solution to #7 with code\./);

  const record = { practicedAt: '2026-11-20', timePrecision: 'date' as const, completed: true, outcome: 'assisted' as const, durationMinutes: 35 };
  assert.equal(attemptLabel(record, 'en', 'UTC'), '2026-11-20 (solved with help, 35 min)');
  assert.equal(attemptLabel(record, 'zh', 'UTC'), '2026-11-20（借助提示或题解完成，35 分钟）');
  const timed = { practicedAt: '2026-11-20T15:04:00Z', timePrecision: 'datetime' as const, completed: false, outcome: null, durationMinutes: null };
  assert.match(attemptLabel(timed, 'en', 'Asia/Shanghai'), /^Nov 20, 2026, 11:04\sPM \(not solved\)$/);
  // Nothing recorded beyond the time: the label is the time alone.
  assert.match(attemptLabel({ ...timed, completed: true }, 'en', null), /^Nov 20, 2026, 3:04\sPM$/);
  assert.match(reviewPrompt('en', rain), /^Review my latest attempt at #42 Trapping Rain Water\./);
  assert.match(reviewPrompt('zh', rain, '2026-11-20（未解出）'), /^复盘我做 #42 Trapping Rain Water 的这次练习：2026-11-20（未解出）。/);
});

it('offers graded hints for the attached problem, then the solution, and a review as a starter', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const practice = mock.method(api, 'getPracticeRecords', async () => ({ total: 1, page: 1, limit: 1, items: [] }));
  const requests = serveChat(
    answer('Think about what bounds the water.'),
    // The second rung fails before any text arrives.
    [{ type: 'context', context: {} }, { type: 'error', error: 'CHAT_UNAVAILABLE', message: 'The AI provider is unavailable.' }],
    answer('ok'),
  );
  setChatProblem({ frontendId: '42', title: 'Trapping Rain Water' });
  await openPanel();
  const lastQuestion = () => requests.at(-1)!.messages.at(-1)!.content;
  const nextHint = () => document.querySelector('.chat-context [data-action="hint"]')?.textContent ?? null;
  /** Click the next rung once the previous answer has finished. */
  const press = async (name: string, sent: number) => {
    await waitFor(() => assert.equal((screen.getByRole('button', { name }) as HTMLButtonElement).disabled, false));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
    await waitFor(() => assert.equal(requests.length, sent));
  };

  // The empty conversation offers the presets as starters; the next rung appears beside the problem afterwards.
  assert.equal(nextHint(), null);
  assert.ok(await screen.findByRole('button', { name: 'Review practice' }));
  assert.deepEqual(practice.mock.calls[0].arguments[0], { questionFrontendId: '42', limit: 1, status: 'active' });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Give me a hint' })); });
  await waitFor(() => screen.getByText('Think about what bounds the water.'));
  assert.deepEqual(requests[0], { messages: [{ role: 'user', content: hintPrompt(1, 'en', rain) }], preset: 'hint', context: { frontendId: '42' }, lang: 'en', provider: 'openai' });
  // The short label expands to the exact prompt sent to the model.
  const hint = screen.getByText('Hint 1/3 · Give me a direction');
  assert.equal(hint.closest('details')?.open, false);
  await act(async () => { fireEvent.click(hint); });
  assert.equal(hint.closest('details')?.open, true);
  assert.equal(screen.getByText(hintPrompt(1, 'en', rain)).tagName, 'P');

  await press('Next hint (2/3)', 2);
  assert.equal(lastQuestion(), hintPrompt(2, 'en', rain));
  await waitFor(() => screen.getByRole('alert'));
  // The failed rung is offered again instead of being skipped.
  await press('Next hint (2/3)', 3);
  assert.equal(lastQuestion(), hintPrompt(2, 'en', rain));
  await press('Next hint (3/3)', 4);
  assert.equal(lastQuestion(), hintPrompt(3, 'en', rain));
  await press('Show the solution', 5);
  assert.equal(lastQuestion(), hintPrompt(4, 'en', rain));
  assert.deepEqual(requests.map(request => request.preset), ['hint', 'hint', 'hint', 'hint', undefined]);
  // Nothing is left on the ladder.
  await waitFor(() => screen.getByRole('button', { name: 'Send' }));
  assert.equal(nextHint(), null);

  // Clearing the conversation starts the ladder over, and offers the review as a starter.
  await deleteConversation('#42 Trapping Rain Water');
  const review = await screen.findByRole('button', { name: 'Review practice' });
  await act(async () => { fireEvent.click(review); });
  await waitFor(() => assert.equal(requests.length, 6));
  assert.deepEqual(requests[5], { messages: [{ role: 'user', content: reviewPrompt('en', rain) }], context: { frontendId: '42' }, lang: 'en', provider: 'openai' });
  await press('Give me a hint', 7);
  assert.equal(lastQuestion(), hintPrompt(1, 'en', rain));
});

it('sends only the attached problem once data access is turned off', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const requests = serveChat([
    { type: 'context', context: { problem: rain, recentAttemptCount: 2, savedNote: 'excerpt' } },
    ...answer('ok').filter(event => event.type !== 'context'),
  ]);
  assert.equal(getChatDataAccess(), true);
  setChatProblem(rain);
  await openPanel();
  await act(async () => { setChatDataAccess(false); });
  // The notice changes with the setting, and the starter that needs a lookup is withdrawn.
  assert.match(screen.getByText('What goes to OpenAI').closest('details')?.textContent ?? '', /recent attempts and your saved note/);
  assert.equal(screen.queryByText(/look up and send data/), null);
  assert.equal(screen.queryByRole('button', { name: "Which problem in today's plan should I start with?" }), null);
  await ask('Why is this hard?');
  await waitFor(() => assert.equal(requests.length, 1));
  assert.deepEqual(requests[0], { messages: [{ role: 'user', content: 'Why is this hard?' }], context: { frontendId: '42' }, lang: 'en', dataAccess: false, provider: 'openai' });
  const sources = await screen.findByText('View sources');
  assert.equal(sources.closest('details')?.open, false);
  assert.match(sources.parentElement?.textContent ?? '', /Practice summary, Recent attempts \(2\), Saved note excerpt/);
  assert.doesNotMatch(sources.parentElement?.textContent ?? '', /Lookups/);

  // The choice is kept on this device and applies again from the next question.
  assert.equal(getChatDataAccess(), false);
  await act(async () => { setChatDataAccess(true); });
  await waitFor(() => screen.getByRole('button', { name: 'Send' }));
  await ask('And now?');
  await waitFor(() => assert.equal(requests.length, 2));
  assert.equal('dataAccess' in requests[1], false);
});

it('opens on the asked problem and sends the preset when another view asks', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'gemini', model: 'models/gemini-4-hydrogen' }));
  const requests = serveChat(answer('ok'));
  const launcher = (ask?: Parameters<typeof ChatLauncher>[0]['ask']) => <ChatLauncher lang="zh" onOpenAiSettings={() => {}} ask={ask} />;
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(launcher()); });
  assert.equal(screen.queryByRole('complementary'), null);

  await act(async () => { view.rerender(launcher({ id: 1, problem: { frontendId: '15', title: '3Sum' }, action: { kind: 'hint' } })); });
  await waitFor(() => assert.equal(requests.length, 1));
  assert.deepEqual(requests[0], { messages: [{ role: 'user', content: hintPrompt(1, 'zh', threeSum) }], preset: 'hint', context: { frontendId: '15' }, lang: 'zh', provider: 'gemini' });
  assert.equal(screen.getByRole('heading', { name: '#15 3Sum' }).tagName, 'H2');

  // A later request continues that problem's conversation, here with a review of one named attempt.
  await waitFor(() => screen.getByRole('button', { name: '发送' }));
  await act(async () => { fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' }); });
  await act(async () => {
    view.rerender(launcher({ id: 2, problem: { frontendId: '15', title: '3Sum' }, action: { kind: 'review', attempt: '2026-11-20（未解出）' } }));
  });
  await waitFor(() => assert.equal(requests.length, 2));
  assert.equal(requests[1].messages.length, 3);
  assert.equal(requests[1].messages[2].content, reviewPrompt('zh', threeSum, '2026-11-20（未解出）'));

  // Opening another problem's note shows that problem's conversation; leaving the note keeps it.
  await act(async () => { setChatProblem({ frontendId: '42', title: 'Trapping Rain Water' }); });
  assert.equal(screen.getByRole('heading', { name: '#42 Trapping Rain Water' }).tagName, 'H2');
  assert.equal(screen.queryByText(hintPrompt(1, 'zh', threeSum)), null);
  await act(async () => { setChatProblem(null); });
  assert.equal(screen.getByRole('heading', { name: '#42 Trapping Rain Water' }).tagName, 'H2');

  // Asking about the first problem again returns to its conversation, with its history.
  await act(async () => { view.rerender(launcher({ id: 3, problem: { frontendId: '15', title: '3Sum' }, action: { kind: 'review' } })); });
  await waitFor(() => assert.equal(requests.length, 3));
  assert.equal(requests[2].messages.length, 5);
  assert.equal(screen.getByText(hintPrompt(1, 'zh', threeSum)).tagName, 'P');
});

it('opens without sending a preset when no provider is connected', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: false, model: '' }));
  const requests = serveChat([]);
  await act(async () => {
    render(<ChatLauncher lang="en" onOpenAiSettings={() => {}}
      ask={{ id: 1, problem: { frontendId: '15', title: '3Sum' }, action: { kind: 'hint' } }} />);
  });
  await waitFor(() => screen.getByText('Connect an AI provider to ask questions here.'));
  assert.equal(requests.length, 0);
  assert.equal(screen.queryByText(hintPrompt(1, 'en', threeSum)), null);
});

it('asks for a hint from an open task, and for a review from a finished one or a practice record', async () => {
  const askAi = mock.fn();
  const workspace = { revision: 0, timezone: 'UTC', navigate() {}, notifyMutation() {}, openPractice() {}, askAi };
  const item = {
    id: 'item-1', kind: 'new' as const, reason: { en: 'Next in the list', zh: '清单中的下一题' }, addedAt: 1000, evidenceIds: [], completed: false,
    problem: {
      questionId: 'p42', questionFrontendId: '42', title: 'Trapping Rain Water', titleSlug: 'trapping-rain-water',
      url: 'https://leetcode.com/problems/trapping-rain-water/', difficulty: 'Hard' as const, isPaidOnly: false,
      topicTags: [{ id: 'two-pointers', name: 'Two Pointers', slug: 'two-pointers' }], source: 'jsonl' as const,
    },
  };
  const row = (completed: boolean, value: typeof workspace | Omit<typeof workspace, 'askAi'> = workspace) => (
    <WorkspaceContext.Provider value={value}>
      <TodayProblemRow item={{ ...item, completed } as never} lang="en" isSaving={false} replacingBatch={false} replacingItemId={null}
        onComplete={() => {}} onReplaceOne={() => {}} />
    </WorkspaceContext.Provider>
  );
  const problem = { frontendId: '42', title: 'Trapping Rain Water' };
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(row(false)); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI for a hint' })); });
  assert.deepEqual(askAi.mock.calls[0].arguments, [{ problem, action: { kind: 'hint' } }]);
  await act(async () => { view.rerender(row(true)); });
  assert.equal(screen.queryByRole('button', { name: 'Ask AI for a hint' }), null);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review my attempt with AI' })); });
  assert.deepEqual(askAi.mock.calls[1].arguments, [{ problem, action: { kind: 'review' } }]);
  // A render outside the app has no chat to hand the question to, so it offers none.
  const { askAi: _unused, ...withoutChat } = workspace;
  await act(async () => { view.rerender(row(false, withoutChat)); });
  assert.equal(screen.queryByRole('button', { name: 'Ask AI for a hint' }), null);
  cleanup();

  const record = {
    id: 'rec-1', questionId: 'p42', questionFrontendId: '42', problemTitle: 'Trapping Rain Water', completed: true, practicedAt: '2026-11-20',
    timePrecision: 'date' as const, notes: 'Forgot the right-max pass', durationMinutes: 35, sourceTimezone: 'UTC', revision: 1,
    status: 'active' as const, createdAt: 100, updatedAt: 100, revokedAt: null, outcome: 'assisted' as const,
  };
  const card = (status: 'active' | 'revoked') => (
    <WorkspaceContext.Provider value={workspace}>
      <PracticeRecordCard record={{ ...record, status } as never} lang="en" edit={() => {}} onChange={() => {}} />
    </WorkspaceContext.Provider>
  );
  await act(async () => { view = render(card('active')); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review with AI' })); });
  assert.deepEqual(askAi.mock.calls[2].arguments,
    [{ problem, action: { kind: 'review', attempt: '2026-11-20 (solved with help, 35 min)' } }]);
  await act(async () => { view.rerender(card('revoked')); });
  assert.equal(screen.queryByRole('button', { name: 'Review with AI' }), null);
});

it('drops a preset that was still waiting when the panel closed', async () => {
  // The first status request never answers, so the preset cannot be sent before the panel closes.
  const status = mock.method(api, 'getChatStatus', () => new Promise<never>(() => {}));
  const requests = serveChat(answer('ok'));
  await act(async () => {
    render(<ChatLauncher lang="en" onOpenAiSettings={() => {}} ask={{ id: 1, problem: threeSum, action: { kind: 'hint' } }} />);
  });
  await waitFor(() => screen.getByRole('complementary'));
  await act(async () => { fireEvent.keyDown(screen.getByRole('complementary'), { key: 'Escape' }); });
  assert.equal(screen.queryByRole('complementary'), null);

  status.mock.mockImplementation(async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }) as never);
  await act(async () => { fireEvent.keyDown(window, { key: 'j', ctrlKey: true }); });
  // The problem is still offered, but asking is left to the user.
  await waitFor(() => screen.getByRole('button', { name: 'Give me a hint' }));
  assert.equal(screen.getByRole('heading', { name: '#15 3Sum' }).tagName, 'H2');
  assert.equal(requests.length, 0);
});

it('keeps one conversation per problem and a general one, switched from History', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'gemini', model: 'models/gemini-4-hydrogen' }));
  const requests = serveChat([{ type: 'context', context: {} }, { type: 'delta', text: 'ok' }, { type: 'done', provider: 'gemini', model: 'm' }]);
  setChatProblem(rain);
  await openPanel('zh');
  // A note in view opens that problem's conversation; nothing sits above the text field.
  assert.equal(screen.getByRole('heading', { name: '#42 Trapping Rain Water' }).tagName, 'H2');
  assert.ok(screen.getByText('发送给 Gemini 的数据'));
  assert.equal(document.querySelector('.chat-context'), null);

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '给个提示' })); });
  await waitFor(() => assert.equal(requests.length, 1));
  assert.deepEqual(requests[0].context, { frontendId: '42' });
  assert.equal(requests[0].lang, 'zh');
  await waitFor(() => screen.getByRole('button', { name: '发送' }));

  // History contains saved conversations and offers a separate entry to start a general one.
  await openHistory('zh');
  const rows = () => [...document.querySelectorAll('.chat-thread-row')].map(row => row.querySelector('.chat-thread-name')!.textContent);
  assert.deepEqual(rows(), ['#42 Trapping Rain Water']);
  assert.equal(document.querySelector('.chat-thread-row [aria-current="true"] .chat-thread-name')!.textContent, '#42 Trapping Rain Water');
  assert.equal(document.querySelector('.chat-thread-time')!.textContent, '刚刚');

  // A question in the general conversation carries no problem and none of the other history.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '开始通用对话' })); });
  assert.equal(screen.getByRole('heading', { name: '通用对话' }).tagName, 'H2');
  assert.equal(screen.queryByText('ok'), null);
  await ask('动态规划怎么入门？');
  await waitFor(() => assert.equal(requests.length, 2));
  assert.deepEqual(requests[1], { messages: [{ role: 'user', content: '动态规划怎么入门？' }], context: {}, lang: 'zh', provider: 'gemini' });
  await waitFor(() => screen.getByRole('button', { name: '发送' }));

  // Back in the problem's conversation the hint ladder is where it was left.
  await openHistory('zh');
  // History says where conversations live, so nobody expects them in a migration file or on another device.
  assert.ok(screen.getByText('对话保存在本设备的数据库中，随本地备份保留；迁移文件和设备同步不包含对话。'));
  await act(async () => { fireEvent.click(document.querySelector<HTMLElement>('.chat-thread-row:last-of-type .notes-dropdown-item')!); });
  assert.equal(screen.getByRole('heading', { name: '#42 Trapping Rain Water' }).tagName, 'H2');
  assert.equal(screen.getByRole('button', { name: '下一个提示（2/3）' }).tagName, 'BUTTON');
  assert.equal(screen.queryByText('动态规划怎么入门？'), null);

  // Clearing from the list removes only that conversation. Undo keeps the problem in view.
  await openHistory('zh');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '删除对话：通用对话' })); });
  await waitFor(() => assert.deepEqual(
    (JSON.parse(storedJson()!) as { threads: Array<{ key: string }>; current: { key: string } }).threads.map(thread => thread.key),
    ['problem:42']));
  assert.equal(JSON.parse(storedJson()!).current.key, 'problem:42');
  const history = within(screen.getByRole('group', { name: '对话历史' }));
  assert.equal(document.activeElement, history.getByRole('button', { name: /^#42 Trapping Rain Water/ }));
  await act(async () => { fireEvent.click(history.getByRole('button', { name: '撤销删除' })); });
  assert.equal(loadChatState().threads.general.entries[0].content, '动态规划怎么入门？');
  assert.ok(screen.getByRole('heading', { name: '#42 Trapping Rain Water' }));
});

it('lets an answer finish in its own conversation while another one is shown', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  // The first answer stays open until released; the second completes at once.
  let release!: () => void;
  const requests: Array<{ context?: Record<string, unknown> }> = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(JSON.parse(String(init!.body)));
    const first = requests.length === 1;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (events: ChatStreamEvent[]) => controller.enqueue(encode(events));
        send([{ type: 'context', context: {} }, { type: 'delta', text: first ? 'Slow ' : 'Quick answer' }]);
        const finish = () => { send([...(first ? [{ type: 'delta' as const, text: 'answer' }] : []), { type: 'done', provider: 'openai', model: 'm' }]); controller.close(); };
        if (first) release = finish; else finish();
      },
    }), { status: 200 });
  }) as typeof fetch;

  setChatProblem(rain);
  await openPanel();
  await ask('First');
  await waitFor(() => screen.getByText('Slow'));
  // Switch away mid-answer: the other conversation can be used at once.
  await openHistory();
  assert.equal(document.querySelector('.chat-thread-time')!.textContent, 'answering');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start a general conversation' })); });
  assert.equal(screen.queryByText('Slow'), null);
  await ask('Second');
  await waitFor(() => screen.getByText('Quick answer'));
  assert.deepEqual(requests.map(request => request.context), [{ frontendId: '42' }, {}]);
  await waitFor(() => screen.getByRole('button', { name: 'Send' }));

  // Only the settled conversation is durable. The open stream still belongs to its original problem.
  assert.deepEqual(Object.keys(loadChatState().threads), ['general']);
  assert.deepEqual(loadChatState().threads.general.entries.map(entry => entry.content), ['Second', 'Quick answer']);
  await act(async () => { release(); });
  await act(async () => { setChatProblem({ ...rain }); });
  await openHistory();
  await act(async () => { fireEvent.click(document.querySelector<HTMLElement>('.chat-thread-row:last-of-type .notes-dropdown-item')!); });
  await waitFor(() => screen.getByText('Slow answer'));
  await waitFor(() => assert.equal(JSON.parse(storedJson()!).threads.length, 2));
});

it('shows the last question in History and persists a deletion and its undo during another answer', async () => {
  const thread = problemThread(rain);
  const question = { id: 'q', role: 'user' as const, content: 'Why use two pointers?', state: 'done' as const };
  saveChatState({
    threads: { [thread.key]: { ...thread, entries: [question], usedAt: Date.now() } },
    current: GENERAL_THREAD,
  });
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  let finish!: () => void;
  globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encode([{ type: 'delta', text: 'Working on it' }]));
      finish = () => { controller.enqueue(encode([{ type: 'done', provider: 'openai', model: 'm' }])); controller.close(); };
    },
  }));
  await openPanel();
  await ask('What should I practise?');
  await screen.findByText('Working on it');
  await openHistory();
  const history = screen.getByRole('group', { name: 'Conversation history' });
  assert.ok(history.contains(screen.getByText(question.content)));
  const remove = screen.getByRole('button', { name: 'Delete conversation: #42 Trapping Rain Water' });
  assert.equal(remove.textContent, '');
  assert.ok(remove.querySelector('svg[aria-hidden="true"]'));
  await act(async () => { fireEvent.click(remove); });
  assert.equal(loadChatState().threads[thread.key], undefined);
  assert.ok(screen.getByRole('button', { name: 'Stop answering' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo deletion' })); });
  assert.deepEqual(loadChatState().threads[thread.key]?.entries, [question]);
  assert.equal(loadChatState().threads.general, undefined);
  await act(async () => { finish(); });
  await waitFor(() => assert.equal(loadChatState().threads.general?.entries.at(-1)?.content, 'Working on it'));
});

it('stores conversations in the database, moves the ones the browser kept and lets old ones go', async () => {
  const entry = (content: string) => ({ id: content, role: 'user' as const, content, state: 'done' as const });
  const now = Date.UTC(2026, 10, 26);
  const thread = (frontendId: string, usedAt: number) => ({ ...problemThread({ frontendId, title: `Problem ${frontendId}` }), entries: [entry(`q${frontendId}`)], usedAt });
  const LEGACY = 'leetcode_tracker_chat_threads_v1';

  // The single conversation from before the split becomes the general one and moves to the database.
  localStorage.setItem('leetcode_tracker_chat_v1', JSON.stringify([entry('old question'), { id: 'a', role: 'assistant', content: 'half', state: 'streaming' }]));
  const adopted = await loadChatThreads(now);
  assert.deepEqual(Object.keys(adopted), ['general']);
  // An answer that was streaming when the app closed can only be partial.
  assert.deepEqual(adopted.general.entries.map(item => item.state), ['done', 'stopped']);
  assert.equal(localStorage.getItem('leetcode_tracker_chat_v1'), null);
  assert.deepEqual(Object.keys(loadChatState(now).threads), ['general']);

  // Conversations the browser kept per problem move too. One the database already has wins.
  localStorage.setItem(LEGACY, JSON.stringify({
    threads: [thread('42', now - 1000), { ...GENERAL_THREAD, entries: [entry('stale copy')], usedAt: now }],
    current: problemThread({ frontendId: '42' }),
  }));
  assert.equal(loadCurrentThread().key, 'problem:42');
  const moved = await loadChatThreads(now);
  assert.deepEqual(Object.keys(moved).sort(), ['general', 'problem:42']);
  assert.equal(moved.general.entries[0].content, 'old question');
  assert.deepEqual(moved['problem:42'].problem, { frontendId: '42', title: 'Problem 42' });
  assert.equal(localStorage.getItem(LEGACY), null);
  assert.deepEqual(Object.keys(loadChatState(now).threads).sort(), ['general', 'problem:42']);

  // A failed read preserves the browser copy until the database can be reconciled.
  database.clear();
  localStorage.setItem(LEGACY, JSON.stringify({ threads: [thread('7', now)] }));
  readStored.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
  await assert.rejects(loadChatThreads(now), /offline/);
  assert.ok(localStorage.getItem(LEGACY));
  assert.equal(database.size, 0);
  assert.deepEqual(Object.keys(await loadChatThreads(now)), ['problem:7']);
  localStorage.clear();

  // Idle conversations go after thirty days, and the least recently used beyond the cap.
  const many = Object.fromEntries(Array.from({ length: MAX_THREADS + 5 }, (_, index) => thread(String(index), now - index * 1000)).map(item => [item.key, item]));
  many['problem:stale'] = thread('stale', now - THREAD_IDLE_MS - 1);
  many['problem:empty'] = { ...problemThread({ frontendId: 'empty' }), entries: [], usedAt: now };
  const kept = pruneThreads(many, now);
  assert.equal(Object.keys(kept).length, MAX_THREADS);
  assert.equal('problem:stale' in kept || 'problem:empty' in kept, false);
  assert.equal('problem:0' in kept && !(`problem:${MAX_THREADS}` in kept), true);
  // A conversation that is still answering is never the one dropped.
  assert.equal('problem:stale' in pruneThreads(many, now, new Set(['problem:stale'])), true);
  // A start deletes the rows it let go.
  saveChatState({ threads: { 'problem:1': thread('1', now), 'problem:stale': many['problem:stale'] }, current: GENERAL_THREAD });
  assert.deepEqual(Object.keys(await loadChatThreads(now)), ['problem:1']);
  assert.deepEqual([...database.keys()], ['problem:1']);

  // Only what changed is written: an untouched conversation is neither stored again nor deleted.
  const base = { 'problem:1': thread('1', now), 'problem:2': thread('2', now) };
  assert.deepEqual(changedThreads(base, base), { upsert: [], remove: [] });
  const asked = { ...base['problem:1'], entries: [...base['problem:1'].entries, entry('again')] };
  assert.deepEqual(changedThreads(base, { 'problem:1': asked }), { upsert: [asked], remove: ['problem:2'] });
  // A very long conversation is stored without its oldest turns.
  const long = { ...GENERAL_THREAD, usedAt: now, entries: Array.from({ length: 40 }, (_, index) => entry(String(index).padStart(2, '0') + 'x'.repeat(100_000))) };
  const stored = storedThread(long).entries;
  assert.ok(stored.length < 40 && stored.length >= 2);
  assert.equal(stored.at(-1)?.id, long.entries.at(-1)?.id);

  // Anything that is not a conversation is skipped rather than trusted.
  seedStored(JSON.stringify({
    threads: [{ key: 'problem:7', problem: { frontendId: '8' }, entries: [entry('x')] }, { key: 'general', entries: [{ role: 'system', content: 'x' }, entry('kept')], usedAt: now }, null],
  }));
  localStorage.setItem('leetcode_tracker_chat_current_v1', JSON.stringify({ key: 'elsewhere' }));
  const cleaned = loadChatState(now);
  assert.deepEqual(Object.keys(cleaned.threads), ['general']);
  assert.deepEqual(cleaned.threads.general.entries.map(item => item.content), ['kept']);
  assert.deepEqual(cleaned.current, GENERAL_THREAD);
  localStorage.setItem('leetcode_tracker_chat_current_v1', '{broken');
  assert.deepEqual(loadCurrentThread(), GENERAL_THREAD);
});

const { ApiError } = await import('../apps/web/src/platform/index.ts');
type Proposal = Extract<ChatStreamEvent, { type: 'action' }>['action'];

const practiceCard: Proposal = {
  id: 'p1', name: 'tracker_create_practices',
  args: { operationId: '6f1d2c3b-0a4e-4f5a-9b6c-7d8e9f0a1b2c', dryRun: false, records: [
    { questionFrontendId: '1', completed: true, outcome: 'independent', durationMinutes: 20, practicedAt: '2026-03-02T09:30:00Z' },
  ] },
  labels: { problems: { 1: 'Two Sum' }, folders: {}, lists: {} },
};
const noteCard: Proposal = {
  id: 'n1', name: 'tracker_patch_note',
  args: { frontendId: '42', heading: 'Pitfalls', mode: 'append', content: 'Track the **right max** too.', expectedContentHash: 'hash-1' },
  labels: { problems: { 42: 'Trapping Rain Water' }, folders: {}, lists: {} },
};
const starCard: Proposal = {
  id: 's1', name: 'tracker_add_favorites',
  args: { frontendIds: ['1', '42'], folderIds: ['f1'], newFolder: { id: 'f1', name: 'Review' } },
  labels: { problems: { 1: 'Two Sum', 42: 'Trapping Rain Water' }, folders: { f1: 'Review' }, lists: {} },
};

it('sends the selected permission, shows automatic writes and lets the user undo them', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const confirm = mock.method(api, 'applyChatAction', async () => ({ result: {} }));
  const undo = mock.method(api, 'undoChatAction', async () => ({ ok: true as const }));
  const changed = mock.fn();
  const undoDetails = { kind: 'practices' as const, records: [{ id: 'practice-1', revision: 1 }] };
  const requests = serveChat(
    [{ type: 'action', action: starCard }, ...answer('Review this change.')],
    [{ type: 'action-applied', action: practiceCard, undo: undoDetails }, { type: 'error', error: 'CHAT_TIMEOUT', message: 'Late timeout.' }],
    answer('OK'),
    answer('OK'),
  );
  await act(async () => { render(<ChatLauncher lang="en" onOpenAiSettings={() => {}} onDataChanged={changed} />); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI' })); });
  const permission = document.querySelector<HTMLDetailsElement>('.chat-permissions')!;
  const summary = permission.querySelector('summary')!;
  assert.equal(summary.textContent, 'Ask before saving');
  assert.equal(permission.open, false);
  await ask('Star both problems.');
  await waitFor(() => screen.getByText('Review this change.'));
  assert.equal(requests[0].writePermission, undefined);

  await act(async () => { fireEvent.click(summary); });
  assert.equal(permission.open, true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Save changes automatically/ })); });
  assert.equal(summary.textContent, 'Save changes automatically');
  assert.equal(permission.open, false);
  assert.equal(document.activeElement, summary);
  // Previously proposed changes still require a decision.
  assert.ok(within(screen.getByRole('region', { name: 'Star problems' })).getByRole('button', { name: 'Star' }));
  await ask('Record a solved attempt for #1.');
  await waitFor(() => screen.getByText('Recorded'));
  assert.equal(requests[1].writePermission, 'full');
  assert.equal(confirm.mock.callCount(), 0);
  assert.equal(changed.mock.callCount(), 1);
  assert.equal(screen.queryByRole('button', { name: 'Try again' }), null);
  const record = within(screen.getByRole('region', { name: 'Record an attempt' }));
  assert.deepEqual(record.getAllByRole('button').map(button => button.textContent), ['Undo']);
  await act(async () => { fireEvent.click(record.getByRole('button', { name: 'Undo' })); });
  await waitFor(() => record.getByText('Undone. The data is as it was before.'));
  assert.deepEqual(undo.mock.calls[0].arguments, [undoDetails]);
  assert.equal(changed.mock.callCount(), 2);

  await act(async () => { setChatDataAccess(false); });
  assert.equal(summary.textContent, 'Answer only');
  assert.equal(permission.querySelector('button'), null);
  await ask('How does a stack work?');
  assert.equal(requests[2].dataAccess, false);
  assert.equal(requests[2].writePermission, undefined);
  assert.match(requests[2].messages.map(turn => turn.content).join('\n'), /applied automatically, then undone by the user/);

  await act(async () => { setChatDataAccess(true); });
  assert.equal(summary.textContent, 'Save changes automatically');
  await act(async () => { fireEvent.click(summary); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Ask before saving/ })); });
  await ask('What is a deque?');
  assert.equal(requests[3].writePermission, undefined);
});

it('does not offer to repeat a full-access answer whose stream ended without a receipt', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const requests = serveChat([{ type: 'context', context: {} }]);
  await openPanel();
  await act(async () => { fireEvent.click(screen.getByText('Ask before saving', { selector: 'summary' })); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Save changes automatically/ })); });
  await ask('Record a solved attempt for #1.');
  await waitFor(() => screen.getByText('A change may already have been saved. Check the tracker before asking again.'));
  assert.equal(requests[0].writePermission, 'full');
  assert.equal(screen.queryByRole('button', { name: 'Try again' }), null);
});

it('shows a proposed change as a card and writes only when it is confirmed', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const applied: Array<{ name: string; args: Record<string, unknown> }> = [];
  let busy = true;
  mock.method(api, 'applyChatAction', async (input: { name: string; args: Record<string, unknown> }) => {
    applied.push(input);
    if (input.name === 'tracker_patch_note') throw new ApiError(409, 'NOTE_CHANGED', 'The note for problem 42 changed since it was read.');
    if (input.name === 'tracker_add_favorites' && busy) {
      busy = false;
      throw new ApiError(409, 'PROFILE_BUSY', 'Wait for active operations to finish, then retry.');
    }
    return { result: {} };
  });
  const requests = serveChat([
    { type: 'context', context: {} },
    { type: 'action', action: practiceCard },
    { type: 'action', action: noteCard },
    { type: 'action', action: starCard },
    { type: 'delta', text: 'Confirm the cards to save these.' },
    { type: 'done', provider: 'openai', model: 'gpt-6-luna' },
  ], answer('ok'));
  const changed = mock.fn();
  await act(async () => { render(<ChatLauncher lang="en" onOpenAiSettings={() => {}} onDataChanged={changed} />); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI' })); });
  await waitFor(() => screen.getByRole('complementary'));
  await ask('Log #1, note the pitfall and star both.');
  await waitFor(() => screen.getByText('Confirm the cards to save these.'));
  const card = (name: string) => within(screen.getByRole('region', { name }));
  const press = async (name: string, label: string) => { await act(async () => { fireEvent.click(card(name).getByRole('button', { name: label })); }); };

  // Each card says what it will do, in the user's terms; nothing was written by proposing.
  assert.match(card('Record an attempt').getByRole('listitem').textContent ?? '', /^#1 Two Sum · solved independently · 20 min · Mar 2, 2026, 9:30/);
  assert.deepEqual(card('Add to the note').getAllByRole('listitem').map(item => item.textContent), ['#42 Trapping Rain Water', 'Adds to section: Pitfalls']);
  assert.equal(card('Add to the note').getByText('right max').tagName, 'STRONG');
  assert.deepEqual(card('Star problems').getAllByRole('listitem').map(item => item.textContent), ['#1 Two Sum, #42 Trapping Rain Water', 'Folders: Review (new)']);
  assert.equal(applied.length, 0);
  // An answer whose changes may be applied is not offered for regeneration.
  assert.equal(screen.queryByRole('button', { name: 'Answer again' }), null);

  await press('Record an attempt', 'Record');
  await waitFor(() => card('Record an attempt').getByText('Recorded'));
  assert.deepEqual(applied[0], { name: practiceCard.name, args: practiceCard.args });
  assert.equal(changed.mock.callCount(), 1);
  // A decided card has no buttons left.
  assert.equal(card('Record an attempt').queryByRole('button'), null);

  // A refusal names the way forward and keeps the card open for another try.
  await press('Star problems', 'Star');
  await waitFor(() => assert.equal(card('Star problems').getByRole('alert').textContent, 'Wait for active operations to finish, then retry.'));
  assert.equal(changed.mock.callCount(), 1);
  await press('Star problems', 'Try again');
  await waitFor(() => card('Star problems').getByText('Starred'));
  assert.equal(changed.mock.callCount(), 2);

  // A change built on an older note cannot succeed by retrying, so only dismissing is left.
  await press('Add to the note', 'Add');
  await waitFor(() => assert.equal(card('Add to the note').getByRole('alert').textContent, 'The note changed after the AI read it. Ask it to prepare the change again.'));
  assert.deepEqual(card('Add to the note').getAllByRole('button').map(button => button.textContent), ['Dismiss']);
  await press('Add to the note', 'Dismiss');
  assert.ok(card('Add to the note').getByText('Dismissed, nothing changed'));
  assert.equal(applied.length, 4);
  assert.equal(changed.mock.callCount(), 2);

  // The next question tells the model what became of each proposal.
  await ask('Thanks');
  await waitFor(() => assert.equal(requests.length, 2));
  assert.equal(requests[1].messages[1].content, [
    'Confirm the cards to save these.',
    '',
    '[Proposed change tracker_create_practices: the user confirmed it and it was applied]',
    '[Proposed change tracker_patch_note: the user dismissed it; nothing changed]',
    '[Proposed change tracker_add_favorites: the user confirmed it and it was applied]',
  ].join('\n'));

  // A confirmation cut off by closing the app is offered again; a malformed proposal is dropped.
  seedStored(JSON.stringify({ current: { key: 'general' }, threads: [{ key: 'general', usedAt: Date.now(), entries: [
    { id: 'q', role: 'user', content: 'Log it', state: 'done' },
    { id: 'a', role: 'assistant', content: 'Confirm it.', state: 'done', changes: [{ ...practiceCard, state: 'applying' }, { id: 'broken', state: 'pending' }] },
  ] }] }));
  const restored = loadChatState().threads.general.entries[1].changes!;
  assert.deepEqual(restored.map(change => [change.id, change.state]), [['p1', 'unconfirmed']]);
  assert.equal(restored[0].args.operationId, practiceCard.args.operationId);
  assert.deepEqual(requestTurns(loadChatState().threads.general.entries).at(-1),
    { role: 'assistant', content: 'Confirm it.\n\n[Proposed change tracker_create_practices: the user confirmed it, but the outcome is unknown. Check the tracker before repeating it.]' });
});

it('copies and regenerates an answer, keeps a draft, recalls the last question and resizes', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  const requests = serveChat([
    { type: 'context', context: {} },
    { type: 'delta', text: 'Use a map.\n\n```python\nseen = {}\n```' },
    { type: 'done', provider: 'openai', model: 'gpt-6-luna' },
  ], [
    { type: 'context', context: {} },
    { type: 'delta', text: 'Second take.' },
    { type: 'done', provider: 'openai', model: 'gpt-6-luna' },
  ]);
  await openPanel();
  await ask('How?');
  await waitFor(() => screen.getByText('Use a map.'));

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy answer' })); });
  await waitFor(() => screen.getByRole('button', { name: 'Copied' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy code' })); });
  assert.deepEqual(copied, ['Use a map.\n\n```python\nseen = {}\n```', 'seen = {}\n']);

  // Asking again replaces the answer with a fresh one to the same question.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Answer again' })); });
  await waitFor(() => screen.getByText('Second take.'));
  assert.deepEqual(requests[1].messages, [{ role: 'user', content: 'How?' }]);
  assert.equal(screen.queryByText('Use a map.'), null);

  // Text typed but not sent survives closing the panel.
  const field = () => screen.getByRole('textbox') as HTMLTextAreaElement;
  await act(async () => { fireEvent.change(field(), { target: { value: 'half a thought' } }); });
  await act(async () => { fireEvent.keyDown(field(), { key: 'Escape' }); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI' })); });
  await waitFor(() => assert.equal(field().value, 'half a thought'));
  // Up leaves a draft alone and fills an empty field with the last question.
  await act(async () => { fireEvent.keyDown(field(), { key: 'ArrowUp' }); });
  assert.equal(field().value, 'half a thought');
  await act(async () => { fireEvent.change(field(), { target: { value: '' } }); });
  await act(async () => { fireEvent.keyDown(field(), { key: 'ArrowUp' }); });
  assert.equal(field().value, 'How?');

  // The enlarged size is remembered with the placement.
  const position = () => JSON.parse(localStorage.getItem('leetcode_tracker_chat_position_v1') ?? '{}') as { large?: boolean };
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Enlarge panel' })); });
  assert.equal(screen.getByRole('complementary').getAttribute('data-size'), 'large');
  assert.equal(position().large, true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Restore panel size' })); });
  assert.equal(screen.getByRole('complementary').hasAttribute('data-size'), false);
  assert.equal('large' in position(), false);
  // The enlarged panel fills the window height and still fits a narrow window.
  assert.deepEqual(panelPoint({ ...DEFAULT_CHAT_POSITION, large: true }, { width: 1440, height: 900 }), { left: 696, top: 24 });
  assert.deepEqual(panelPoint({ ...DEFAULT_CHAT_POSITION, large: true }, { width: 700, height: 600 }), { left: 24, top: 24 });
});

it('offers to save a plain answer to the note and to find similar problems', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  mock.method(api, 'getPracticeRecords', async () => ({ total: 0, page: 1, limit: 1, items: [] }));
  const requests = serveChat(answer('Related: 11 and 407.'), answer('Use two pointers.'), [
    { type: 'context', context: { problem: rain } },
    { type: 'action', action: noteCard },
    { type: 'delta', text: 'Confirm to save it.' },
    { type: 'done', provider: 'openai', model: 'gpt-6-luna' },
  ]);
  setChatProblem(rain);
  await openPanel();
  const saveNote = () => screen.queryByRole('button', { name: 'Save to my note' });
  assert.equal(saveNote(), null);
  assert.equal(screen.queryByRole('button', { name: 'Review practice' }), null);

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Find similar problems' })); });
  await waitFor(() => screen.getByText('Related: 11 and 407.'));
  assert.equal(requests[0].messages[0].content, similarPrompt('en', rain));

  await ask('How do I solve it?');
  await waitFor(() => screen.getByText('Use two pointers.'));
  await waitFor(() => assert.equal((saveNote() as HTMLButtonElement).disabled, false));
  assert.equal(saveNote()?.closest('.chat-entry-assistant'), screen.getByText('Use two pointers.').closest('.chat-entry-assistant'));
  await act(async () => { fireEvent.click(saveNote()!); });
  await waitFor(() => screen.getByText('Confirm to save it.'));
  assert.equal(requests[2].messages.at(-1)!.content, saveNotePrompt('en', rain));
  // The answer that proposes the note change is not itself offered for saving.
  assert.ok(screen.getByRole('region', { name: 'Add to the note' }));
  await waitFor(() => screen.getByRole('button', { name: 'Send' }));
  assert.equal(saveNote(), null);

  // Proposing a change takes data access, so the offers go away with it.
  await act(async () => { setChatDataAccess(false); });
  await deleteConversation('#42 Trapping Rain Water');
  assert.equal(screen.queryByRole('button', { name: 'Find similar problems' }), null);
  assert.equal(screen.queryByText(/You confirm each change first/), null);
});

it('names a lookup under earlier text, marks an answer that finished behind a closed panel and confirms a card once', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  let applied = 0;
  mock.method(api, 'applyChatAction', async () => { applied += 1; return { result: {} }; });
  // The answer pauses on a lookup until released.
  let release!: () => void;
  globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encode([{ type: 'context', context: {} }, { type: 'delta', text: 'Let me check.' }, { type: 'tool', name: 'tracker_get_today' }]));
      release = () => {
        controller.enqueue(encode([
          { type: 'delta', text: '\n\nStart with Two Sum.' },
          { type: 'action', action: practiceCard },
          { type: 'done', provider: 'openai', model: 'm' },
        ]));
        controller.close();
      };
    },
  }), { status: 200 })) as typeof fetch;

  await openPanel();
  await ask('What first?');
  // The text so far stays, with what is being read under it.
  await waitFor(() => screen.getByText("Reading today's plan…"));
  assert.ok(screen.getByText('Let me check.'));

  await act(async () => { fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' }); });
  assert.ok(screen.getByRole('button', { name: 'Ask AI (answering)' }));
  await act(async () => { release(); });
  await waitFor(() => screen.getByRole('button', { name: 'Ask AI (new answer)' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI (new answer)' })); });
  await waitFor(() => screen.getByText('Start with Two Sum.'));
  assert.equal(screen.queryByText("Reading today's plan…"), null);

  // Two presses before the card redraws still send one confirmation.
  const record = screen.getByRole('button', { name: 'Record' });
  await act(async () => { fireEvent.click(record); fireEvent.click(record); });
  await waitFor(() => screen.getByText('Recorded'));
  assert.equal(applied, 1);

  // Once read, the launcher is plain again.
  await act(async () => { fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' }); });
  assert.ok(screen.getByRole('button', { name: 'Ask AI' }));

  // A decided note change is stored without the text it carried; an open one keeps it.
  const entry = (state: 'applied' | 'pending') => ({ id: state, role: 'assistant' as const, content: 'Confirm it.', state: 'done' as const, changes: [{ ...noteCard, id: state, state }] });
  saveChatState({ current: GENERAL_THREAD, threads: { general: { ...GENERAL_THREAD, usedAt: Date.now(), entries: [entry('applied'), entry('pending')] } } });
  const kept = loadChatState().threads.general.entries.map(item => item.changes![0].args);
  assert.deepEqual(kept.map(args => 'content' in args), [false, true]);
  assert.equal(kept[0].heading, 'Pitfalls');
});

it('lets a proposal be adjusted before confirming and an applied change be taken back', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const applied: Array<{ name: string; args: Record<string, unknown> }> = [];
  const practiceUndo = { kind: 'practices' as const, records: [{ id: 'r1', revision: 1 }] };
  const noteUndo = { kind: 'note' as const, frontendId: '42', content: '## Idea', expectedContentHash: 'hash-2' };
  mock.method(api, 'applyChatAction', async (input: { name: string; args: Record<string, unknown> }) => {
    applied.push(input);
    return { result: {}, undo: input.name === 'tracker_patch_note' ? noteUndo : practiceUndo };
  });
  const undone: unknown[] = [];
  mock.method(api, 'undoChatAction', async (undo: { kind: string }) => {
    undone.push(undo);
    if (undo.kind === 'note') throw new ApiError(409, 'CHAT_UNDO_STALE', 'This data changed after the change was applied, so it was not undone automatically.');
    return { ok: true as const };
  });
  const requests = serveChat([
    { type: 'context', context: {} },
    { type: 'action', action: practiceCard },
    { type: 'action', action: noteCard },
    { type: 'delta', text: 'Confirm the cards to save these.' },
    { type: 'done', provider: 'openai', model: 'gpt-6-luna' },
  ], answer('ok'));
  const changed = mock.fn();
  await act(async () => { render(<ChatLauncher lang="en" onOpenAiSettings={() => {}} onDataChanged={changed} />); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI' })); });
  await waitFor(() => screen.getByRole('complementary'));
  await ask('Log #1 and note the pitfall.');
  await waitFor(() => screen.getByText('Confirm the cards to save these.'));
  const card = (name: string) => within(screen.getByRole('region', { name }));
  const press = async (name: string, label: string) => { await act(async () => { fireEvent.click(card(name).getByRole('button', { name: label })); }); };

  // The practice card turns into its own fields; a value the tracker would refuse cannot be sent.
  await press('Record an attempt', 'Edit');
  const attempt = within(card('Record an attempt').getByRole('group', { name: '#1 Two Sum' }));
  const minutes = attempt.getByRole('spinbutton', { name: 'Duration in minutes' }) as HTMLInputElement;
  assert.equal((attempt.getByRole('combobox', { name: 'Result' }) as HTMLSelectElement).value, 'independent');
  assert.equal(minutes.value, '20');
  await act(async () => { fireEvent.change(attempt.getByRole('combobox', { name: 'Result' }), { target: { value: 'assisted' } }); });
  await act(async () => { fireEvent.change(minutes, { target: { value: '0' } }); });
  assert.equal((card('Record an attempt').getByRole('button', { name: 'Record' }) as HTMLButtonElement).disabled, true);
  await act(async () => { fireEvent.change(minutes, { target: { value: '35' } }); });
  await press('Record an attempt', 'Record');
  await waitFor(() => card('Record an attempt').getByText('Recorded'));
  // Only the adjusted values differ from the proposal; the rest, such as the operation ID, is kept.
  const proposed = (practiceCard.args.records as Array<Record<string, unknown>>)[0];
  assert.deepEqual(applied[0], { name: practiceCard.name, args: { ...practiceCard.args, records: [{ ...proposed, completed: true, outcome: 'assisted', durationMinutes: 35 }] } });
  assert.match(card('Record an attempt').getByRole('listitem').textContent ?? '', /solved with help · 35 min/);

  // Edits can be discarded, which leaves the proposal as it was.
  const noteText = () => card('Add to the note').getByRole('textbox', { name: 'Text to be written' }) as HTMLTextAreaElement;
  await press('Add to the note', 'Edit');
  await act(async () => { fireEvent.change(noteText(), { target: { value: 'Thrown away.' } }); });
  await press('Add to the note', 'Discard edits');
  assert.equal(card('Add to the note').getByText('right max').tagName, 'STRONG');
  await press('Add to the note', 'Edit');
  assert.equal(noteText().value, noteCard.args.content);
  await act(async () => { fireEvent.change(noteText(), { target: { value: '   ' } }); });
  assert.equal((card('Add to the note').getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled, true);
  await act(async () => { fireEvent.change(noteText(), { target: { value: 'My own wording.' } }); });
  await press('Add to the note', 'Add');
  await waitFor(() => card('Add to the note').getByText('Saved to the note'));
  assert.deepEqual(applied[1], { name: noteCard.name, args: { ...noteCard.args, content: 'My own wording.' } });
  assert.equal(changed.mock.callCount(), 2);

  // An applied change is taken back with what its receipt said, and the views reload again.
  await press('Record an attempt', 'Undo');
  await waitFor(() => card('Record an attempt').getByText('Undone. The data is as it was before.'));
  assert.deepEqual(undone, [practiceUndo]);
  assert.equal(changed.mock.callCount(), 3);
  assert.equal(card('Record an attempt').queryByRole('button'), null);
  // A change the data has moved past stays applied, says why, and stops offering the undo.
  await press('Add to the note', 'Undo');
  await waitFor(() => assert.match(card('Add to the note').getByRole('alert').textContent ?? '', /^This data changed after it was saved, so it was not undone\./));
  assert.ok(card('Add to the note').getByText('Saved to the note'));
  assert.equal(card('Add to the note').queryByRole('button'), null);
  assert.equal(changed.mock.callCount(), 3);

  // The model hears what the user did with each proposal.
  await ask('Thanks');
  await waitFor(() => assert.equal(requests.length, 2));
  assert.equal(requests[1].messages[1].content, [
    'Confirm the cards to save these.',
    '',
    '[Proposed change tracker_create_practices: the user confirmed it, then undid it; nothing changed]',
    '[Proposed change tracker_patch_note: the user edited its values, then confirmed it and it was applied]',
  ].join('\n'));

  // An undo that was used or refused is not stored again.
  await waitFor(() => screen.getByText('ok'));
  await waitFor(() => assert.ok(storedJson()?.includes('undone')));
  assert.doesNotMatch(storedJson()!, /"undo":|hash-2/);
  // A stored undo survives a restart for an applied change, including one caught mid-undo.
  // Other states and malformed details do not get one.
  const storeChanges = (changes: unknown[]) => seedStored(JSON.stringify({ current: { key: 'general' }, threads: [{ key: 'general', usedAt: Date.now(), entries: [
    { id: 'a', role: 'assistant', content: 'Confirm it.', state: 'done', changes },
  ] }] }));
  storeChanges([
    { ...practiceCard, state: 'undoing', undo: practiceUndo },
    { ...practiceCard, id: 'p2', state: 'applied', undo: practiceUndo },
    { ...practiceCard, id: 'p3', state: 'pending', undo: practiceUndo },
    { ...practiceCard, id: 'p4', state: 'applied', undo: { kind: 'unknown' } },
  ]);
  assert.deepEqual(loadChatState().threads.general.entries[0].changes, [
    { ...practiceCard, state: 'applied', undoOutcomeUnknown: true, undo: practiceUndo },
    { ...practiceCard, id: 'p2', state: 'applied', undo: practiceUndo },
    { ...practiceCard, id: 'p3', state: 'pending' },
    { ...practiceCard, id: 'p4', state: 'applied' },
  ]);
  // Saving keeps a small undo and leaves out one that holds a long earlier note.
  const longNote = { kind: 'note' as const, frontendId: '42', content: 'x'.repeat(30_000), expectedContentHash: 'hash-3' };
  const loaded = loadChatState();
  const entry = loaded.threads.general.entries[0];
  saveChatState({ ...loaded, threads: { general: { ...loaded.threads.general, entries: [{ ...entry, changes: [
    { ...practiceCard, state: 'applied', undo: practiceUndo },
    { ...practiceCard, id: 'n1', state: 'applied', undo: longNote },
  ] }] } } });
  assert.deepEqual(loadChatState().threads.general.entries[0].changes, [
    { ...practiceCard, state: 'applied', undo: practiceUndo },
    { ...practiceCard, id: 'n1', state: 'applied' },
  ]);
});

it('opens a problem conversation from a row and follows the problem a timer starts on', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const requests = serveChat(answer('ok'));
  const { AskAiButton } = await import('../apps/web/src/components/AskAiButton.tsx');
  const { startTimer, TIMER_CHANGE_EVENT } = await import('../apps/web/src/timer-service.ts');

  // A row hands over its problem without a question; a view without the chat offers nothing.
  const askAi = mock.fn();
  const workspace = { revision: 0, timezone: 'UTC', navigate() {}, notifyMutation() {}, openPractice() {} };
  const row = (value: typeof workspace & { askAi?: typeof askAi }) => (
    <WorkspaceContext.Provider value={value}><AskAiButton lang="en" frontendId="15" title="3Sum" /></WorkspaceContext.Provider>
  );
  const view = render(row({ ...workspace, askAi }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI about #15' })); });
  assert.deepEqual(askAi.mock.calls[0].arguments, [{ problem: threeSum }]);
  view.rerender(row(workspace));
  assert.equal(screen.queryByRole('button', { name: 'Ask AI about #15' }), null);
  view.unmount();

  // The panel opens on that problem and sends nothing.
  const launcher = (ask?: Parameters<typeof ChatLauncher>[0]['ask']) => <ChatLauncher lang="en" onOpenAiSettings={() => {}} ask={ask} />;
  let chat!: ReturnType<typeof render>;
  await act(async () => { chat = render(launcher()); });
  await act(async () => { chat.rerender(launcher({ id: 1, problem: threeSum })); });
  await waitFor(() => screen.getByRole('heading', { name: '#15 3Sum' }));
  await waitFor(() => screen.getByRole('button', { name: 'Give me a hint' }));
  assert.equal(requests.length, 0);

  // Starting a timer on another problem brings that problem's conversation up.
  await act(async () => {
    startTimer(rain);
    window.dispatchEvent(new dom.window.CustomEvent(TIMER_CHANGE_EVENT));
  });
  await waitFor(() => screen.getByRole('heading', { name: '#42 Trapping Rain Water' }));
  // A later timer event for the same problem does not pull the user back from another conversation.
  await openHistory();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start a general conversation' })); });
  await act(async () => { window.dispatchEvent(new dom.window.CustomEvent(TIMER_CHANGE_EVENT)); });
  assert.ok(screen.getByRole('heading', { name: 'General' }));
});

const { applyDraft, draftOf } = await import('../apps/web/src/chat/chat-changes.ts');

it('names the provider in use after Settings change, and sends each question to the one it names', async () => {
  const status = mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const requests = serveChat(
    [{ type: 'context', context: {} }, { type: 'error', error: 'CHAT_PROVIDER_CHANGED', message: 'The AI provider settings changed. Ask again to use the current provider.' }],
    answer('ok'),
  );
  const workspace = (revision: number) => ({ revision, timezone: 'UTC', navigate() {}, notifyMutation() {}, openPractice() {} });
  const launcher = (revision: number) => (
    <WorkspaceContext.Provider value={workspace(revision)}><ChatLauncher lang="en" onOpenAiSettings={() => {}} /></WorkspaceContext.Provider>
  );
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(launcher(0)); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask AI' })); });
  await screen.findByRole('button', { name: /Choose model · OpenAI · gpt-6-luna/ });

  // Saving AI settings while the panel stays open bumps the workspace revision.
  status.mock.mockImplementation(async () => ({ configured: true, provider: 'deepseek', model: 'deepseek-flash' }) as never);
  await act(async () => { view.rerender(launcher(1)); });
  await screen.findByRole('button', { name: /Choose model · DeepSeek · deepseek-flash/ });
  assert.ok(screen.getByText('What goes to DeepSeek'));

  // Changed elsewhere without the panel noticing: the server refuses, and the panel reads it again.
  status.mock.mockImplementation(async () => ({ configured: true, provider: 'gemini', model: 'models/gemini-4-hydrogen' }) as never);
  await ask('Explain');
  await waitFor(() => screen.getByRole('alert'));
  assert.equal(requests[0].provider, 'deepseek');
  assert.match(screen.getByRole('alert').textContent ?? '', /provider in Settings changed/);
  await screen.findByRole('button', { name: /Choose model · Gemini · gemini-4-hydrogen/ });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  await waitFor(() => screen.getByText('ok'));
  assert.equal(requests[1].provider, 'gemini');

  // Coming back to the window reads it again too.
  status.mock.mockImplementation(async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }) as never);
  await act(async () => { fireEvent.focus(window); });
  await screen.findByRole('button', { name: /Choose model · OpenAI · gpt-6-luna/ });
});

it('sends a preset about the problem it was asked about, even once another one is shown', async () => {
  let resolveStatus!: (value: unknown) => void;
  mock.method(api, 'getChatStatus', () => new Promise(resolve => { resolveStatus = resolve; }));
  const requests = serveChat(answer('ok'));
  await act(async () => {
    render(<ChatLauncher lang="en" onOpenAiSettings={() => {}} ask={{ id: 1, problem: threeSum, action: { kind: 'hint' } }} />);
  });
  await waitFor(() => screen.getByRole('heading', { name: '#15 3Sum' }));
  // The user opens another note before the provider status arrives.
  await act(async () => { setChatProblem(rain); });
  await waitFor(() => screen.getByRole('heading', { name: '#42 Trapping Rain Water' }));
  await act(async () => { resolveStatus({ configured: true, provider: 'openai', model: 'gpt-6-luna' }); });

  await waitFor(() => assert.equal(requests.length, 1));
  assert.deepEqual(requests[0], { messages: [{ role: 'user', content: hintPrompt(1, 'en', threeSum) }], preset: 'hint', context: { frontendId: '15' }, lang: 'en', provider: 'openai' });
  // The answer lands in the conversation of #15; the one in view stays the one the user chose.
  assert.ok(screen.getByRole('heading', { name: '#42 Trapping Rain Water' }));
  assert.equal(screen.queryByText(hintPrompt(1, 'en', threeSum)), null);
  await openHistory();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^#15 3Sum/ })); });
  await waitFor(() => screen.getByText('ok'));
  assert.equal(screen.getByText(hintPrompt(1, 'en', threeSum)).tagName, 'P');
});

it('keeps a confirmed change and its undo when an interrupted answer is asked again', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const practiceUndo = { kind: 'practices' as const, records: [{ id: 'r1', revision: 1 }] };
  mock.method(api, 'applyChatAction', async () => ({ result: {}, undo: practiceUndo }));
  const requests = serveChat(
    [
      { type: 'context', context: {} },
      { type: 'action', action: practiceCard },
      { type: 'delta', text: 'Recording that.' },
      { type: 'error', error: 'CHAT_INTERRUPTED', message: 'The answer was interrupted.' },
    ],
    [{ type: 'context', context: {} }, { type: 'delta', text: 'It is recorded.' }, { type: 'done', provider: 'openai', model: 'gpt-6-luna' }],
  );
  await openPanel();
  await ask('Log #1');
  await waitFor(() => screen.getByRole('alert'));
  const card = () => within(screen.getByRole('region', { name: 'Record an attempt' }));
  await act(async () => { fireEvent.click(card().getByRole('button', { name: 'Record' })); });
  await waitFor(() => card().getByText('Recorded'));

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  await waitFor(() => screen.getByText('It is recorded.'));
  // The interrupted answer stays with its card, which still offers the undo.
  assert.equal(screen.getByText('Recording that.').tagName, 'P');
  assert.ok(card().getByRole('button', { name: 'Undo' }));
  // The model hears that the change was applied, then the same question again.
  assert.deepEqual(requests[1].messages.map(message => message.role), ['user', 'assistant', 'user']);
  assert.match(requests[1].messages[1].content, /tracker_create_practices: the user confirmed it and it was applied/);
  assert.equal(requests[1].messages[2].content, 'Log #1');
});

it('changes only the values the user adjusted on a practice card', () => {
  const card = { ...practiceCard, args: { ...practiceCard.args, records: [{ questionFrontendId: '1', completed: true, durationMinutes: 20 }] } };
  const draft = draftOf(card);
  assert.ok(draft?.kind === 'practices');
  // A solved attempt with no stated outcome is shown as solved independently.
  assert.equal(draft.attempts[0].outcome, 'independent');
  const records = (attempt: Partial<(typeof draft.attempts)[number]>) =>
    applyDraft(card, { kind: 'practices', attempts: [{ ...draft.attempts[0], ...attempt }] })?.records;
  // Changing the minutes alone does not state an outcome the user never chose.
  assert.deepEqual(records({ minutes: '25' }), [{ questionFrontendId: '1', completed: true, durationMinutes: 25 }]);
  assert.deepEqual(records({}), card.args.records);
  assert.deepEqual(records({ outcome: 'assisted' }), [{ questionFrontendId: '1', completed: true, outcome: 'assisted', durationMinutes: 20 }]);
  assert.deepEqual(records({ outcome: 'unsolved', minutes: '' }), [{ questionFrontendId: '1', completed: false, outcome: 'unsolved', durationMinutes: null }]);
});

it('keeps conversations another tab stored, both when storing and while open', async () => {
  const now = Date.now();
  const entry = (content: string) => ({ id: content, role: 'user' as const, content, state: 'done' as const });
  const thread = (frontendId: string, content: string) => ({ ...problemThread({ frontendId }), entries: [entry(content)], usedAt: now });
  /** Store what a tab changed since it last stored or adopted `base`. */
  const store = (base: ChatState['threads'], threads: ChatState['threads']) => api.saveChatThreads(changedThreads(base, threads));

  // Two tabs start from the same stored state and each asks about another problem.
  saveChatState({ threads: { general: { ...GENERAL_THREAD, entries: [entry('shared')], usedAt: now - 10 } }, current: GENERAL_THREAD });
  const tabA = loadChatState(now).threads;
  const tabB = loadChatState(now).threads;
  const a: ChatState['threads'] = { ...tabA, 'problem:1': thread('1', 'about one') };
  await store(tabA, a);
  await store(tabB, { ...tabB, 'problem:42': thread('42', 'about forty-two') });
  assert.deepEqual(Object.keys(loadChatState(now).threads).sort(), ['general', 'problem:1', 'problem:42']);
  // A conversation one tab deleted stays deleted, and the other tab's stays.
  const { general: _general, ...withoutGeneral } = a;
  await store(a, withoutGeneral);
  assert.deepEqual(Object.keys(loadChatState(now).threads).sort(), ['problem:1', 'problem:42']);

  // An unchanged copy of this tab's own conversation is not adopted, so an undo held only in memory survives.
  const practiceUndo = { kind: 'practices' as const, records: [{ id: 'r1', revision: 1 }] };
  const applied = { ...thread('1', 'Log it'), entries: [
    { id: 'r', role: 'assistant' as const, content: 'Done.', state: 'done' as const, changes: [{ ...practiceCard, state: 'applied' as const, undo: practiceUndo }] },
  ] };
  const mine = { 'problem:1': applied };
  saveChatState({ threads: mine, current: GENERAL_THREAD });
  assert.equal(mergeChatThreads(mine, mine, loadChatState().threads), mine);

  // An open panel picks up what another tab stores, and its own next write keeps it.
  localStorage.clear();
  database.clear();
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  serveChat(answer('ok'));
  await openPanel();
  database.set('problem:42', storedThread(thread('42', 'from the other tab')));
  await act(async () => { window.dispatchEvent(new dom.window.StorageEvent('storage', { key: CHAT_SAVED_KEY })); });
  await ask('Mine');
  await waitFor(() => screen.getByText('ok'));
  await waitFor(() => assert.deepEqual(Object.keys(loadChatState().threads).sort(), ['general', 'problem:42']));
  await openHistory();
  assert.ok(screen.getByRole('button', { name: /^#42/ }));
});

it('keeps a completed conversation when another tab signals during a delayed save', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  const save = api.saveChatThreads;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const delayed = mock.method(api, 'saveChatThreads', async (input: Parameters<typeof save>[0]) => {
    await gate;
    return save(input);
  });
  const requests = serveChat(answer('First answer'), answer('Follow-up answer'));
  await openPanel();
  await ask('First question');
  await waitFor(() => assert.ok(delayed.mock.callCount()));
  try {
    const other = problemThread(rain);
    database.set(other.key, { ...other, usedAt: Date.now(), entries: [
      { id: 'other', role: 'user', state: 'done', content: 'Other tab' },
    ] });
    await act(async () => { window.dispatchEvent(new dom.window.StorageEvent('storage', { key: CHAT_SAVED_KEY })); });
    assert.ok(screen.queryByText('First answer'));
  } finally {
    await act(async () => { resume(); });
  }
  await ask('Follow-up question');
  await screen.findByText('Follow-up answer');
  assert.deepEqual(requests[1].messages.map(entry => entry.content), ['First question', 'First answer', 'Follow-up question']);
  assert.deepEqual(loadChatState().threads.general.entries.map(entry => entry.content),
    ['First question', 'First answer', 'Follow-up question', 'Follow-up answer']);
  assert.ok(loadChatState().threads['problem:42']);
});

it('recovers an automatic write receipt when reopened before the answer finishes', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  setChatWritePermission('full');
  let transport!: ReadableStreamDefaultController<Uint8Array>;
  let durableAtDispatch = false;
  globalThis.fetch = async () => {
    durableAtDispatch = loadChatState().threads.general?.entries.at(-1)?.writeOutcomeUnknown === true;
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      transport = controller;
      controller.enqueue(encode([{ type: 'action-applied', action: practiceCard,
        undo: { kind: 'practices', records: [{ id: 'record', revision: 1 }] } }]));
    } }));
  };
  await openPanel();
  await ask('Record this attempt automatically');
  await screen.findByText('Recorded');
  try {
    assert.ok(durableAtDispatch);
    await waitFor(() => assert.equal(loadChatState().threads.general?.entries.at(-1)?.changes?.[0].state, 'applied'));
    cleanup();
    await openPanel();
    await screen.findByText('Recorded');
    assert.ok(screen.getByRole('button', { name: 'Undo' }));
    assert.equal(screen.queryByRole('button', { name: 'Ask again' }), null);
    assert.equal(screen.queryByRole('button', { name: 'Edit and ask again' }), null);
  } finally {
    await act(async () => { transport.close(); });
  }
});

it('retries an automatic-write question only after its history can be saved', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  setChatWritePermission('full');
  const save = api.saveChatThreads;
  let offline = true;
  mock.method(api, 'saveChatThreads', async (input: Parameters<typeof save>[0]) => {
    if (offline) throw new Error('Unavailable storage');
    return save(input);
  });
  const requests = serveChat(answer('Resumed'));
  await openPanel();
  await ask('Record an attempt');
  const retry = await screen.findByRole('button', { name: 'Try again' });
  assert.equal(requests.length, 0);
  offline = false;
  await act(async () => { fireEvent.click(retry); });
  await screen.findByText('Resumed');
  assert.equal(requests.length, 1);
  assert.deepEqual(loadChatState().threads.general.entries.map(entry => entry.content), ['Record an attempt', 'Resumed']);
});

it('can retry saving a completed conversation without repeating the question', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  const save = api.saveChatThreads;
  let offline = true;
  mock.method(api, 'saveChatThreads', async (input: Parameters<typeof save>[0]) => {
    if (offline) throw new Error('Storage unavailable');
    return save(input);
  });
  const requests = serveChat(answer('Completed answer'));
  await openPanel();
  await ask('Last question');
  const retry = await screen.findByRole('button', { name: 'Retry saving history' });
  assert.equal(loadChatState().threads.general, undefined);
  offline = false;
  await act(async () => { fireEvent.click(retry); });
  cleanup();
  await openPanel();
  await screen.findByText('Completed answer');
  assert.equal(requests.length, 1);
});

it('reports an unknown undo after SQLite revokes a record and the receipt is lost', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { CatalogStore } = await import('../packages/database/src/store.ts');
  const { buildApp } = await import('../apps/server/src/app.ts');
  const db = new DatabaseSync(':memory:');
  const store = new CatalogStore(db, { skipBackup: true });
  const app = await buildApp({ store, disableStatic: true });
  t.after(async () => { await app.close(); db.close(); });
  await store.importJsonl(JSON.stringify({ id: '1', title: 'Fixture', difficulty: 'Easy' }));
  await store.updateSettings({ timezone: 'UTC' });
  const { name, args } = practiceCard;
  const applied = await app.inject({ method: 'POST', url: '/api/v1/chat/actions', payload: { name, args } });
  assert.equal(applied.statusCode, 200, applied.body);
  const { undo } = applied.json();
  saveChatState({ current: GENERAL_THREAD, threads: { general: { ...GENERAL_THREAD, usedAt: Date.now(), entries: [
    { id: 'q', role: 'user', state: 'done', content: 'Record an attempt' },
    { id: 'a', role: 'assistant', state: 'done', content: 'Attempt reviewed', changes: [{ ...practiceCard, state: 'applied', undo }] },
  ] } } });
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  const statuses: number[] = [];
  mock.method(api, 'undoChatAction', async (payload: Parameters<typeof api.undoChatAction>[0]) => {
    const result = await app.inject({ method: 'POST', url: '/api/v1/chat/actions/undo', payload });
    statuses.push(result.statusCode);
    if (result.statusCode === 200) throw new Error('Lost undo receipt');
    const error = result.json();
    throw new ApiError(result.statusCode, error.error, error.message);
  });
  const requests = serveChat(answer('Check Records'));
  await openPanel();
  const button = await screen.findByRole('button', { name: 'Undo' });
  await act(async () => { fireEvent.click(button); });
  await screen.findByText(/No undo receipt arrived/);
  assert.equal(store.queryPracticeRecords().total, 0);
  cleanup();
  await openPanel();
  const retry = await screen.findByRole('button', { name: 'Retry original undo' });
  assert.ok(!screen.queryByText('Recorded'));
  await act(async () => { fireEvent.click(retry); });
  await waitFor(() => assert.deepEqual(statuses, [200, 409]));
  await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'Retry original undo' })));
  assert.ok(screen.getByText(/No undo receipt arrived/));
  await ask('What happened?');
  assert.match(requests[0].messages[1].content, /undo outcome is unknown/i);
  assert.equal(store.queryPracticeRecords({ status: 'revoked' }).total, 1);
});

it('waits for the stored conversations before asking, so a question continues its history', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  saveChatState({ current: GENERAL_THREAD, threads: { general: { ...GENERAL_THREAD, usedAt: Date.now(), entries: [
    { id: 'q', role: 'user', content: 'Earlier', state: 'done' },
    { id: 'a', role: 'assistant', content: 'Before', state: 'done' },
  ] } } });
  let release!: () => void;
  readStored.mock.mockImplementation(() => new Promise(resolve => { release = () => resolve({ threads: [...database.values()] as never }); }));
  const requests = serveChat(answer('ok'));
  await openPanel();
  await ask('Next');
  assert.equal(requests.length, 0);
  await act(async () => { release(); });
  await waitFor(() => assert.equal(requests.length, 1));
  assert.deepEqual(requests[0].messages.map(message => message.content), ['Earlier', 'Before', 'Next']);
  // The stored turns are kept, not replaced by a conversation that starts at the new question.
  await waitFor(() => assert.equal(loadChatState().threads.general.entries.length, 4));
});

const { commandQuery, matchCommands } = await import('../apps/web/src/chat/chat-commands.ts');
const { conversationMarkdown, examplePrompt, quizPrompt } = await import('../apps/web/src/chat/chat-presets.ts');
const { editableQuestion } = await import('../apps/web/src/chat/useChat.ts');

/** A general answer: no problem attached. */
const reply = (text: string): ChatStreamEvent[] => [
  { type: 'context', context: {} },
  { type: 'delta', text },
  { type: 'done', provider: 'openai', model: 'gpt-6-luna' },
];
const options = () => screen.queryAllByRole('option').map(option => option.textContent);
const field = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const type = (text: string) => act(async () => { fireEvent.change(field(), { target: { value: text } }); });
const press = (key: string) => act(async () => { fireEvent.keyDown(field(), { key }); });

it('keeps the draft and waits for an explicit send after a history read fails', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  const previous: ChatEntry[] = [{ id: 'earlier', role: 'user', content: 'Earlier question', state: 'done' }];
  saveChatState({ current: GENERAL_THREAD, threads: { general: { ...GENERAL_THREAD, usedAt: Date.now(), entries: previous } } });
  let failRead!: (reason: Error) => void;
  readStored.mock.mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject; }));
  const calls = serveChat(reply('Continued answer'));
  await openPanel();
  await ask('Continue the previous question');
  await act(async () => { failRead(new Error('History offline')); });
  assert.equal(calls.length, 0);
  assert.deepEqual(loadChatState().threads.general.entries, previous);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry loading history' })); });
  await screen.findByText('Earlier question');
  assert.equal(field().value, 'Continue the previous question');
  assert.equal(calls.length, 0);
  await press('Enter');
  await screen.findByText('Continued answer');
  assert.deepEqual(calls[0].messages.map(turn => turn.content), ['Earlier question', 'Continue the previous question']);
  assert.equal(loadChatState().threads.general.entries.length, 3);
});

it('persists a confirmation before dispatch and retries the frozen practice after restart', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { CatalogStore } = await import('../packages/database/src/store.ts');
  const { buildApp } = await import('../apps/server/src/app.ts');
  const db = new DatabaseSync(':memory:');
  const store = new CatalogStore(db, { skipBackup: true });
  const app = await buildApp({ store, disableStatic: true });
  t.after(async () => { await app.close(); db.close(); });
  await store.importJsonl(JSON.stringify({ id: '1', title: 'Synthetic problem', difficulty: 'Easy' }));
  await store.updateSettings({ timezone: 'UTC' });
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  let dropReceipt = true;
  const calls = mock.method(api, 'applyChatAction', async (payload: Parameters<typeof api.applyChatAction>[0]) => {
    const thread = database.get('general') as ChatState['threads'][string];
    const storedCard = thread.entries.at(-1)?.changes?.[0];
    assert.equal(storedCard?.state, 'applying');
    assert.deepEqual(storedCard.args, payload.args);
    const receipt = await app.inject({ method: 'POST', url: '/api/v1/chat/actions', payload });
    assert.equal(receipt.statusCode, 200, receipt.body);
    if (dropReceipt) {
      dropReceipt = false;
      throw new Error('Synthetic lost response');
    }
    return receipt.json();
  });
  serveChat([{ type: 'action', action: practiceCard }, ...reply('Review this record')]);
  await openPanel();
  await ask('Save my practice');
  const card = () => within(screen.getByRole('region', { name: 'Record an attempt' }));
  await act(async () => { fireEvent.click(card().getByRole('button', { name: 'Edit' })); });
  fireEvent.change(card().getByRole('spinbutton'), { target: { value: '33' } });
  await act(async () => { fireEvent.click(card().getByRole('button', { name: 'Record' })); });
  await screen.findByRole('button', { name: 'Retry original record' });
  const records = () => store.queryPracticeRecords().items.map(row => [row.id, row.durationMinutes]);
  const original = records();
  assert.equal(original.length, 1);
  assert.equal(original[0][1], 33);
  cleanup();
  await openPanel();
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(screen.queryByRole('button', { name: 'Edit and ask again' }), null);
  assert.deepEqual(card().getAllByRole('button').map(button => button.textContent), ['Retry original record']);
  await act(async () => { fireEvent.click(card().getByRole('button', { name: 'Retry original record' })); });
  await card().findByText('Recorded');
  assert.deepEqual(calls.mock.calls[1].arguments, calls.mock.calls[0].arguments);
  assert.deepEqual(records(), original);
});

it('checkpoints an older visible card and retains its unresolved attempt under both storage limits', async () => {
  const entries: ChatEntry[] = Array.from({ length: 80 }, (_, n) => ({
    id: String(n), role: n % 2 ? 'assistant' : 'user', content: 'Turn ' + n, state: 'done',
  }));
  entries[1].changes = [{ ...practiceCard, state: 'pending' }];
  const thread = { ...GENERAL_THREAD, usedAt: Date.now(), entries };
  saveChatState({ current: GENERAL_THREAD, threads: { general: thread } });
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  const apply = mock.method(api, 'applyChatAction', async () => { throw new Error('Synthetic lost receipt'); });
  serveChat(reply('Newest reply'));
  await openPanel();
  await ask('Another exchange');
  await screen.findByText('Newest reply');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Record' })); });
  await screen.findByRole('button', { name: 'Retry original record' });
  assert.equal(apply.mock.callCount(), 1);
  const stored = loadChatState().threads.general;
  assert.equal(stored.entries.length, 80);
  assert.equal(stored.entries[1].changes?.[0].state, 'unconfirmed');
  const large = storedThread({ ...stored, entries: stored.entries.map((entry, i) =>
    i < 2 ? entry : { ...entry, content: entry.content + 'x'.repeat(32_000) }) });
  assert.ok(large.entries.length < stored.entries.length);
  assert.ok(JSON.stringify(large.entries).length <= 1_800_000);
  assert.deepEqual(large.entries.slice(0, 2), stored.entries.slice(0, 2));
  assert.equal(large.entries.at(-1)?.id, stored.entries.at(-1)?.id);
});

it('keeps a refused goal change editable or dismissible and distinguishes older lost receipts', async () => {
  const { isChatActionRefusal } = await import('../apps/web/src/chat/chat-changes.ts');
  for (const code of ['GOAL_LIST_NOT_FOUND', 'STALE_FAVORITE_FOLDER', 'TIMEZONE_REQUIRED']) assert.ok(isChatActionRefusal(code));
  for (const code of ['DESKTOP_IPC_ERROR', 'STORAGE_ERROR', 'MCP_QUERY_FAILED', 'CHAT_NETWORK']) assert.equal(isChatActionRefusal(code), false);
  const goal: Proposal = { id: 'goal', name: 'tracker_add_to_goal_lists', args: { frontendIds: ['1'], listIds: ['missing'] },
    labels: { problems: { '1': 'Fixture' }, lists: { missing: 'Old list' }, folders: {} } };
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'm' }));
  mock.method(api, 'applyChatAction', async () => { throw new ApiError(409, 'GOAL_LIST_NOT_FOUND', 'GOAL_LIST_NOT_FOUND'); });
  serveChat([{ type: 'action', action: goal }, ...reply('Review the list')]);
  await openPanel();
  await ask('Add this problem to my list');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
  await screen.findByText('This list was deleted. Reload your lists.');
  assert.ok(screen.getByRole('button', { name: 'Dismiss' }));
  assert.ok(screen.getByRole('button', { name: 'Try again' }));
  assert.equal(loadChatState().threads.general.entries[1].changes?.[0].state, 'failed');
  const legacyCard = { ...practiceCard, state: 'failed', error: { code: 'CHAT_NETWORK', message: 'offline' } };
  const restored = readThreads([{ ...GENERAL_THREAD, entries: [{ id: 'a', role: 'assistant', content: '', changes: [legacyCard] }] }], Date.now());
  assert.equal(restored.general.entries[0].changes?.[0].state, 'unconfirmed');
});

it('tells a command from a question that starts with a slash, and filters by ID, name and keyword', () => {
  assert.equal(commandQuery('/'), '');
  assert.equal(commandQuery('/Hin'), 'hin');
  // A path or a fraction is a question: it has a space, a line break or text before the slash.
  for (const draft of ['', 'hint', '/usr/bin is on my PATH', '/hint\n', 'O(n)/2', ' /hint']) assert.equal(commandQuery(draft), null, draft);

  const commands = [
    { id: 'hint', label: 'Next hint (2/3)', keywords: 'clue 提示' },
    { id: 'complexity', label: 'Analyze complexity', keywords: 'big-o 复杂度' },
    { id: 'copy', label: 'Copy conversation', keywords: 'export 复制' },
  ];
  const ids = (query: string) => matchCommands(commands, query).map(command => command.id);
  assert.deepEqual(ids(''), ['hint', 'complexity', 'copy']);
  // IDs that start with the text come first, then names and keywords that contain it.
  assert.deepEqual(ids('co'), ['complexity', 'copy']);
  assert.deepEqual(ids('c'), ['complexity', 'copy', 'hint']);
  assert.deepEqual(ids('复杂'), ['complexity']);
  assert.deepEqual(ids('nothing'), []);
});

it('runs a command from the list with the keyboard, and closes the list before the panel on Esc', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  mock.method(api, 'getPracticeRecords', async () => ({ total: 0, page: 1, limit: 1, items: [] }));
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  const requests = serveChat(answer('Name the invariant first.'), answer('A path, not a command.'));
  setChatProblem(rain);
  await openPanel();

  // An empty conversation has nothing to copy or clear, and no practice to review.
  await type('/');
  assert.deepEqual(options(), ['Give me a hint/hint', 'Show an example/example', 'Analyze complexity/complexity', 'Quiz me/quiz', 'Find similar problems/similar']);
  const list = screen.getByRole('listbox', { name: 'Commands' });
  assert.equal(field().getAttribute('aria-controls'), list.id);
  assert.equal(field().getAttribute('aria-activedescendant'), screen.getAllByRole('option')[0].id);
  // The arrow keys move through the list and wrap.
  await press('ArrowUp');
  assert.equal(screen.getByRole('option', { selected: true }).textContent, 'Find similar problems/similar');
  await press('ArrowDown');
  assert.equal(screen.getByRole('option', { selected: true }).textContent, 'Give me a hint/hint');

  // Esc closes the list and leaves both the panel and the typed text.
  await type('/qu');
  assert.deepEqual(options(), ['Quiz me/quiz']);
  await press('Escape');
  assert.deepEqual(options(), []);
  assert.ok(screen.getByRole('complementary'));
  assert.equal(field().value, '/qu');
  assert.equal(requests.length, 0);

  // Typing on reopens it; Enter runs the command instead of sending its name.
  await type('/quiz');
  await press('Enter');
  await waitFor(() => screen.getByText('Name the invariant first.'));
  assert.equal(requests[0].messages[0].content, quizPrompt('en', rain));
  assert.equal(field().value, '');
  assert.ok(screen.getByText('Quiz me'));

  // The button opens the same list over a draft, which is kept.
  await type('half a thought');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Commands' })); });
  assert.deepEqual(options().slice(-2), ['Copy conversation/copy', 'Clear conversation/clear']);
  await act(async () => { fireEvent.click(screen.getByRole('option', { name: /Copy conversation/ })); });
  await waitFor(() => screen.getByText('Conversation copied as Markdown'));
  assert.deepEqual(copied, ['# AI chat: #42 Trapping Rain Water\n\n### You\n\nQuiz me\n\n### AI\n\nName the invariant first.\n']);
  assert.equal(field().value, 'half a thought');

  // Text with a slash that is not a command goes out as a question.
  await type('/usr/bin is on my PATH, why?');
  assert.deepEqual(options(), []);
  await press('Enter');
  await waitFor(() => screen.getByText('A path, not a command.'));
  assert.equal(requests[1].messages.at(-1)!.content, '/usr/bin is on my PATH, why?');

  // Clearing from the list keeps the usual way back.
  await type('/clear');
  await press('Enter');
  assert.equal(screen.queryByText('A path, not a command.'), null);
  assert.ok(screen.getByRole('button', { name: 'Undo deletion' }));
  assert.equal(conversationMarkdown([], 'zh', '通用对话'), '# AI 对话: 通用对话\n');
});

it('edits the last question in place, replaces its answer and gives the earlier draft back', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const requests = serveChat(reply('Kept answer.'), reply('Misread answer.'), reply('Corrected answer.'));
  await openPanel();
  await ask('What is a heap?');
  await waitFor(() => screen.getByText('Kept answer.'));
  await ask('Waht is DP?');
  await waitFor(() => screen.getByText('Misread answer.'));

  // Only the last question can be replaced; earlier turns have answers built on them.
  await waitFor(() => assert.equal(screen.getAllByRole('button', { name: 'Edit and ask again' }).length, 1));
  assert.equal(screen.getAllByRole('button', { name: 'Copy question' }).length, 2);
  await type('for later');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Edit and ask again' })); });
  await type('Unsent edit');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close' })); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Ask AI/ })); });
  assert.equal(field().value, 'for later');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Edit and ask again' })); });
  assert.equal(field().value, 'Waht is DP?');
  assert.ok(screen.getByText('Editing your last question. Sending replaces its answer.'));
  assert.equal(screen.getByText('Waht is DP?', { selector: 'p' }).closest('.chat-entry-user')!.hasAttribute('data-editing'), true);

  // Esc ends the edit first and gives the earlier draft back; the panel stays.
  await press('Escape');
  assert.ok(screen.getByRole('complementary'));
  assert.equal(screen.queryByText(/Editing your last question/), null);
  assert.equal(field().value, 'for later');
  assert.equal(requests.length, 2);

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Edit and ask again' })); });
  await type('What is DP?');
  await press('Enter');
  await waitFor(() => screen.getByText('Corrected answer.'));
  // The misread question and its answer are gone from the screen and from what the model sees.
  assert.deepEqual(requests[2].messages.map(turn => turn.content), ['What is a heap?', 'Kept answer.', 'What is DP?']);
  assert.equal(screen.queryByText('Waht is DP?'), null);
  assert.equal(screen.queryByText('Misread answer.'), null);
  assert.equal(field().value, 'for later');
  await waitFor(() => assert.deepEqual(loadChatState().threads.general.entries.map(entry => entry.content),
    ['What is a heap?', 'Kept answer.', 'What is DP?', 'Corrected answer.']));

  // A preset was never typed, and an answer that saved something must stay with its receipt.
  const question: ChatEntry = { id: 'q', role: 'user', content: 'Log it', state: 'done' };
  const kept = { id: 'c', name: 'tracker_add_favorites', args: {}, labels: { problems: {}, folders: {}, lists: {} }, state: 'applied' as const };
  const saved: ChatEntry = { id: 'a', role: 'assistant', content: 'Saved.', state: 'done', changes: [kept] };
  assert.equal(editableQuestion([question, { ...saved, changes: [] }]), question);
  assert.equal(editableQuestion([question, saved]), null);
  assert.equal(editableQuestion([question, { ...saved, changes: [{ ...kept, state: 'pending' }] }]), question);
  assert.equal(editableQuestion([{ ...question, hint: { frontendId: '42', level: 1 } }, { ...saved, changes: [] }]), null);
  assert.equal(editableQuestion([{ ...question, preset: 'quiz' }]), null);
  // An earlier question has later turns built on it.
  assert.equal(editableQuestion([question, { ...saved, changes: [] }, { ...question, id: 'q2', preset: 'quiz' }, { ...saved, id: 'a2', changes: [] }]), null);
  assert.equal(editableQuestion([]), null);
});

it('offers follow-ups after an answer about a problem and names who answered', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  mock.method(api, 'getPracticeRecords', async () => ({ total: 0, page: 1, limit: 1, items: [] }));
  const requests = serveChat(answer('Think about the walls.'), answer('Take [0,1,0,2].'), [
    { type: 'context', context: {} },
    { type: 'delta', text: 'Open it in the tracker.' },
    { type: 'done', source: 'tracker' },
  ]);
  setChatProblem(rain);
  await openPanel();
  const followUps = () => Array.from(document.querySelectorAll('.chat-context .chat-action')).map(button => button.textContent);
  assert.deepEqual(followUps(), []);

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Give me a hint' })); });
  await waitFor(() => screen.getByText('Think about the walls.'));
  // The next rung leads, then two ways to go deeper.
  assert.deepEqual(followUps(), ['Next hint (2/3)', 'Show an example', 'Quiz me']);
  assert.equal(document.querySelector('.chat-answered-by')?.textContent, 'OpenAI · gpt-6-luna');

  await waitFor(() => assert.equal((screen.getByRole('button', { name: 'Show an example' }) as HTMLButtonElement).disabled, false));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show an example' })); });
  await waitFor(() => screen.getByText('Take [0,1,0,2].'));
  assert.equal(requests[1].messages.at(-1)!.content, examplePrompt('en', rain));
  // The follow-up just used makes room for another one.
  assert.deepEqual(followUps(), ['Next hint (2/3)', 'Quiz me', 'Analyze complexity']);

  // An answer that came from the device says so, and keeps that label when stored.
  await ask('Open this problem');
  await waitFor(() => screen.getByText('Open it in the tracker.'));
  const byline = () => Array.from(document.querySelectorAll('.chat-answered-by')).map(node => node.textContent);
  assert.deepEqual(byline(), ['OpenAI · gpt-6-luna', 'OpenAI · gpt-6-luna', 'Local lookup']);
  await waitFor(() => assert.deepEqual(loadChatState().threads['problem:42'].entries.at(-1)!.answeredBy, { source: 'tracker' }));
});

it('searches a long History by problem and by question', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const stored = (frontendId: string, title: string, content: string, usedAt: number) => ({
    ...problemThread({ frontendId, title }), usedAt, entries: [{ id: `q${frontendId}`, role: 'user' as const, content, state: 'done' as const }],
  });
  const now = Date.now();
  const few = [stored('1', 'Two Sum', 'Why a hash map?', now - 1), stored('15', '3Sum', 'How do I skip duplicates?', now - 2),
    stored('42', 'Trapping Rain Water', 'Stack or pointers?', now - 3), stored('70', 'Climbing Stairs', 'Is this Fibonacci?', now - 4),
    stored('200', 'Number of Islands', 'BFS or DFS?', now - 5)];
  saveChatState({ current: GENERAL_THREAD, threads: Object.fromEntries(few.map(thread => [thread.key, thread])) });
  await openPanel();
  await openHistory();
  const history = () => within(screen.getByRole('group', { name: 'Conversation history' }));
  const rows = () => history().queryAllByRole('button', { name: /^#/ }).map(button => button.textContent!.match(/^#\d+/)![0]);
  // A short list is read at a glance.
  assert.deepEqual(rows(), ['#1', '#15', '#42', '#70', '#200']);
  assert.equal(history().queryByRole('searchbox'), null);
  cleanup();

  const more = stored('322', 'Coin Change', 'Top-down or bottom-up?', now - 6);
  saveChatState({ current: GENERAL_THREAD, threads: Object.fromEntries([...few, more].map(thread => [thread.key, thread])) });
  await openPanel();
  await openHistory();
  const search = history().getByRole('searchbox', { name: 'Search conversations' });
  assert.deepEqual(rows(), ['#1', '#15', '#42', '#70', '#200', '#322']);
  await act(async () => { fireEvent.change(search, { target: { value: 'sum' } }); });
  assert.deepEqual(rows(), ['#1', '#15']);
  // The last question is searched too.
  await act(async () => { fireEvent.change(search, { target: { value: 'bottom-UP' } }); });
  assert.deepEqual(rows(), ['#322']);
  await act(async () => { fireEvent.change(search, { target: { value: 'heap' } }); });
  assert.deepEqual(rows(), []);
  assert.ok(history().getByText('No conversation matches “heap”'));
});

it('follows an answer until its question reaches the top, and offers the way back to the latest text', async () => {
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  serveChat(reply('A long answer.'));
  await openPanel();
  const log = screen.getByRole('log');
  // A log 400px tall holding 1000px of text; the question asked next sits 500px down.
  Object.defineProperties(log, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 400 } });
  mock.method(dom.window.HTMLElement.prototype, 'getBoundingClientRect', function (this: HTMLElement) {
    return { top: this.classList.contains('chat-entry-user') ? 500 - log.scrollTop : 0 } as DOMRect;
  });
  const jump = () => screen.queryByRole('button', { name: 'Jump to latest' });

  await ask('Explain it');
  await waitFor(() => screen.getByText('A long answer.'));
  // The view stops with the question at the top, 12px clear of the edge, instead of chasing the end.
  assert.equal(log.scrollTop, 488);
  await act(async () => { fireEvent.scroll(log); });
  assert.ok(jump());

  // The button goes to the end and hands the keyboard back to the field.
  await act(async () => { fireEvent.click(jump()!); });
  assert.equal(log.scrollTop, 600);
  assert.equal(jump(), null);
  assert.equal(document.activeElement, field());

  // Scrolling up to reread is left alone when the conversation changes.
  log.scrollTop = 120;
  await act(async () => { fireEvent.scroll(log); });
  assert.ok(jump());
  await type('a draft');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Enlarge panel' })); });
  assert.equal(log.scrollTop, 120);
});

it('shows the length of a message only as it nears the limit', async () => {
  const { CHAT_MAX_MESSAGE_CHARS } = await import('../packages/contracts/src/chat-limits.ts');
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  await openPanel();
  const counter = () => document.querySelector('.chat-counter');
  await type('x'.repeat(CHAT_MAX_MESSAGE_CHARS * 0.9 - 1));
  assert.equal(counter(), null);
  await type('x'.repeat(CHAT_MAX_MESSAGE_CHARS * 0.9));
  assert.equal(counter()?.textContent, '21,600 / 24,000');
  assert.equal(counter()?.hasAttribute('data-full'), false);
  await type('x'.repeat(CHAT_MAX_MESSAGE_CHARS));
  assert.equal(counter()?.textContent, '24,000 / 24,000');
  assert.equal(counter()?.getAttribute('role'), 'status');
});

const { highlightCode } = await import('../apps/web/src/chat/code-highlight.ts');

it('colours code without changing its text, and leaves unknown languages plain', async () => {
  const marked = (code: string, language?: string) => highlightCode(code, language).filter(token => token.kind).map(token => `${token.kind}:${token.text}`);
  const samples: Array<[string, string | undefined]> = [
    ['def trap(height: list[int]) -> int:\n    # walls "left" and right\n    return 0x1F + 1_000 if height else None\n', 'python'],
    ['"""Docstring with # no comment\nand a second line."""\nname = \'it\\\'s\'', 'py'],
    ['fn longest<\'a>(x: &\'a str) -> &\'a str { let c = \'x\'; x } // done', 'rust'],
    ['const url = "http://example.test"; /* block\ncomment */ let n = `a ${b}`;', 'ts'],
    ['SELECT name FROM users WHERE id = 7 -- by key', 'sql'],
    ['for i in range(n): total += i', undefined],
    ['plain words in a made-up language', 'pseudocode'],
    ['', 'python'],
  ];
  // Whatever is coloured, the tokens join back to the exact input.
  for (const [code, language] of samples) assert.equal(highlightCode(code, language).map(token => token.text).join(''), code, language);

  assert.deepEqual(marked(...samples[0]), [
    'keyword:def', 'comment:# walls "left" and right', 'keyword:return', 'number:0x1F', 'number:1_000', 'keyword:if', 'keyword:else', 'keyword:None',
  ]);
  // A hash inside a string is text, and an escaped quote does not end the string.
  assert.deepEqual(marked(...samples[1]), ['string:"""Docstring with # no comment\nand a second line."""', 'string:\'it\\\'s\'']);
  // A lifetime is not the start of a string; a character literal is one.
  assert.deepEqual(marked(...samples[2]), ['keyword:fn', 'keyword:let', 'string:\'x\'', 'comment:// done']);
  // Slashes inside a string are not a comment.
  assert.deepEqual(marked(...samples[3]), ['keyword:const', 'string:"http://example.test"', 'comment:/* block\ncomment */', 'keyword:let', 'string:`a ${b}`']);
  assert.deepEqual(marked(...samples[4]), ['keyword:SELECT', 'keyword:FROM', 'keyword:WHERE', 'number:7', 'comment:-- by key']);
  assert.deepEqual(marked(...samples[5]), []);
  assert.deepEqual(marked(...samples[6]), []);

  // In an answer the colours are spans inside the block, and copying still yields the source.
  mock.method(api, 'getChatStatus', async () => ({ configured: true, provider: 'openai', model: 'gpt-6-luna' }));
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  serveChat(reply('```rust\nreturn seen  // done\n```\n\nUse `return` sparingly.'));
  await openPanel();
  await ask('Show me');
  await waitFor(() => screen.getByText('// done'));
  assert.equal(screen.getByText('return', { selector: 'pre span' }).className, 'code-keyword');
  assert.equal(screen.getByText('// done').className, 'code-comment');
  // Inline code is prose, not a block to colour.
  assert.equal(screen.getByText('return', { selector: ':not(pre) > code' }).children.length, 0);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy code' })); });
  await waitFor(() => assert.deepEqual(copied, ['return seen  // done\n']));
});
