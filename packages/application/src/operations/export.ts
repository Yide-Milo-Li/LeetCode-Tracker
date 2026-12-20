/**
 * Business operations for exporting knowledge base artifacts (Obsidian ZIP and Notion CSVs).
 */
import { exportKnowledgeQuerySchema } from '../../../contracts/src/notes.ts';
import type { ApplicationContext } from '../context.ts';
import { fail, artifact } from '../errors.ts';
/** Create operations over the owning application's shared context. */
export function createExportOperations(context: ApplicationContext) {
  const { store } = context;
  /** obsidian: validates input and preserves existing business rules. */
  const obsidian = async (input: unknown = {}) => {
    const parseRes = exportKnowledgeQuerySchema.safeParse(input);
    if (!parseRes.success) return fail(400, { error: 'INVALID_QUERY', message: parseRes.error.message });
    const { scope, lang } = parseRes.data;

    const zipBuffer = store.generateObsidianZip(scope, lang);
    return artifact(zipBuffer, 'application/zip', "leetcode-obsidian-vault.zip");
  };

  /** knowledgeFiles: the Obsidian vault files as relative paths; the adapter decides where they go. */
  const knowledgeFiles = async (input: unknown = {}) => {
    const parseRes = exportKnowledgeQuerySchema.safeParse(input);
    if (!parseRes.success) {
      return fail(400, { error: 'INVALID_QUERY', message: parseRes.error.issues.map((i) => i.message).join('; ') });
    }
    const systemLang = (store.getSettings().language as 'en' | 'zh' | undefined) ?? 'en';
    const lang = (input as { lang?: unknown }).lang === undefined ? systemLang : parseRes.data.lang;
    return { lang, files: store.generateKnowledgeFiles(parseRes.data.scope, lang) };
  };

  /** notion: validates input and preserves existing business rules. */
  const notion = async (input: unknown = {}) => {
      const table = (input as Record<string, string | undefined>).table;
      const query = exportKnowledgeQuerySchema.safeParse(input);
      if (!query.success) return fail(400, { error: 'INVALID_QUERY', message: query.error.message });
      const csvs = store.generateNotionCsvs(query.data.scope);

      if (table === 'summary') {
        return artifact(csvs.problemsSummaryCsv, 'text/csv; charset=utf-8', "leetcode-problems-summary.csv");
      }

      if (table === 'history') {
        return artifact(csvs.practiceHistoryCsv, 'text/csv; charset=utf-8', "leetcode-practice-history.csv");
      }

      return csvs;
    };

  /** markdown: validates input and preserves existing business rules. */
  const markdown = async (input: unknown = {}, params: { frontendId: string }) => {
    const queryLang = (input as { lang?: string }).lang;
    const lang = queryLang === 'zh' || queryLang === 'en' ? queryLang : store.getSettings().language ?? 'en';
    const file = store.generateProblemFile(params.frontendId, lang);
    if (!file) return fail(404, { error: 'PROBLEM_NOT_FOUND', message: `Problem #${params.frontendId} not found` });
    return artifact(file.content, 'text/markdown; charset=utf-8', file.name);
  };
  return { obsidian, knowledgeFiles, notion, markdown };
}
