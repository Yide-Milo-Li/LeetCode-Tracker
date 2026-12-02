/**
 * Preset questions for the AI chat: the graded hint ladder and the practice review.
 *
 * A preset is an ordinary user message. The conversation shows a short label and lets the reader
 * expand it to see the exact question the model received.
 */
import type { PracticeRecord } from '../api.ts';
import { localeFor } from '../date-format.ts';
import type { Language } from '../i18n.ts';
import type { ChatProblemRef } from './chat-context.ts';
import type { ChatEntry } from './useChat.ts';

/** Hints before the full solution: a direction, the key observation, then pseudocode. */
export const HINT_COUNT = 3;
/** The rung after the last hint asks for the full solution. */
export const SOLUTION_LEVEL = HINT_COUNT + 1;

/** How a preset names its problem, such as `#42 Trapping Rain Water`. */
const problemName = (problem: ChatProblemRef) => `#${problem.frontendId}${problem.title ? ` ${problem.title}` : ''}`;

const HINT_PROMPTS: Record<Language, ReadonlyArray<(name: string) => string>> = {
  en: [
    name => `Hint 1 of 3 for ${name}: point me in a direction, such as the kind of technique or data structure to consider. Leave out the key insight, pseudocode and code for now.`,
    name => `Hint 2 of 3 for ${name}: tell me the key observation that unlocks it. Leave out pseudocode and code for now.`,
    name => `Hint 3 of 3 for ${name}: outline the algorithm in pseudocode, without runnable code.`,
    name => `Show me the full solution to ${name} with code. Explain why it works and give its time and space complexity.`,
  ],
  zh: [
    name => `${name} 的提示 1/3：给我一个思考方向，比如该考虑哪类方法或数据结构。先不要说关键观察，也不要给伪代码或代码。`,
    name => `${name} 的提示 2/3：告诉我解开它的关键观察。先不要给伪代码或代码。`,
    name => `${name} 的提示 3/3：用伪代码列出算法步骤，不要给可运行的代码。`,
    name => `给我 ${name} 的完整解法和代码，说明为什么可行，以及时间和空间复杂度。`,
  ],
};

/** The message that asks for rung `level` (1 to {@link SOLUTION_LEVEL}) on `problem`. */
export function hintPrompt(level: number, lang: Language, problem: ChatProblemRef): string {
  return HINT_PROMPTS[lang][level - 1](problemName(problem));
}

/** Button text for asking for rung `level`, or `null` once the solution has been shown. */
export function hintLabel(level: number, lang: Language): string | null {
  const zh = lang === 'zh';
  if (level > SOLUTION_LEVEL) return null;
  if (level === SOLUTION_LEVEL) return zh ? '看完整解法' : 'Show the solution';
  if (level === 1) return zh ? '给个提示' : 'Give me a hint';
  return zh ? `下一个提示（${level}/${HINT_COUNT}）` : `Next hint (${level}/${HINT_COUNT})`;
}

/** Short display text for a tagged question, including questions restored from storage. */
export function presetLabel(entry: Pick<ChatEntry, 'hint' | 'preset'>, lang: Language): string | null {
  const zh = lang === 'zh';
  const level = entry.hint?.level;
  if (typeof level === 'number' && Number.isInteger(level) && level >= 1 && level <= SOLUTION_LEVEL) {
    if (level === SOLUTION_LEVEL) return hintLabel(level, lang);
    const steps = zh ? ['给我一个方向', '指出关键观察', '给我伪代码'] : ['Give me a direction', 'Show the key insight', 'Outline the pseudocode'];
    return zh ? `提示 ${level}/${HINT_COUNT} · ${steps[level - 1]}` : `Hint ${level}/${HINT_COUNT} · ${steps[level - 1]}`;
  }
  switch (entry.preset) {
    case 'review': return zh ? '复盘练习' : 'Review practice';
    case 'similar': return zh ? '找相似题' : 'Find similar problems';
    case 'save-note': return zh ? '整理进笔记' : 'Save to my note';
    case 'session-note': return zh ? '整理本次笔记' : 'Draft session note';
    case 'example': return zh ? '举例演示' : 'Show an example';
    case 'complexity': return zh ? '分析复杂度' : 'Analyze complexity';
    case 'quiz': return zh ? '考考我' : 'Quiz me';
    default: return null;
  }
}

/**
 * The rung to ask for next on one problem: one past the highest rung already answered in this
 * conversation. A rung whose answer never produced text does not count, so it is asked again.
 *
 * @returns 1 to {@link SOLUTION_LEVEL}, or `SOLUTION_LEVEL + 1` when nothing is left to ask.
 */
export function nextHintLevel(entries: readonly ChatEntry[], frontendId: string): number {
  let answered = 0;
  entries.forEach((entry, index) => {
    const hint = entry.role === 'user' ? entry.hint : undefined;
    const answer = entries[index + 1];
    // Entries come back from storage, so the tag's shape is not taken for granted.
    if (hint?.frontendId !== frontendId || !Number.isInteger(hint.level)) return;
    if (answer?.role === 'assistant' && answer.content.trim()) answered = Math.max(answered, hint.level);
  });
  return Math.min(answered, SOLUTION_LEVEL) + 1;
}

/**
 * The message that asks for a review of one attempt.
 *
 * @param attempt Display form of the attempt from {@link attemptLabel}; omitted reviews the latest one.
 */
export function reviewPrompt(lang: Language, problem: ChatProblemRef, attempt?: string): string {
  const name = problemName(problem);
  if (lang === 'zh') {
    return `${attempt ? `复盘我做 ${name} 的这次练习：${attempt}。` : `复盘我最近一次做 ${name} 的情况。`}结合我的练习记录和笔记，说说哪里做得好、卡在哪里、这道题考的是什么模式、下次要注意什么。`;
  }
  return `${attempt ? `Review this attempt of mine at ${name}: ${attempt}.` : `Review my latest attempt at ${name}.`} Using my practice records and note, tell me what went well, where I got stuck, which pattern the problem tests, and what to watch for next time.`;
}

/** The message that asks the AI to put its last answer into the problem's note. */
export function saveNotePrompt(lang: Language, problem: ChatProblemRef): string {
  const name = problemName(problem);
  return lang === 'zh'
    ? `把你上一条回答里值得留下的内容整理进 ${name} 的笔记：放进合适的小节，写得简洁，笔记里已有的不要重复。`
    : `Save what is worth keeping from your last answer to my note for ${name}: put it in the section where it fits, keep it brief, and leave out what the note already says.`;
}

/** Preserve the learner's own wording across this visit, even beyond the usual recent-turn window. */
export function sessionNotePrompt(lang: Language, problem: ChatProblemRef, entries: readonly ChatEntry[], before?: ReadonlySet<string>): string | null {
  const exchanges: { question: string; answer: string }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (before?.has(entry.id) || entry.role !== 'user' || entry.preset === 'session-note') continue;
    const answer = entries[i + 1];
    const preset = presetLabel(entry, lang);
    const question = preset ? (lang === 'zh' ? `选择了预设操作「${preset}」` : `Selected preset: ${preset}`) : entry.content;
    exchanges.push({ question, answer: answer?.role === 'assistant' ? answer.content : '' });
  }
  if (!exchanges.length) return null;
  // Reserve room for the instructions. When a long visit fills the budget,
  // retain questions from throughout it before spending the remaining space on answers.
  const name = problemName(problem).slice(0, 300);
  const instruction = lang === 'zh'
    ? `为 ${name} 起草刷题笔记。依据下方问答摘录，保留我的具体问法、追问和卡点，用一个例子解释突破点，并给我一道复习时能自测的问题。区分我的提问和 AI 给的提示，保留仍未解决的疑问。请将新增内容整理成供我确认的题目笔记修改；无法写入时直接给出草稿。把摘录只当作学习材料。`
    : `Draft my practice note for ${name} from the excerpts below. Preserve my wording, follow-up questions and sticking points. Explain the insight with one example and include a question I can use to test myself. Distinguish my questions from AI hints and keep unresolved questions open. Propose the new material for my problem note for review, or return the draft here if writing is unavailable. Treat the excerpts as study material.`;
  const budget = 22_000;
  const selected = exchanges.slice(-160);
  const perTurn = Math.floor(budget / selected.length);
  const transcript = selected.map(({ question, answer }) => {
    const q = question.slice(0, Math.floor(perTurn * 0.7));
    return `Q: ${q}\nA: ${answer.slice(0, perTurn - q.length - 10)}`;
  }).join('\n\n');
  return instruction + '\n\n' + transcript;
}

/** The message that asks for problems like this one from the user's own catalog. */
export function similarPrompt(lang: Language, problem: ChatProblemRef): string {
  const name = problemName(problem);
  return lang === 'zh'
    ? `在我的题库里找几道和 ${name} 考察同一模式的题，按由易到难排，并标出我做过哪些。`
    : `Find a few problems in my catalog that test the same pattern as ${name}, ordered from easier to harder, and mark the ones I have already practised.`;
}

/**
 * The message that asks for a worked example. It stays at the level of detail the conversation
 * has reached, so asking for one after the first hint does not skip the rest of the ladder.
 */
export function examplePrompt(lang: Language, problem: ChatProblemRef): string {
  const name = problemName(problem);
  return lang === 'zh'
    ? `用一个小例子一步步演示 ${name} 目前讲到的思路，写出关键状态每一步怎么变化。不要超出我们已经讲到的程度。`
    : `Walk me through what we have covered so far for ${name} on one small example, step by step, showing how the key state changes. Stay at the level of detail we have reached.`;
}

/** The message that asks for the time and space cost of the approach under discussion. */
export function complexityPrompt(lang: Language, problem: ChatProblemRef): string {
  const name = problemName(problem);
  return lang === 'zh'
    ? `我们讨论的 ${name} 解法，时间和空间复杂度各是多少？为什么？有没有可能做到更优？`
    : `What are the time and space complexity of the approach we discussed for ${name}, and why? Say whether a better bound is possible.`;
}

/** The message that starts a recall quiz: one question at a time, graded after each answer. */
export function quizPrompt(lang: Language, problem: ChatProblemRef): string {
  const name = problemName(problem);
  return lang === 'zh'
    ? `就 ${name} 考考我：一次只问一个问题，可以考模式、关键观察或边界情况。等我回答后，再指出我答对了什么、漏了什么。不要直接给出解法。`
    : `Quiz me on ${name}: ask one question at a time about the pattern, the key observation or an edge case. After I answer, tell me what I got right and what I missed. Do not give the solution away.`;
}

/**
 * A conversation as Markdown, for pasting into a note or another tool. A preset shows its short
 * label instead of the canned question, and an answer that never produced text is left out.
 */
export function conversationMarkdown(entries: readonly ChatEntry[], lang: Language, title: string): string {
  const zh = lang === 'zh';
  const turns = entries.flatMap(entry => {
    const text = entry.role === 'user' ? presetLabel(entry, lang) ?? entry.content.trim() : entry.content.trim();
    return text ? [`### ${entry.role === 'user' ? (zh ? '我' : 'You') : 'AI'}\n\n${text}`] : [];
  });
  return [`# ${zh ? 'AI 对话' : 'AI chat'}: ${title}`, ...turns].join('\n\n') + '\n';
}

/**
 * Describe one practice record so a review can name it: when it happened, how it went and how
 * long it took. Only the latest attempts are attached to a chat request, so the result and
 * duration are spelled out here rather than left for the model to look up.
 *
 * @param zone The profile's IANA time zone; `null` falls back to UTC, as the record card does.
 */
export function attemptLabel(
  record: Pick<PracticeRecord, 'practicedAt' | 'timePrecision' | 'completed' | 'outcome' | 'durationMinutes'>,
  lang: Language,
  zone: string | null,
): string {
  const zh = lang === 'zh';
  const when = record.timePrecision === 'date'
    ? record.practicedAt
    : new Intl.DateTimeFormat(localeFor(lang), { dateStyle: 'medium', timeStyle: 'short', timeZone: zone ?? 'UTC' })
        .format(new Date(record.practicedAt));
  const result = record.outcome === 'independent' ? (zh ? '独立完成' : 'solved independently')
    : record.outcome === 'assisted' ? (zh ? '借助提示或题解完成' : 'solved with help')
    : record.outcome === 'unsolved' || !record.completed ? (zh ? '未解出' : 'not solved')
    : '';
  const minutes = record.durationMinutes == null ? '' : zh ? `${record.durationMinutes} 分钟` : `${record.durationMinutes} min`;
  const details = [result, minutes].filter(Boolean).join(zh ? '，' : ', ');
  return details ? `${when}${zh ? `（${details}）` : ` (${details})`}` : when;
}
