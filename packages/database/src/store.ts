/**
 * High-performance transactional SQLite storage facade for LeetCode catalog data,
 * manual practice records, and progress snapshots.
 * Pure offline persistence: zero network I/O, local storage only.
 * Coordinates modular query, migration, import, and planning delegates.
 */
import { contentHash, NoteContentConflictError } from './note-hash.ts';
import { withBatchFingerprint } from './operation-fingerprint.ts';
import { DatabaseSync } from 'node:sqlite';
import { isTimeZone, localDate } from '../../contracts/src/time.ts';
import type {
  CatalogProblem,
  CatalogQueryInput,
  CatalogStats,
  ImportErrorLine,
  ImportHistoryItem,
  ImportPreview,
  ImportSummary,
  TopicTag,
  UpdateSettingsInput,
  UserSettings,
} from '../../contracts/src/sync.ts';
import type { RevisionStamp } from '../../contracts/src/recommendations.ts';
import type { DashboardSnapshotSuccess } from '../../contracts/src/dashboard.ts';
import {
  createPracticeRecordSchema,
  updatePracticeRecordSchema,
  type PracticeRecord,
  type CreatePracticeRecordInput,
  type UpdatePracticeRecordInput,
  type PracticeQueryInput,
  type ProgressSnapshot,
  type UpdateProgressSnapshotInput,
  type ProgressSnapshotHistory,
  type ProgressImportPreview,
  type ProgressImportPreviewRequest,
  type ProgressImportSummary,
  type PracticeStats,
  type TimePrecision,
} from '../../contracts/src/practice.ts';
import { BackupManager } from './backup.ts';
import { exportMigrationBundle } from './migration-bundle.ts';
import type { SnapshotBundleV2, SnapshotBundleV3, SnapshotBundleV5 } from '../../contracts/src/migration.ts';
import { PlanningStore } from './planning-store.ts';
import type {
  ProblemNote,
  ProblemNoteListResponse,
  ProblemNoteListQuery,
  SnapshotBundleV1 as SnapshotBundle,
} from '../../contracts/src/notes.ts';
import {
  getProblemNote,
  upsertProblemNote,
  upsertProblemNotesTransaction,
  listProblemNoteSummaries,
  registerNotesFunctions,
} from './notes-store.ts';
import {
  exportSnapshotBundle,
  importSnapshotBundle,
  type BundleRestoreResult,
} from './bundle.ts';
import {
  generateKnowledgeZip,
  generateKnowledgeEntries,
  generateProblemFiles,
  generateNotionCsvs,
} from './knowledge-exporter.ts';

// Schema and migration exports
export {
  CURRENT_SCHEMA_VERSION,
  DatabaseCorruptionError,
  LegacyCrawlerSchemaError,
  UnsupportedSchemaVersionError,
} from './schema.ts';
import { CURRENT_SCHEMA_VERSION, inspectCatalogSchema } from './schema.ts';
import { ensureActivityIndexes, initOrMigrateSchema } from './migrations.ts';
import { ensureChatThreadsSchema } from './chat-threads-store.ts';

// Catalog import exports
export {
  CatalogRevisionMismatchError,
  type ValidatedImportOp,
} from './catalog-importer.ts';
import {
  previewCatalogImport,
  commitPreparedCatalogImport,
  type ValidatedImportOp,
  CatalogRevisionMismatchError,
} from './catalog-importer.ts';

// Practice store exports
export { PracticeConflictError } from './practice-store.ts';
import {
  PracticeConflictError,
  getPracticeRevision,
  replayPracticeOperation,
  getPracticeRecord,
  queryPracticeRecords,
  insertPracticeRecordsTransaction,
  practiceFingerprint,
  type PreparedPracticeInsert,
  updatePracticeRecordTransaction,
  revokePracticeRecordTransaction,
  revokePracticeRecordRow,
  getPracticeStatistics,
} from './practice-store.ts';

// Progress snapshot exports
export { ProgressImportError, SnapshotWriteError } from './progress-store.ts';
import {
  ProgressImportError,
  SnapshotWriteError,
  selectProgressItems,
  getProgressSnapshot,
  queryProgressSnapshots,
  updateProgressSnapshotTransaction,
  revokeProgressSnapshotTransaction,
  getProgressSnapshotHistory,
  previewProgressImport,
  commitProgressImportTransaction,
  getProgressImportResult,
  getProgressImportHistory,
} from './progress-store.ts';

// Catalog query exports
import {
  getProblemRecord,
  findPracticeProblem,
  queryCatalogProblems,
  getAllCatalogTags,
  getCatalogStatistics,
  getImportHistoryRecords,
  getImportHistoryRecordById,
  getImportResultRecord,
  getUserSettings,
  updateUserSettingsTransaction,
  recordSnapshotSuccessEntry,
  getDashboardRawDataRecords,
} from './catalog-query.ts';

/** Configuration options for CatalogStore. */
export interface CatalogStoreOptions {
  validateVersion?: (version: number | null) => void;
  backupDir?: string;
  skipBackup?: boolean;
}

/** Internal synchronous handoff so `CatalogStore.open` avoids inspecting the schema twice. */
let openingContext: { db: DatabaseSync; version: number | null } | null = null;

/**
 * Storage manager for managing local LeetCode problem catalog datasets.
 */
export class CatalogStore {
  public readonly db: DatabaseSync;
  public readonly planning: PlanningStore;
  public backupManager?: BackupManager;
  private readonly options: CatalogStoreOptions;
  public writeQueue: Promise<void> = Promise.resolve();

  constructor(db: DatabaseSync, options: CatalogStoreOptions = {}) {
    if (options.backupDir && !options.skipBackup) {
      throw new Error('Use await CatalogStore.open(db, options) to enable required backups');
    }
    this.options = options;
    this.db = db;
    registerNotesFunctions(db);
    const preinspected = openingContext?.db === db ? openingContext.version : undefined;
    initOrMigrateSchema(this.db, this.options.validateVersion, preinspected);
    ensureChatThreadsSchema(db);
    this.planning = new PlanningStore(db, this);
  }

  /** Open production storage only after a consistent pre-migration backup succeeds. */
  public static async open(db: DatabaseSync, options: CatalogStoreOptions = {}): Promise<CatalogStore> {
    const version = inspectCatalogSchema(db, true);
    const manager = options.backupDir && !options.skipBackup ? new BackupManager(options.backupDir) : undefined;
    if (version !== null && version < CURRENT_SCHEMA_VERSION && manager) {
      await manager.performMigrationBackup(db, version, CURRENT_SCHEMA_VERSION);
    }
    let store: CatalogStore;
    openingContext = { db, version };
    try {
      store = new CatalogStore(db, { ...options, skipBackup: true });
    } finally {
      openingContext = null;
    }
    if (version === CURRENT_SCHEMA_VERSION) ensureActivityIndexes(db);
    store.backupManager = manager;
    return store;
  }

  /** Verify compatibility, initialize tables, or perform sequential version upgrades. */
  public initOrMigrateSchema(): void {
    initOrMigrateSchema(this.db, this.options.validateVersion);
  }

  private backupTimer?: NodeJS.Timeout;
  private backupDirty = false;
  private routineBackup?: Promise<void>;

  private scheduleRoutineBackup(): void {
    if (!this.backupManager) return;
    this.backupDirty = true;
    if (this.backupTimer || this.routineBackup) return;
    this.backupTimer = setTimeout(() => {
      this.backupTimer = undefined;
      void this.startRoutineBackup().catch(() => {
        console.warn('Could not save the scheduled database backup. Retrying in 30 seconds.');
      });
    }, 30_000).unref();
  }

  private startRoutineBackup(): Promise<void> {
    if (this.routineBackup) return this.routineBackup;
    if (!this.backupManager || !this.backupDirty) return Promise.resolve();
    this.backupDirty = false;
    this.routineBackup = this.backupManager.performRoutineBackup(this.db).catch(error => {
      this.backupDirty = true;
      throw error;
    }).finally(() => {
      this.routineBackup = undefined;
      if (this.backupDirty) this.scheduleRoutineBackup();
    });
    return this.routineBackup;
  }

  /** Drain writes and capture the last burst before the owning runtime closes SQLite. */
  public async flushRoutineBackup(): Promise<void> {
    await this.writeQueue;
    try {
      do {
        clearTimeout(this.backupTimer);
        this.backupTimer = undefined;
        await this.startRoutineBackup();
      } while (this.routineBackup || (this.backupManager && this.backupDirty));
    } finally {
      clearTimeout(this.backupTimer);
      this.backupTimer = undefined;
    }
  }

  /** Commit ordinary writes in order; take the rolling snapshot outside the write queue. */
  public protectedWrite<T>(write: () => T, backup: 'scheduled' | 'before' = 'scheduled'): Promise<T> {
    const run = this.writeQueue.then(async () => {
      if (!this.backupManager) return write();
      if (backup === 'before') {
        await this.backupManager.performPreImportBackup(this.db);
        return write();
      }
      const before = this.dataStamp();
      const result = write();
      if (this.dataStamp() !== before) this.scheduleRoutineBackup();
      return result;
    });
    this.writeQueue = run.then(() => {}, () => {});
    return run;
  }

  /** Acquire the store write queue and commit related changes as one SQLite transaction. */
  public protectedTransaction<T>(write: () => T, backup: 'scheduled' | 'before' = 'scheduled'): Promise<T> {
    return this.protectedWrite(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = write();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }, backup);
  }

  // ==========================================
  // Catalog Methods
  // ==========================================

  /** Get the current catalog integer revision number. */
  public getCatalogRevision(): number {
    const row = this.db
      .prepare("SELECT value FROM catalog_meta WHERE key = 'catalog_revision'")
      .get() as { value: string } | undefined;
    return row ? parseInt(row.value, 10) : 0;
  }

  /** Preflight inspection of raw JSON Lines content. */
  public previewImport(content: string): { preview: ImportPreview; validOperations: ValidatedImportOp[] } {
    return previewCatalogImport(
      this.db,
      content,
      this.getCatalogRevision(),
      (val, by) => this.getProblem(val, by)
    );
  }

  /** Commit a set of validated operations atomically into SQLite. */
  public async commitImport(
    previewId: string,
    operations: ValidatedImportOp[],
    meta: {
      totalLines: number;
      duplicateCount: number;
      errors: ImportErrorLine[];
      expectedRevision?: number;
    }
  ): Promise<ImportSummary> {
    const run = this.writeQueue.then(async () => {
      const previous = this.getImportResult(previewId);
      if (previous) return previous;
      if (operations.length === 0) {
        throw new Error('Cannot commit an import with no valid records');
      }
      if (meta.expectedRevision !== undefined && this.getCatalogRevision() !== meta.expectedRevision) {
        throw new CatalogRevisionMismatchError('Catalog changed; regenerate the preview');
      }
      if (this.backupManager && operations.some((op) => op.action !== 'unchanged')) {
        await this.backupManager.performPreImportBackup(this.db);
      }
      return commitPreparedCatalogImport(
        this.db,
        previewId,
        operations,
        meta,
        () => this.getCatalogRevision(),
        (id) => this.getImportResult(id)
      );
    });
    this.writeQueue = run.then(() => {}, () => {});
    return run;
  }

  /** Ingest raw JSON Lines (JSONL) text into the catalog database in a single step. */
  public async importJsonl(content: string): Promise<ImportSummary> {
    const { preview, validOperations } = this.previewImport(content);
    if (validOperations.length === 0) {
      return {
        totalLines: preview.totalLines,
        validCount: 0,
        insertedCount: 0,
        updatedCount: 0,
        unchangedCount: 0,
        duplicateCount: preview.duplicateCount,
        errorCount: preview.errorCount,
        errors: preview.errors,
      };
    }
    return this.commitImport(preview.previewId, validOperations, {
      totalLines: preview.totalLines,
      duplicateCount: preview.duplicateCount,
      errors: preview.errors,
      expectedRevision: preview.catalogRevision,
    });
  }

  /** Look up a problem by internal questionId, frontend ID, or URL slug. */
  public getProblem(value: string, by: 'id' | 'frontendId' | 'slug' = 'id'): CatalogProblem | null {
    return getProblemRecord(this.db, value, by);
  }

  public getPracticeProblem(slug: string) {
    return findPracticeProblem(this.db, slug);
  }

  /** Query filtered and paginated catalog problems. */
  public queryCatalog(queryInput: CatalogQueryInput = {}) {
    return queryCatalogProblems(this.db, queryInput);
  }

  /** Retrieve all official topic tags available in the database. */
  public getAllTags(): TopicTag[] {
    return getAllCatalogTags(this.db);
  }

  /** Retrieve aggregate statistics of currently stored problems. */
  public getCatalogStats(): CatalogStats {
    return getCatalogStatistics(this.db, this.getCatalogRevision());
  }

  /** Every frontend ID in the catalog, for coverage checks without loading full problems. */
  public getFrontendIds(): string[] {
    const rows = this.db.prepare('SELECT frontend_question_id AS id FROM problems').all() as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /** Query historical import audit records with pagination. */
  public getImportHistory(options: { page?: number; limit?: number } = {}): {
    total: number;
    items: ImportHistoryItem[];
  } {
    return getImportHistoryRecords(this.db, options);
  }

  /** Retrieve a specific import record by audit ID. */
  public getImportHistoryById(id: string): ImportHistoryItem | null {
    return getImportHistoryRecordById(this.db, id);
  }

  /** Read a durable replay result. */
  public getImportResult(id: string): ImportSummary | null {
    return getImportResultRecord(this.db, id);
  }

  // ==========================================
  // Settings Methods
  // ==========================================

  /** Retrieve user preference settings. */
  public getSettings(): UserSettings {
    return getUserSettings(this.db);
  }

  /** Atomically update user preference settings. */
  public async updateSettings(input: UpdateSettingsInput): Promise<UserSettings> {
    return this.protectedWrite(() => updateUserSettingsTransaction(this.db, input));
  }

  /** Record one observed snapshot success. */
  public recordSnapshotSuccess(
    questionId: string,
    version: number,
    at: string,
    precision: TimePrecision,
    result: string,
    zone: string | null,
    correction: boolean,
    now: number
  ): void {
    recordSnapshotSuccessEntry(this.db, questionId, version, at, precision, result, zone, correction, now);
  }

  // ==========================================
  // Practice Record Methods
  // ==========================================

  /** Get the current practice integer revision number. */
  public getPracticeRevision(): number {
    return getPracticeRevision(this.db);
  }

  /** Add a manual practice record for a specific problem. */
  public async createPracticeRecord(input: CreatePracticeRecordInput): Promise<PracticeRecord> {
    const [created] = await this.createPracticeRecords([input]);
    return created.record;
  }

  /**
   * Add several practice records atomically: every record is created (or
   * replayed from its operation ID) in one transaction after one backup, or
   * nothing is written. Problems are resolved before any write.
   */
  public async createPracticeRecords(
    inputs: CreatePracticeRecordInput[],
    batchFingerprint?: string,
  ): Promise<Array<{ record: PracticeRecord; replayed: boolean }>> {
    const prepared: PreparedPracticeInsert[] = inputs.map((input, index) => {
      const validated = createPracticeRecordSchema.parse(input);
      const precision: TimePrecision =
        validated.timePrecision ?? (validated.practicedAt.includes('T') ? 'datetime' : 'date');
      const problem = this.getProblem(validated.questionFrontendId, 'frontendId');
      if (!problem) {
        throw new Error(`Problem '${validated.questionFrontendId}' not found in catalog.`);
      }
      const fingerprint = withBatchFingerprint(practiceFingerprint(validated, precision), index === 0 ? batchFingerprint : undefined);
      return { problem, validated, precision, fingerprint };
    });

    const run = this.writeQueue.then(async () => {
      // A batch made only of replays is answered without a backup or a write.
      const replays = prepared.map((item) =>
        replayPracticeOperation(this.db, item.validated.operationId, item.fingerprint, (id) => this.getPracticeRecord(id))
      );
      if (replays.every(Boolean)) {
        return replays.map((record) => ({ record: record!, replayed: true }));
      }

      if (prepared.length > 1 && this.backupManager) {
        await this.backupManager.performPreImportBackup(this.db);
      }

      const results = insertPracticeRecordsTransaction(this.db, prepared, this.getSettings().timezone);
      if (prepared.length === 1) this.scheduleRoutineBackup();
      return results.map(({ id, replayed }) => ({ record: this.getPracticeRecord(id)!, replayed }));
    });

    this.writeQueue = run.then(() => {}, () => {});
    return run;
  }

  /** Update an existing active manual practice record. */
  public async updatePracticeRecord(id: string, input: UpdatePracticeRecordInput): Promise<PracticeRecord> {
    const validated = updatePracticeRecordSchema.parse(input);

    return this.protectedWrite(() => {
      const existing = this.getPracticeRecord(id);
      if (!existing || existing.status === 'revoked') {
        throw new Error(`Practice record '${id}' not found or has been revoked.`);
      }
      if (validated.expectedRevision !== undefined && validated.expectedRevision !== existing.revision) {
        throw new PracticeConflictError(
          'RECORD_REVISION_MISMATCH',
          'This practice record changed. Reload it before saving your correction.'
        );
      }

      updatePracticeRecordTransaction(this.db, id, validated, existing);
      return this.getPracticeRecord(id)!;
    });
  }

  /** Revoke an active manual practice record with an audit trail. */
  public async revokePracticeRecord(id: string, expectedRevision?: number): Promise<PracticeRecord> {
    return this.protectedWrite(() => {
      const existing = this.getPracticeRecord(id);
      if (!existing || existing.status === 'revoked') {
        throw new Error(`Practice record '${id}' not found or already revoked.`);
      }
      if (expectedRevision !== undefined && expectedRevision !== existing.revision) {
        throw new PracticeConflictError(
          'RECORD_REVISION_MISMATCH',
          'This practice record changed. Reload it before revoking.'
        );
      }

      revokePracticeRecordTransaction(this.db, id, existing.questionId);
      return this.getPracticeRecord(id)!;
    });
  }

  /**
   * Revoke several active records in one transaction: either all are revoked or none is.
   *
   * @throws PracticeConflictError when a record's revision differs from `expectedRevision`.
   * @throws Error when a record is missing or already revoked.
   */
  public async revokePracticeRecords(records: Array<{ id: string; expectedRevision: number }>): Promise<void> {
    return this.protectedTransaction(() => {
      for (const { id, expectedRevision } of records) {
        const existing = this.getPracticeRecord(id);
        if (!existing || existing.status === 'revoked') {
          throw new Error(`Practice record '${id}' not found or already revoked.`);
        }
        if (expectedRevision !== existing.revision) {
          throw new PracticeConflictError('RECORD_REVISION_MISMATCH', 'This practice record changed. Reload it before revoking.');
        }
        revokePracticeRecordRow(this.db, id, existing.questionId);
      }
    });
  }

  /** Retrieve a single practice record by ID. */
  public getPracticeRecord(id: string): PracticeRecord | null {
    return getPracticeRecord(this.db, id);
  }

  /** List paginated and filtered manual practice records. */
  public queryPracticeRecords(input: PracticeQueryInput = {}): {
    total: number;
    page: number;
    limit: number;
    items: PracticeRecord[];
  } {
    return queryPracticeRecords(this.db, input);
  }

  // ==========================================
  // Progress Snapshot Methods
  // ==========================================

  /** Older callers accept either ID. Resolve against the catalog, even when its canonical row has no snapshot. */
  public getProgressSnapshot(value: string, by?: 'id' | 'frontendId'): ProgressSnapshot | null {
    if (by === 'id') return getProgressSnapshot(this.db, value);
    if (!by && this.db.prepare('SELECT 1 FROM problems WHERE question_id = ?').get(value)) {
      return getProgressSnapshot(this.db, value);
    }
    const problem = this.db.prepare('SELECT question_id FROM problems WHERE frontend_question_id = ?').get(value);
    return problem ? getProgressSnapshot(this.db, String(problem.question_id)) : null;
  }

  /** List progress snapshots. */
  public queryProgressSnapshots(options: { page?: number; limit?: number; status?: 'active' | 'revoked' } = {}): {
    total: number;
    items: ProgressSnapshot[];
  } {
    return queryProgressSnapshots(this.db, options);
  }

  /** Correct or manually update an existing progress snapshot. */
  public async updateProgressSnapshot(
    questionIdOrFrontendId: string,
    input: UpdateProgressSnapshotInput,
    by?: 'id' | 'frontendId'
  ): Promise<ProgressSnapshot> {
    return this.protectedTransaction(() => {
      const existing = this.snapshotForWrite(questionIdOrFrontendId, by, input.expectedVersion);

      updateProgressSnapshotTransaction(
        this.db,
        existing,
        input,
        (qId, ver, at, prec, res, zone, corr, n) =>
          this.recordSnapshotSuccess(qId, ver, at, prec, res, zone, corr, n),
        () => (this.db.prepare("UPDATE catalog_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'practice_revision'").run(), this.getPracticeRevision())
      );

      return getProgressSnapshot(this.db, existing.questionId)!;
    });
  }

  /** Revoke a progress snapshot with an audit trail. */
  public async revokeProgressSnapshot(
    questionIdOrFrontendId: string,
    reason = 'manual_revocation',
    by?: 'id' | 'frontendId',
    expectedVersion?: number
  ): Promise<ProgressSnapshot> {
    return this.protectedTransaction(() => {
      const existing = this.snapshotForWrite(questionIdOrFrontendId, by, expectedVersion);

      revokeProgressSnapshotTransaction(
        this.db,
        existing,
        reason,
        () => (this.db.prepare("UPDATE catalog_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'practice_revision'").run(), this.getPracticeRevision())
      );

      return getProgressSnapshot(this.db, existing.questionId)!;
    });
  }

  /** Called inside the write transaction so consent applies to the version the editor showed. */
  private snapshotForWrite(id: string, by?: 'id' | 'frontendId', expectedVersion?: number): ProgressSnapshot {
    const snapshot = this.getProgressSnapshot(id, by);
    if (snapshot && expectedVersion !== undefined && snapshot.version !== expectedVersion) {
      throw new SnapshotWriteError('SNAPSHOT_VERSION_MISMATCH', 'The snapshot changed. Reload it before saving or revoking it.');
    }
    if (!snapshot || snapshot.status === 'revoked') {
      throw new SnapshotWriteError('SNAPSHOT_NOT_FOUND', `Progress snapshot for problem '${id}' not found or already revoked.`);
    }
    return snapshot;
  }

  /** Retrieve audit history of past versions for a progress snapshot. */
  public getProgressSnapshotHistory(questionId: string): ProgressSnapshotHistory[] {
    return getProgressSnapshotHistory(this.db, questionId);
  }

  /** Preflight inspection and conflict detection for incoming progress candidates. */
  public previewProgressImport(requestInput: ProgressImportPreviewRequest): ProgressImportPreview {
    return previewProgressImport(
      this.db,
      requestInput,
      this.getCatalogRevision(),
      this.getPracticeRevision(),
      this.getSettings().timezone,
      (val, by) => this.getProblem(val, by)
    );
  }

  /** Commit a validated progress import preview atomically. */
  public async commitProgressImport(
    previewId: string,
    preview: ProgressImportPreview,
    confirmedFrontendIds: string[] = [],
    confirmedItemIndexes: number[] = []
  ): Promise<ProgressImportSummary> {
    const run = this.writeQueue.then(async () => {
      const existingSummary = this.getProgressImportResult(previewId);
      if (existingSummary) return existingSummary;

      const checkRevisions = () => {
        if (this.getCatalogRevision() !== preview.catalogRevision || this.getPracticeRevision() !== preview.practiceRevision) {
          throw new ProgressImportError('DATABASE_CHANGED', 'Database revision has changed since preview was generated. Please regenerate preview.');
        }
      };
      checkRevisions();
      const toCommit = selectProgressItems(preview, confirmedFrontendIds, confirmedItemIndexes);

      const hasMutations = toCommit.some((item) => item.action !== 'unchanged');
      if (this.backupManager && hasMutations) {
        await this.backupManager.performPreImportBackup(this.db);
      }

      commitProgressImportTransaction(
        this.db,
        previewId,
        preview,
        toCommit,
        checkRevisions,
        (qId, ver, at, prec, res, zone, corr, n) =>
          this.recordSnapshotSuccess(qId, ver, at, prec, res, zone, corr, n),
        () => (this.db.prepare("UPDATE catalog_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'practice_revision'").run(), this.getPracticeRevision())
      );

      return this.getProgressImportResult(previewId)!;
    });

    this.writeQueue = run.then(() => {}, () => {});
    return run;
  }

  /** Read a durable progress import replay result. */
  public getProgressImportResult(id: string): ProgressImportSummary | null {
    return getProgressImportResult(this.db, id);
  }

  /** Query historical progress import audit records with pagination. */
  public getProgressImportHistory(options: { page?: number; limit?: number } = {}): {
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
    return getProgressImportHistory(this.db, options);
  }

  // ==========================================
  // Statistics & Dashboard Raw Data Methods
  // ==========================================

  /** Calculate aggregated statistics across practice records and progress snapshots. */
  public getPracticeStats(): PracticeStats {
    return getPracticeStatistics(this.db);
  }

  /** Get the current planning integer revision number from metadata. */
  public getPlanningRevision(): number {
    const row = this.db
      .prepare("SELECT value FROM catalog_meta WHERE key = 'planning_revision'")
      .get() as { value: string } | undefined;
    return row ? parseInt(row.value, 10) : 0;
  }

  /** Same-connection mutations and external commits both invalidate derived read models. */
  public dataStamp(): string {
    const row = this.db.prepare(
      "SELECT total_changes() || ':' || data_version AS stamp FROM pragma_data_version"
    ).get() as { stamp: string };
    return row.stamp;
  }

  private analyticsSnapshot?: { stamp: string; raw: ReturnType<typeof getDashboardRawDataRecords> };

  /** Business revisions cover local mutations. data_version also detects external SQLite commits. */
  public dashboardSnapshot() {
    if (this.db.isTransaction) return this.getDashboardRawData();
    this.db.exec('BEGIN');
    try {
      const { stamp } = this.db.prepare(`
        SELECT json_array(
          (SELECT value FROM catalog_meta WHERE key='catalog_revision'),
          (SELECT value FROM catalog_meta WHERE key='practice_revision'),
          (SELECT value FROM catalog_meta WHERE key='planning_revision'),
          (SELECT value FROM settings WHERE key='timezone'), data_version
        ) AS stamp FROM pragma_data_version
      `).get() as { stamp: string };
      if (this.analyticsSnapshot?.stamp !== stamp) {
        this.analyticsSnapshot = { stamp, raw: this.getDashboardRawData() };
      }
      return this.analyticsSnapshot.raw;
    } finally {
      this.db.exec('COMMIT');
    }
  }

  private analysisWindow?: {
    raw: ReturnType<typeof getDashboardRawDataRecords>;
    zone: string;
    from: number;
    until: number;
    sourceDays: Array<[string, string]>;
  };

  /** A future instant or a relevant local midnight can change reports without any write. */
  public dashboardWindow(now: number, requestedZone?: string) {
    const raw = this.dashboardSnapshot();
    const zone = requestedZone ?? raw.userTimezone ?? 'UTC';
    const cached = this.analysisWindow;
    if (cached && cached.raw === raw && cached.zone === zone && now >= cached.from && now < cached.until &&
        cached.sourceDays.every(([source, day]) => localDate(now, source) === day)) return cached;

    const zones = new Set([zone]);
    let until = Infinity;
    const consider = (at: string, precision: string, source: string | null | undefined) => {
      if (precision === 'date') {
        if (source) zones.add(source);
      } else {
        const instant = Date.parse(at);
        if (instant > now && instant < until) until = instant;
      }
    };
    for (const r of raw.manualRecords) consider(r.practicedAt, r.timePrecision, r.sourceTimezone);
    for (const s of raw.snapshots) consider(s.lastSubmittedAt, s.timePrecision, s.sourceTimezone);
    for (const s of raw.snapshotSuccesses) consider(s.eventTime, s.precision, s.sourceTimezone);
    const sourceDays: Array<[string, string]> = [...zones].filter(isTimeZone).map(z => [z, localDate(now, z)]);
    const window = { raw, zone, from: now, until, sourceDays };
    if (!this.db.isTransaction) this.analysisWindow = window;
    return window;
  }

  /** Fetch all raw data required for pure dashboard statistical aggregation. */
  public getDashboardRawData(): {
    problems: CatalogProblem[];
    manualRecords: PracticeRecord[];
    snapshots: (ProgressSnapshot & { sourceTimezone: string | null })[];
    snapshotSuccesses: DashboardSnapshotSuccess[];
    catalogUpdatedAt: number | null;
    practiceUpdatedAt: number | null;
    userTimezone: string | null;
    revision: RevisionStamp;
  } {
    return getDashboardRawDataRecords(
      this.db,
      this.getCatalogRevision(),
      this.getPracticeRevision(),
      this.getPlanningRevision()
    );
  }

  // ==========================================
  // Notes & Knowledge Base Export Methods
  // ==========================================

  /** Retrieve a problem's long-form note by frontend question ID. */
  public getProblemNote(questionFrontendId: string): ProblemNote | null {
    return getProblemNote(this.db, questionFrontendId);
  }

  /** Create or update a problem's long-form note atomically. */
  public upsertProblemNote(questionFrontendId: string, content: string, expectedContentHash?: string): ProblemNote {
    if (expectedContentHash === undefined) return upsertProblemNote(this.db, questionFrontendId, content);
    const [note] = upsertProblemNotesTransaction(this.db, [{ questionFrontendId, content }], current => {
      if (contentHash(current.get(questionFrontendId) ?? '') !== expectedContentHash) throw new NoteContentConflictError();
    });
    return note;
  }

  /**
   * Create or replace several notes in one transaction after one backup.
   * `guard` runs inside the transaction so callers can refuse the whole batch
   * when any note changed since it was read.
   */
  public saveProblemNotes(
    entries: Array<{ questionFrontendId: string; content: string }>,
    guard?: (current: Map<string, string>) => void
  ): Promise<ProblemNote[]> {
    return this.protectedWrite(() => upsertProblemNotesTransaction(this.db, entries, guard),
      entries.length > 1 ? 'before' : 'scheduled');
  }

  /** Query problem note summaries with practice activity, difficulty, and tag filters. */
  public listProblemNotes(query: Partial<ProblemNoteListQuery> = {}): ProblemNoteListResponse {
    return listProblemNoteSummaries(this.db, query);
  }

  /** Export all user configurations, strategies, records, and notes to a portable SnapshotBundle. */
  public exportSnapshotBundle(): SnapshotBundle {
    return exportSnapshotBundle(this.db);
  }

  /** Export catalog and all saved business history for another device. */
  public exportMigrationBundle(versionOrOptions: 2 | 3 | 5 | { formatVersion?: 2 | 3 | 5 } = 5): SnapshotBundleV2 | SnapshotBundleV3 | SnapshotBundleV5 {
    return exportMigrationBundle(this.db, '1.6.0', versionOrOptions);
  }

  /** Atomically restore database state from a SnapshotBundle with automatic safety backup. */
  public async importSnapshotBundle(bundle: unknown): Promise<BundleRestoreResult> {
    const mgr = this.backupManager ?? new BackupManager(this.options.backupDir ?? './backups');
    const run = this.writeQueue.then(async () => {
      const result = await importSnapshotBundle(this.db, mgr, bundle, this.options.backupDir ?? './backups');
      // Restored profiles can carry exactly the same revision numbers as the previous profile.
      this.analyticsSnapshot = undefined;
      return result;
    });
    this.writeQueue = run.then(() => {}, () => {});
    return run;
  }

  /** Generate full Obsidian knowledge base ZIP archive buffer. */
  public generateObsidianZip(scope: 'all' | 'practiced' = 'all', lang: 'en' | 'zh' = 'en'): Buffer {
    return generateKnowledgeZip(this.db, scope, lang);
  }

  /** The same knowledge base files as the ZIP, for writing into a directory. */
  public generateKnowledgeFiles(scope: 'all' | 'practiced' = 'all', lang: 'en' | 'zh' = 'en'): Array<{ name: string; content: string }> {
    return generateKnowledgeEntries(this.db, scope, lang);
  }

  /** Export the complete note for one displayed problem number. */
  public generateProblemFile(frontendId: string, lang: 'en' | 'zh') {
    const row = this.db.prepare('SELECT question_id FROM problems WHERE frontend_question_id=?').get(frontendId);
    return row ? generateProblemFiles(this.db, { questionId: String(row.question_id) }, lang).files[0] : undefined;
  }

  /** Generate Notion database CSV tables (problems summary and practice history). */
  public generateNotionCsvs(scope: 'all' | 'practiced' = 'all'): { problemsSummaryCsv: string; practiceHistoryCsv: string } {
    return generateNotionCsvs(this.db, scope);
  }
}
