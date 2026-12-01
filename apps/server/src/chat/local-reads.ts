import type { TrackerApplication } from '../../../../packages/application/src/application.ts';
import type { ChatRequest } from '../../../../packages/contracts/src/chat.ts';
import { localDate } from '../../../../packages/contracts/src/time.ts';
import { profileZone } from '../../../mcp/src/views.ts';

// Whole-question matches leave filters, explanations and compound requests to the model.
const remainingZh = /^(?:请问)?(?:今天|今日)(?:的)?计划(?:里|中)?(?:还剩|还有|剩下)(?:多少|几)(?:道)?题(?:没(?:有)?(?:做完|完成)|未完成|要做)?$/u;
const remainingEn = /^how many (?:problems|questions) (?:(?:are (?:left|remaining)|do i have left) (?:in|on) today['’]s plan|(?:in|on) today['’]s plan (?:are (?:left|unfinished)|remain))$/i;
const quoteZh = /^(?:请)?(?:原样(?:给我看|显示|贴出)|逐字(?:显示|引用))(?:这道题|本题)(?:的)?(?:已保存的|保存的)?笔记$/u;
const quoteEn = /^(?:please )?(?:(?:show|quote) (?:me )?my (?:saved )?note(?: for this problem)? (?:verbatim|exactly as (?:saved|written))|quote my (?:saved )?note for this problem)$/i;

export async function localRead(application: TrackerApplication, request: ChatRequest, lang: 'en' | 'zh') {
  const question = request.messages.at(-1)!.content.trim().replace(/[.!?。！？]$/u, '').trimEnd();
  const zh = lang === 'zh';
  if (request.dataAccess !== false && (remainingZh.test(question) || remainingEn.test(question))) {
    const zone = await profileZone(application);
    if (!zone) return zh ? '请先设置 Tracker 时区，以确定今天的日期。' : 'Set the tracker time zone to determine today’s date.';
    const { items: [plan] } = await application.planning.plans({ date: localDate(Date.now(), zone) });
    if (!plan) return zh ? '今天还没有生成计划。' : 'No plan has been generated for today.';
    const remaining = plan.items.filter(item => !item.completed).length;
    return zh ? `今天的计划还剩 ${remaining} 题。` : `Problems remaining in today’s plan: ${remaining}.`;
  }
  const frontendId = request.context?.frontendId;
  if (frontendId && (quoteZh.test(question) || quoteEn.test(question))) {
    // An explicitly attached problem is accessible even when wider tracker lookup is off.
    const { problem } = await application.catalog.read({}, { frontendId });
    if (!problem) return zh ? '题库中找不到当前题目。' : 'The attached problem is missing from the catalog.';
    const { note } = await application.notes.read({}, { frontendId });
    if (note?.content.trim()) return note.content;
    return zh ? '这道题还没有已保存的笔记内容。' : 'There is no saved note content for this problem.';
  }
}
