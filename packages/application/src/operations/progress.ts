/**
 * Business operations for progress snapshots, AI formatting assistant, and progress import ingestion.
 */
import {
  geminiFormatRequestSchema,
  progressImportCommitRequestSchema,
  progressImportPreviewRequestSchema,
  revokeProgressSnapshotSchema,
  updateProgressSnapshotSchema,
} from '../../../contracts/src/practice.ts';
import { LLMError } from '../types.ts';
import { ProgressImportError, SnapshotWriteError } from '../../../database/src/store.ts';
import type { ApplicationContext } from '../context.ts';
import { fail } from '../errors.ts';

type SnapshotParams = { id: string; by?: string };
function snapshotSelector({ id, by }: SnapshotParams): { id: string; by?: 'id' | 'frontendId' } {
  if (by !== undefined && by !== 'id' && by !== 'frontendId') {
    return fail(400, { error: 'INVALID_REQUEST', message: 'Select a snapshot by id or frontendId.' });
  }
  return { id, by };
}

function snapshotWriteFailure(error: unknown): never {
  if (error instanceof SnapshotWriteError) {
    const status = { INVALID_REQUEST: 400, SNAPSHOT_NOT_FOUND: 404, SNAPSHOT_VERSION_MISMATCH: 409 }[error.code];
    return fail(status, { error: error.code, message: error.message });
  }
  return fail(500, { error: 'STORAGE_ERROR', message: error instanceof Error ? error.message : String(error) });
}
/** Create operations over the owning application's shared context. */
export function createProgressOperations(context: ApplicationContext) {
  const { store, gemini, writeLock, activeProgressPreviews } = context;
  /** snapshots: validates input and preserves existing business rules. */
  const snapshots = async (input: unknown = {}) => {
    const query = input as { page?: string; limit?: string; status?: 'active' | 'revoked' };
    const page = query.page ? parseInt(query.page, 10) : 1;
    const limit = query.limit ? parseInt(query.limit, 10) : 50;
    const status = query.status === 'revoked' ? 'revoked' : 'active';

    const result = store.queryProgressSnapshots({ page, limit, status });
    return result;
  };

  /** snapshot: validates input and preserves existing business rules. */
  const snapshot = async (input: unknown = {}, params: SnapshotParams) => {
    const { id, by } = snapshotSelector(params);
    const snapshot = store.getProgressSnapshot(id, by);
    if (!snapshot) {
      return fail(404, {
        error: 'SNAPSHOT_NOT_FOUND',
        message: `No progress snapshot found for problem '${id}'.`,
      });
    }
    return snapshot;
  };

  /** updateSnapshot: validates input and preserves existing business rules. */
  const updateSnapshot = async (input: unknown = {}, params: SnapshotParams) => {
    const { id, by } = snapshotSelector(params);
    const parseRes = updateProgressSnapshotSchema.safeParse(input);
    if (!parseRes.success) {
      return fail(400, {
        error: 'INVALID_REQUEST',
        message: parseRes.error.issues.map(i => i.message).join('; '),
      });
    }

    try {
      const updated = await writeLock.run(() => store.updateProgressSnapshot(id, parseRes.data, by));
      return updated;
    } catch (err) {
      return snapshotWriteFailure(err);
    }
  };

  /** revokeSnapshot: validates input and preserves existing business rules. */
  const revokeSnapshot = async (input: unknown = {}, params: SnapshotParams) => {
    const { id, by } = snapshotSelector(params);
    const parsed = revokeProgressSnapshotSchema.safeParse(input ?? {});
    if (!parsed.success) return fail(400, { error: 'INVALID_REQUEST', message: parsed.error.issues.map(i => i.message).join('; ') });
    const { reason, expectedVersion } = parsed.data;

    try {
      const revoked = await writeLock.run(() => store.revokeProgressSnapshot(id, reason || undefined, by, expectedVersion));
      return revoked;
    } catch (err) {
      return snapshotWriteFailure(err);
    }
  };

  /** snapshotHistory: validates input and preserves existing business rules. */
  const snapshotHistory = async (input: unknown = {}, params: SnapshotParams) => {
    const { id, by } = snapshotSelector(params);
    const snap = store.getProgressSnapshot(id, by);
    if (!snap) {
      return fail(404, {
        error: 'SNAPSHOT_NOT_FOUND',
        message: `No progress snapshot found for '${id}'.`,
      });
    }
    const history = store.getProgressSnapshotHistory(snap.questionId);
    return { items: history };
  };

  /** modelStatus: validates input and preserves existing business rules. */
  const modelStatus = async (input: unknown = {}) => {
    const status = gemini.getStatus();
    return status;
  };

  /** format: validates input and preserves existing business rules. */
  const format = async (input: unknown = {}) => {
    const parseRes = geminiFormatRequestSchema.safeParse(input);
    if (!parseRes.success) {
      return fail(400, {
        error: 'INVALID_REQUEST',
        message: parseRes.error.issues.map(i => i.message).join('; '),
      });
    }

    try {
      const formatted = await gemini.formatProgressText(parseRes.data.rawText, parseRes.data.batchYear);
      return formatted;
    } catch (err) {
      if (err instanceof LLMError) {
        return fail(err.status, { error: err.code, message: err.message });
      }
      return fail(500, {
        error: 'GEMINI_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /** preview: validates input and preserves existing business rules. */
  const preview = async (input: unknown = {}) => {
    const parseRes = progressImportPreviewRequestSchema.safeParse(input);
    if (!parseRes.success) {
      return fail(400, {
        error: 'INVALID_REQUEST',
        message: parseRes.error.issues.map(i => i.message).join('; '),
      });
    }

    const preview = store.previewProgressImport(parseRes.data);

    // Prune expired previews
    for (const [id, active] of activeProgressPreviews) {
      if (active.preview.expiresAt <= Date.now()) activeProgressPreviews.delete(id);
    }
    while (activeProgressPreviews.size >= 10) {
      const oldest = activeProgressPreviews.keys().next().value;
      if (!oldest) break;
      activeProgressPreviews.delete(oldest);
    }

    activeProgressPreviews.set(preview.previewId, {
      preview,
      createdAt: Date.now(),
      catalogRevision: preview.catalogRevision,
      practiceRevision: preview.practiceRevision,
    });

    return preview;
  };

  /** commit: validates input and preserves existing business rules. */
  const commit = async (input: unknown = {}) => {
    const parseRes = progressImportCommitRequestSchema.safeParse(input);
    if (!parseRes.success) {
      return fail(400, {
        error: 'INVALID_REQUEST',
        message: parseRes.error.issues.map(i => i.message).join('; '),
      });
    }

    const { previewId, confirmedFrontendIds, confirmedItemIndexes } = parseRes.data;

    // 1. Replay durable result if already committed
    const existing = store.getProgressImportResult(previewId);
    if (existing) {
      return existing;
    }

    // 2. Active preview check
    const active = activeProgressPreviews.get(previewId);
    if (!active) {
      return fail(404, {
        error: 'PREVIEW_NOT_FOUND',
        message: 'Progress preview not found or expired. Please generate a new preview.',
      });
    }

    if (Date.now() - active.createdAt > 30 * 60 * 1000) {
      activeProgressPreviews.delete(previewId);
      return fail(400, {
        error: 'PREVIEW_EXPIRED',
        message: 'Progress preview has expired after 30 minutes. Please regenerate preview.',
      });
    }

    // Check revision drift
    if (
      store.getCatalogRevision() !== active.catalogRevision ||
      store.getPracticeRevision() !== active.practiceRevision
    ) {
      activeProgressPreviews.delete(previewId);
      return fail(409, {
        error: 'DATABASE_CHANGED',
        message: 'Database has changed since preview was generated. Please regenerate preview.',
      });
    }

    // 3. Commit under mutex
    try {
      const summary = await writeLock.run(() => {
        return store.commitProgressImport(previewId, active.preview, confirmedFrontendIds, confirmedItemIndexes);
      });

      activeProgressPreviews.delete(previewId);
      return summary;
    } catch (err) {
      if (err instanceof ProgressImportError) {
        if (err.code === 'DATABASE_CHANGED') activeProgressPreviews.delete(previewId);
        return fail(err.code === 'DATABASE_CHANGED' ? 409 : 400, { error: err.code, message: err.message });
      }
      return fail(500, {
        error: 'STORAGE_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /** history: validates input and preserves existing business rules. */
  const history = async (input: unknown = {}) => {
    const query = input as { page?: string; limit?: string };
    const page = query.page ? parseInt(query.page, 10) : 1;
    const limit = query.limit ? parseInt(query.limit, 10) : 20;

    const history = store.getProgressImportHistory({ page, limit });
    return history;
  };

  /** result: validates input and preserves existing business rules. */
  const result = async (input: unknown = {}, params: { id: string }) => {
    const { id } = params as { id: string };
    const result = store.getProgressImportResult(id);
    if (!result) {
      return fail(404, {
        error: 'IMPORT_NOT_FOUND',
        message: `Progress import audit record '${id}' not found.`,
      });
    }
    return result;
  };
  return { snapshots, snapshot, updateSnapshot, revokeSnapshot, snapshotHistory, modelStatus, format, preview, commit, history, result };
}
