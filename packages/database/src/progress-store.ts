/**
 * Progress snapshots persistence, conflict detection, version history, and batch commit.
 * Enforces historical audit trail on revisions, conflicts, and revocations.
 */
import { reconcileGoalEvidence } from './goal-lists.ts';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { isEventTime } from '../../contracts/src/time.ts';
import {
  updateProgressSnapshotSchema,
  progressImportPreviewRequestSchema,
  progressImportSummarySchema,
  normalizeProgressDate,
  type ProgressSnapshot,
  type UpdateProgressSnapshotInput,
  type ProgressSnapshotHistory,
  type ProgressPreviewItem,
  type ProgressImportPreview,
  type ProgressImportPreviewRequest,
  type ProgressImportSummary,
  type TimePrecision,
} from '../../contracts/src/practice.ts';
import type { CatalogProblem } from '../../contracts/src/sync.ts';

// Audit the row that was actually written, including its new version and active/revoked state.
const insertSnapshotVersion = `
  INSERT INTO progress_snapshot_history (
    id, question_id, version, last_submitted_at, time_precision, last_result,
    total_submissions, source, status, recorded_at, import_id, reason
  )
  SELECT ?, question_id, version, last_submitted_at, time_precision, last_result,
    total_submissions, source, status, updated_at, ?, ?
  FROM progress_snapshots WHERE question_id = ?
`;

/**
 * Read the exact catalog primary key, including a revoked snapshot.
 */
export function getProgressSnapshot(
  db: DatabaseSync,
  questionId: string
): ProgressSnapshot | null {
  const row = db
    .prepare(
      `
    SELECT
      ps.question_id, ps.last_submitted_at, ps.time_precision, ps.last_result,
      CAST(ps.total_submissions AS REAL) AS total_submissions, ps.has_accepted, ps.source, ps.version, ps.status, ps.updated_at,
      p.frontend_question_id, p.title as problem_title, p.difficulty
    FROM progress_snapshots ps
    JOIN problems p ON ps.question_id = p.question_id
    WHERE ps.question_id = ?
  `
    )
    .get(questionId) as
    | {
        question_id: string;
        last_submitted_at: string;
        time_precision: 'datetime' | 'date';
        last_result: string;
        total_submissions: number;
        has_accepted: number;
        source: string;
        version: number;
        status: 'active' | 'revoked';
        updated_at: number;
        frontend_question_id: string;
        problem_title: string;
        difficulty: 'Easy' | 'Medium' | 'Hard';
      }
    | undefined;

  if (!row) return null;

  // Older imports could store a fractional count or a blank result. Show the
  // recorded values so the user can correct or revoke that exact version.
  return {
    questionId: row.question_id,
    questionFrontendId: row.frontend_question_id,
    problemTitle: row.problem_title,
    difficulty: row.difficulty,
    lastSubmittedAt: row.last_submitted_at,
    timePrecision: row.time_precision,
    lastResult: row.last_result,
    totalSubmissions: row.total_submissions,
    hasAccepted: Boolean(row.has_accepted),
    source: row.source,
    version: row.version,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

/**
 * List paginated progress snapshots.
 */
export function queryProgressSnapshots(
  db: DatabaseSync,
  options: { page?: number; limit?: number; status?: 'active' | 'revoked' } = {}
): {
  total: number;
  items: ProgressSnapshot[];
} {
  const page = options.page && options.page > 0 ? options.page : 1;
  const limit = options.limit && options.limit > 0 ? options.limit : 50;
  const offset = (page - 1) * limit;
  const status = options.status ?? 'active';

  const countRow = db
    .prepare('SELECT count(*) as count FROM progress_snapshots WHERE status = ?')
    .get(status) as { count: number };

  const rows = db
    .prepare(
      `
    SELECT
      ps.question_id, ps.last_submitted_at, ps.time_precision, ps.last_result,
      CAST(ps.total_submissions AS REAL) AS total_submissions, ps.has_accepted, ps.source, ps.version, ps.status, ps.updated_at,
      p.frontend_question_id, p.title as problem_title, p.difficulty
    FROM progress_snapshots ps
    JOIN problems p ON ps.question_id = p.question_id
    WHERE ps.status = ?
    ORDER BY cast(p.frontend_question_id as integer) ASC, p.frontend_question_id ASC
    LIMIT ? OFFSET ?
  `
    )
    .all(status, limit, offset) as Array<{
    question_id: string;
    last_submitted_at: string;
    time_precision: 'datetime' | 'date';
    last_result: string;
    total_submissions: number;
    has_accepted: number;
    source: string;
    version: number;
    status: 'active' | 'revoked';
    updated_at: number;
    frontend_question_id: string;
    problem_title: string;
    difficulty: 'Easy' | 'Medium' | 'Hard';
  }>;

  return {
    total: countRow.count,
    items: rows.map((r) => ({
      questionId: r.question_id,
      questionFrontendId: r.frontend_question_id,
      problemTitle: r.problem_title,
      difficulty: r.difficulty,
      lastSubmittedAt: r.last_submitted_at,
      timePrecision: r.time_precision,
      lastResult: r.last_result,
      totalSubmissions: r.total_submissions,
      hasAccepted: Boolean(r.has_accepted),
      source: r.source,
      version: r.version,
      status: r.status,
      updatedAt: r.updated_at,
    })),
  };
}

/**
 * Update an existing progress snapshot within a transaction.
 */
export function updateProgressSnapshotTransaction(
  db: DatabaseSync,
  existing: ProgressSnapshot,
  input: UpdateProgressSnapshotInput,
  recordSnapshotSuccessFn: (
    questionId: string,
    version: number,
    at: string,
    precision: TimePrecision,
    result: string,
    zone: string | null,
    correction: boolean,
    now: number
  ) => void,
  incrementPracticeRevisionFn: () => number
): void {
  const validated = updateProgressSnapshotSchema.parse(input);
  const now = Date.now();
  const timePrecision = validated.timePrecision ?? existing.timePrecision;
  const submittedAt = validated.lastSubmittedAt ?? existing.lastSubmittedAt;
  if (!isEventTime(submittedAt, timePrecision)) {
    throw new SnapshotWriteError('INVALID_REQUEST', 'Invalid event date, precision or UTC offset.');
  }
  const sameTime = sameEventTime(existing, { lastSubmittedAt: submittedAt, timePrecision });
  const lastSubmittedAt = sameTime ? existing.lastSubmittedAt : submittedAt;

  const lastResult = validated.lastResult?.trim() ?? existing.lastResult;
  const totalSubmissions = validated.totalSubmissions ?? existing.totalSubmissions;
  if (!lastResult.trim() || !Number.isSafeInteger(totalSubmissions) || totalSubmissions < 0) {
    throw new SnapshotWriteError('INVALID_REQUEST', 'Enter a result and a non-negative whole submission count.');
  }
  const newVersion = existing.version + 1;
  const previousZone = db.prepare('SELECT source_timezone FROM progress_snapshots WHERE question_id=?')
    .get(existing.questionId)!.source_timezone as string | null;
  const zone = validated.sourceTimezone === undefined ? previousZone : validated.sourceTimezone;
  const evidenceChanged = !sameTime || lastResult !== existing.lastResult || zone !== previousZone;
  let hasAccepted = existing.hasAccepted;
  if (evidenceChanged) {
    if (existing.lastResult === 'Accepted') {
      // Count-only versions do not create evidence. Replace just the success
      // for the edited observation, retaining earlier independently observed days.
      db.prepare(`DELETE FROM snapshot_successes WHERE question_id=? AND version=(
        SELECT MAX(version) FROM snapshot_successes WHERE question_id=? AND event_time=? AND precision=?
      )`).run(existing.questionId, existing.questionId, existing.lastSubmittedAt, existing.timePrecision);
      hasAccepted = Boolean(db.prepare('SELECT 1 FROM snapshot_successes WHERE question_id=? LIMIT 1').get(existing.questionId));
    }
    hasAccepted = hasAccepted || lastResult === 'Accepted';
  }

  db.prepare(
    `
    UPDATE progress_snapshots SET
      last_submitted_at = ?,
      time_precision = ?,
      last_result = ?,
      total_submissions = ?,
      has_accepted = ?,
      version = ?,
      updated_at = ?
    WHERE question_id = ?
  `
  ).run(
    lastSubmittedAt,
    timePrecision,
    lastResult,
    totalSubmissions,
    Number(hasAccepted),
    newVersion,
    now,
    existing.questionId
  );

  if (evidenceChanged) {
    recordSnapshotSuccessFn(existing.questionId, newVersion, lastSubmittedAt, timePrecision, lastResult, zone, false, now);
  }
  db.prepare(insertSnapshotVersion).run(randomUUID(), null, validated.reason || 'manual_correction', existing.questionId);
  incrementPracticeRevisionFn();
}

/**
 * Revoke a progress snapshot within a transaction.
 */
export function revokeProgressSnapshotTransaction(
  db: DatabaseSync,
  existing: ProgressSnapshot,
  reason: string,
  incrementPracticeRevisionFn: () => number
): void {
  const now = Date.now();
  const newVersion = existing.version + 1;

  db.prepare(
    `
    UPDATE progress_snapshots SET
      status = 'revoked',
      has_accepted = 0,
      version = ?,
      updated_at = ?
    WHERE question_id = ?
  `
  ).run(newVersion, now, existing.questionId);

  db.prepare('DELETE FROM snapshot_successes WHERE question_id=?').run(existing.questionId);
  db.prepare(insertSnapshotVersion).run(randomUUID(), null, reason, existing.questionId);
  reconcileGoalEvidence(db, existing.questionId, now);

  incrementPracticeRevisionFn();
}

/**
 * Retrieve audit history of past versions for a progress snapshot.
 */
export function getProgressSnapshotHistory(
  db: DatabaseSync,
  questionId: string
): ProgressSnapshotHistory[] {
  return db
    .prepare(
      `
    SELECT
      id, question_id as questionId, version, last_submitted_at as lastSubmittedAt,
      time_precision as timePrecision, last_result as lastResult,
      CAST(total_submissions AS REAL) as totalSubmissions, source, status,
      recorded_at as recordedAt, import_id as importId, reason
    FROM progress_snapshot_history
    WHERE question_id = ?
    ORDER BY version DESC, recorded_at DESC
  `
    )
    .all(questionId) as ProgressSnapshotHistory[];
}

type Observation = ProgressPreviewItem['incomingSnapshot'];

type EventTime = Pick<Observation, 'lastSubmittedAt' | 'timePrecision'>;
function sameEventTime(a: EventTime, b: EventTime): boolean {
  if (a.timePrecision !== b.timePrecision) return false;
  return a.lastSubmittedAt === b.lastSubmittedAt || (a.timePrecision === 'datetime' &&
    isEventTime(a.lastSubmittedAt, 'datetime') && isEventTime(b.lastSubmittedAt, 'datetime') &&
    Date.parse(a.lastSubmittedAt) === Date.parse(b.lastSubmittedAt));
}

function sameObservation(a: Observation, b: Observation): boolean {
  return sameEventTime(a, b) && a.lastResult === b.lastResult && a.totalSubmissions === b.totalSubmissions;
}

/** Compare the selected observation to the current row, including when it came from a contradictory group. */
function compareObservation(current: ProgressSnapshot | null, incoming: Observation): Pick<ProgressPreviewItem, 'action' | 'conflictType' | 'conflictReason'> {
  if (!current) return { action: 'insert' };
  if (current.status === 'revoked') return { action: 'update' };
  if (sameObservation(current, incoming)) return { action: 'unchanged' };
  // Preview normalizes incoming instants to UTC. Corrections and older profiles
  // can retain an explicit offset or an ambiguous local clock.
  const exact = incoming.timePrecision === 'datetime' && current.timePrecision === 'datetime'
    && isEventTime(current.lastSubmittedAt, 'datetime');
  const previous = exact ? new Date(current.lastSubmittedAt).toISOString() : current.lastSubmittedAt.slice(0, 10);
  const next = exact ? incoming.lastSubmittedAt : incoming.lastSubmittedAt.slice(0, 10);
  if (next < previous) return {
    action: 'conflict', conflictType: 'older_date',
    conflictReason: `Incoming submission (${incoming.lastSubmittedAt}) is older than the current snapshot (${current.lastSubmittedAt}).`,
  };
  if (incoming.totalSubmissions < current.totalSubmissions) return {
    action: 'conflict', conflictType: 'decreased_submissions',
    conflictReason: `Incoming submission count (${incoming.totalSubmissions}) is lower than current snapshot (${current.totalSubmissions}).`,
  };
  if (next.slice(0, 10) === previous.slice(0, 10) && incoming.totalSubmissions === current.totalSubmissions && incoming.lastResult !== current.lastResult) return {
    action: 'conflict', conflictType: 'conflicting_result_same_date_count',
    conflictReason: `Same submission date and count, but differing result ('${incoming.lastResult}' vs '${current.lastResult}').`,
  };
  return { action: 'update' };
}

/**
 * Preflight inspection and conflict detection for incoming progress candidates.
 */
export function previewProgressImport(
  db: DatabaseSync,
  requestInput: ProgressImportPreviewRequest,
  catalogRevision: number,
  practiceRevision: number,
  defaultTimezone: string | null,
  getProblemFn: (value: string, by: 'id' | 'frontendId' | 'slug') => CatalogProblem | null
): ProgressImportPreview {
  const parsed = progressImportPreviewRequestSchema.parse(requestInput);
  const now = Date.now();
  const sourceTimezone = parsed.sourceTimezone ?? defaultTimezone;
  const resolvedSet = new Set(
    parsed.resolvedOverrides?.filter((r) => r.confirmOverride).map((r) => r.frontendId) ?? []
  );

  const byFrontendId = new Map<string, { index: number; observation: Observation }[]>();
  const errors: Array<{ index: number; message: string; snippet?: string }> = [];

  for (const [idx, c] of parsed.candidates.entries()) {
    try {
      if (!c.frontendId || c.frontendId.length > 100) throw new Error('Enter a valid problem number.');
      const normDate = normalizeProgressDate(c.lastSubmitted, parsed.batchYear, { now, sourceTimezone });
      if (!Number.isSafeInteger(c.submissions) || c.submissions < 0) {
        throw new Error(
          `Invalid total submissions: '${c.submissions}'. Must be a non-negative integer.`
        );
      }
      if (!c.lastResult.trim()) throw new Error('Submission result must not be blank.');
      const group = byFrontendId.get(c.frontendId) ?? [];
      const observation = {
        lastSubmittedAt: normDate.dateStr,
        timePrecision: normDate.precision,
        lastResult: c.lastResult.trim(),
        totalSubmissions: c.submissions,
      };
      group.push({ index: idx, observation });
      byFrontendId.set(c.frontendId, group);
    } catch (err) {
      errors.push({
        index: idx,
        message: err instanceof Error ? err.message : String(err),
        snippet: c.rawSnippet || `${c.frontendId} | ${c.lastSubmitted}`,
      });
    }
  }

  const items: ProgressPreviewItem[] = [];
  for (const [frontendId, group] of byFrontendId) {
    const problem = getProblemFn(frontendId, 'frontendId');
    if (!problem) {
      for (const { index, observation: incomingSnapshot } of group) {
        items.push({
          frontendId, sourceIndex: index, incomingSnapshot, action: 'error', conflictType: 'unmatched_problem',
          error: `Problem '${frontendId}' was not found in the local catalog. Please import it first.`,
          allowedToCommit: false,
        });
      }
      continue;
    }

    const { questionId, title: problemTitle, difficulty } = problem;
    const current = getProgressSnapshot(db, questionId);
    const identity = { frontendId, questionId, problemTitle, difficulty };
    const currentSnapshot = current && {
      lastSubmittedAt: current.lastSubmittedAt, timePrecision: current.timePrecision,
      lastResult: current.lastResult, totalSubmissions: current.totalSubmissions,
    };
    const distinct: Observation[] = [];
    for (const { observation } of group) {
      if (distinct.some(other => sameObservation(other, observation))) {
        items.push({ ...identity, incomingSnapshot: observation, action: 'duplicate', allowedToCommit: false });
      } else {
        distinct.push(observation);
      }
    }

    for (const incomingSnapshot of distinct) {
      const comparison = distinct.length > 1
        ? { action: 'conflict' as const, conflictType: 'intra_batch_contradiction' as const,
            conflictReason: `Choose one observation for problem '${frontendId}'.` }
        : compareObservation(current, incomingSnapshot);
      items.push({
        ...identity, incomingSnapshot, ...(currentSnapshot ? { currentSnapshot } : {}), ...comparison,
        allowedToCommit: comparison.action !== 'conflict' || (distinct.length === 1 && resolvedSet.has(frontendId)),
      });
    }
  }

  const errorCount = errors.length + items.filter((i) => i.action === 'error').length;
  const validCount = items.filter((i) => i.allowedToCommit).length;

  return {
    previewId: randomUUID(),
    sourceTimezone,
    catalogRevision,
    practiceRevision,
    createdAt: now,
    expiresAt: now + 30 * 60 * 1000,
    totalCandidates: parsed.candidates.length,
    validCount,
    insertCount: items.filter(item => item.action === 'insert').length,
    updateCount: items.filter(item => item.action === 'update').length,
    unchangedCount: items.filter(item => item.action === 'unchanged').length,
    conflictCount: items.filter(item => item.action === 'conflict').length,
    duplicateCount: items.filter(item => item.action === 'duplicate').length,
    errorCount,
    items,
    errors,
  };
}

export class SnapshotWriteError extends Error {
  readonly code: 'SNAPSHOT_NOT_FOUND' | 'SNAPSHOT_VERSION_MISMATCH' | 'INVALID_REQUEST';
  constructor(code: SnapshotWriteError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export class ProgressImportError extends Error {
  readonly code: 'INVALID_SELECTION' | 'DATABASE_CHANGED';
  constructor(code: ProgressImportError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** Bind consent to rows of the saved preview before any part of the batch is written. */
export function selectProgressItems(preview: ProgressImportPreview, frontendIds: string[], itemIndexes: number[]): ProgressPreviewItem[] {
  const ids = new Set(frontendIds);
  const indexes = new Set(itemIndexes);
  for (const index of indexes) {
    if (preview.items[index]?.action !== 'conflict') {
      throw new ProgressImportError('INVALID_SELECTION', 'Select a conflict from this preview.');
    }
  }
  const chosen = new Set<string>();
  const items = preview.items.filter((item, index) => {
    if (item.action !== 'conflict') return item.allowedToCommit;
    if (ids.has(item.frontendId) && item.conflictType === 'intra_batch_contradiction') {
      throw new ProgressImportError('INVALID_SELECTION', `Select one observation for problem '${item.frontendId}' by its preview item index.`);
    }
    if (!item.allowedToCommit && !ids.has(item.frontendId) && !indexes.has(index)) return false;
    if (chosen.has(item.frontendId)) {
      throw new ProgressImportError('INVALID_SELECTION', `Select only one observation for problem '${item.frontendId}'.`);
    }
    chosen.add(item.frontendId);
    return true;
  });
  if (!items.length) throw new ProgressImportError('INVALID_SELECTION', 'Cannot commit progress import with no valid committable records.');
  return items;
}

/** Commit a validated progress import preview atomically. */
export function commitProgressImportTransaction(
  db: DatabaseSync,
  previewId: string,
  preview: ProgressImportPreview,
  toCommit: ProgressPreviewItem[],
  checkRevisions: () => void,
  recordSnapshotSuccessFn: (
    questionId: string,
    version: number,
    at: string,
    precision: TimePrecision,
    result: string,
    zone: string | null,
    correction: boolean,
    now: number
  ) => void,
  incrementPracticeRevisionFn: () => number
): void {
  const now = Date.now();
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;

  db.exec('BEGIN IMMEDIATE;');
  try {
    // Another connection may have committed while the pre-import backup was running.
    if (getProgressImportResult(db, previewId)) {
      db.exec('COMMIT;');
      return;
    }
    checkRevisions();
    const insertSnapStmt = db.prepare(`
      INSERT INTO progress_snapshots (
        question_id, last_submitted_at, time_precision, last_result, total_submissions,
        has_accepted, source, version, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'leetcode_progress', 1, 'active', ?)
    `);

    const updateSnapStmt = db.prepare(`
      UPDATE progress_snapshots SET
        last_submitted_at = ?,
        time_precision = ?,
        last_result = ?,
        total_submissions = ?,
        has_accepted = ?,
        version = version + 1,
        status = 'active',
        updated_at = ?
      WHERE question_id = ?
    `);

    const insertHistoryStmt = db.prepare(insertSnapshotVersion);

    for (const item of toCommit) {
      const { questionId, incomingSnapshot: observation } = item;
      if (!questionId) throw new Error('Committable observation has no catalog identity.');
      const existing = getProgressSnapshot(db, questionId);
      const { action } = compareObservation(existing, observation);
      if (action === 'unchanged') {
        unchanged++;
        continue;
      }

      const reactivating = existing?.status === 'revoked';
      const correction = reactivating || action === 'conflict';
      const accepted = observation.lastResult === 'Accepted' || (!correction && existing?.hasAccepted === true);
      const version = (existing?.version ?? 0) + 1;
      if (existing) {
        updated += Number(updateSnapStmt.run(
          observation.lastSubmittedAt, observation.timePrecision, observation.lastResult,
          observation.totalSubmissions, Number(accepted), now, questionId
        ).changes);
      } else {
        inserted += Number(insertSnapStmt.run(
          questionId, observation.lastSubmittedAt, observation.timePrecision, observation.lastResult,
          observation.totalSubmissions, Number(accepted), now
        ).changes);
      }
      recordSnapshotSuccessFn(
        questionId, version, observation.lastSubmittedAt, observation.timePrecision, observation.lastResult,
        preview.sourceTimezone ?? null, correction, now
      );
      const reason = reactivating ? 'import_reactivation' : item.action === 'conflict' ? 'confirmed_conflict_override'
        : existing ? 'import_update' : 'initial_import';
      insertHistoryStmt.run(randomUUID(), previewId, reason, questionId);
    }

    const hasMutations = inserted > 0 || updated > 0;
    if (hasMutations) {
      incrementPracticeRevisionFn();
    }

    const summary: ProgressImportSummary = {
      id: previewId,
      importedAt: now,
      totalCandidates: preview.totalCandidates,
      validCount: toCommit.length,
      insertedCount: inserted,
      updatedCount: updated,
      unchangedCount: unchanged,
      conflictCount: preview.conflictCount,
      duplicateCount: preview.duplicateCount,
      errorCount: preview.errorCount,
      errors: [
        ...preview.errors,
        ...preview.items.flatMap((item, index) =>
          item.action === 'error'
            ? [
                {
                  index: item.sourceIndex ?? index,
                  message: `#${item.frontendId}: ${item.error ?? item.conflictType ?? 'Invalid candidate'}`,
                },
              ]
            : []
        ),
      ],
    };

    db.prepare(
      `
      INSERT INTO progress_import_history (
        id, imported_at, total_candidates, valid_count, inserted_count, updated_count,
        unchanged_count, conflict_count, duplicate_count, error_count, source, model
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paste_gemini', NULL)
    `
    ).run(
      previewId,
      now,
      summary.totalCandidates,
      summary.validCount,
      summary.insertedCount,
      summary.updatedCount,
      summary.unchangedCount,
      summary.conflictCount,
      summary.duplicateCount,
      summary.errorCount
    );

    db.prepare(`
      INSERT INTO progress_import_results (id, summary_json) VALUES (?, ?)
    `).run(previewId, JSON.stringify(summary));

    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

/** Read a durable progress import replay result. */
export function getProgressImportResult(
  db: DatabaseSync,
  id: string
): ProgressImportSummary | null {
  const row = db
    .prepare('SELECT summary_json FROM progress_import_results WHERE id = ?')
    .get(id) as { summary_json: string } | undefined;
  if (!row) return null;
  return progressImportSummarySchema.parse(JSON.parse(row.summary_json));
}

/**
 * Query historical progress import audit records with pagination.
 */
export function getProgressImportHistory(
  db: DatabaseSync,
  options: { page?: number; limit?: number } = {}
): {
  total: number;
  items: Array<{
    id: string;
    importedAt: number;
    totalCandidates: number;
    validCount: number;
    insertedCount: number;
    updatedCount: number;
    unchangedCount: number;
    conflictCount: number;
    duplicateCount: number;
    errorCount: number;
  }>;
} {
  const page = options.page && options.page > 0 ? options.page : 1;
  const limit = options.limit && options.limit > 0 ? options.limit : 20;
  const offset = (page - 1) * limit;

  const countRow = db
    .prepare('SELECT count(*) as count FROM progress_import_history')
    .get() as { count: number };

  const rows = db
    .prepare(
      `
    SELECT
      id, imported_at as importedAt, total_candidates as totalCandidates,
      valid_count as validCount, inserted_count as insertedCount,
      updated_count as updatedCount, unchanged_count as unchangedCount,
      conflict_count as conflictCount, duplicate_count as duplicateCount,
      error_count as errorCount
    FROM progress_import_history
    ORDER BY imported_at DESC
    LIMIT ? OFFSET ?
  `
    )
    .all(limit, offset) as Array<{
    id: string;
    importedAt: number;
    totalCandidates: number;
    validCount: number;
    insertedCount: number;
    updatedCount: number;
    unchangedCount: number;
    conflictCount: number;
    duplicateCount: number;
    errorCount: number;
  }>;

  return { total: countRow.count, items: rows };
}
