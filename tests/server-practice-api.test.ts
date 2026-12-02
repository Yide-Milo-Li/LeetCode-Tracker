/**
 * Automated test suite for Fastify Practice & Progress API endpoints (/api/v1).
 * Tests manual practice records CRUD, revision drift, progress snapshots,
 * Gemini format assistant integration (mocked), import preview, conflict handling,
 * commit transactions, durable summary replay, practice statistics, and timezone settings.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CatalogStore } from '../packages/database/src/store.ts';
import { buildApp } from '../apps/server/src/app.ts';
import {
  GeminiAssistant,
  GeminiFormatError,
  type IGeminiAssistant,
  type GeminiFormatResult,
  type GeminiAssistantStatus,
} from '../apps/server/src/gemini.ts';

/** Mock Gemini Assistant for hermetic testing. */
class MockGeminiAssistant implements IGeminiAssistant {
  public configured: boolean = true;
  public model: string = 'models/gemini-4-hydrogen';
  public fallbackModels: string[] = [];
  public shouldFail: boolean = false;
  public failureCode: string = 'GEMINI_UNAVAILABLE';
  public failureStatus: number = 503;

  public async formatProgressText(rawText: string, batchYear?: number): Promise<GeminiFormatResult> {
    if (this.shouldFail) {
      throw new GeminiFormatError(this.failureCode, 'Simulated Gemini failure', this.failureStatus);
    }
    if (!this.configured) {
      throw new GeminiFormatError('GEMINI_NOT_CONFIGURED', 'GEMINI_API_KEY is not configured', 503);
    }

    // Simple mock parsing logic
    return {
      candidates: [
        {
          frontendId: '1',
          title: 'Two Sum',
          lastResult: 'Accepted',
          lastSubmitted: `${batchYear || 2026}-01-15`,
          submissions: 5,
        },
        {
          frontendId: '2',
          title: 'Add Two Numbers',
          lastResult: 'Wrong Answer',
          lastSubmitted: `${batchYear || 2026}-02-01`,
          submissions: 2,
        },
      ],
      unparsedSnippets: rawText.includes('GARBAGE') ? ['GARBAGE'] : [],
      model: this.model,
    };
  }

  public getStatus(): GeminiAssistantStatus {
    return {
      configured: this.configured,
      model: this.model,
      fallbackModels: this.fallbackModels,
    };
  }
}

describe('Practice & Progress API Endpoints', () => {
  /** Helper to initialize in-memory store and app with seeded catalog problems. */
  async function setupTestApp(mockAssistant?: IGeminiAssistant) {
    const db = new DatabaseSync(':memory:');
    const store = new CatalogStore(db, { skipBackup: true });
    // Seed problems 1, 2, 3
    db.prepare(`
      INSERT INTO problems (
        question_id, frontend_question_id, title, title_slug, url, difficulty, is_paid_only, source, updated_at
      ) VALUES
        ('q1', '1', 'Two Sum', 'two-sum', 'https://leetcode.com/problems/two-sum/', 'Easy', 0, 'leetcode.com', 1000),
        ('q2', '2', 'Add Two Numbers', 'add-two-numbers', 'https://leetcode.com/problems/add-two-numbers/', 'Medium', 0, 'leetcode.com', 1000),
        ('q3', '3', 'Longest Substring', 'longest-substring', 'https://leetcode.com/problems/longest-substring/', 'Medium', 0, 'leetcode.com', 1000)
    `).run();
    const assistant = mockAssistant ?? new MockGeminiAssistant();
    const app = await buildApp({ store, geminiAssistant: assistant, disableStatic: true });
    return { db, store, app, assistant };
  }

  describe('Practice Records Endpoints', () => {
    it('creates, reads, updates, and revokes manual practice records', async () => {
      const { app } = await setupTestApp();

      // 1. Create a record
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/practice-records',
        payload: {
          questionFrontendId: '1',
          practicedAt: '2026-03-01T10:00:00Z',
          completed: true,
          notes: 'Optimal hash map approach',
        },
      });
      assert.equal(createRes.statusCode, 201);
      const created = JSON.parse(createRes.payload);
      assert.ok(created.id);
      assert.equal(created.questionFrontendId, '1');
      assert.equal(created.completed, true);
      assert.equal(created.notes, 'Optimal hash map approach');

      // 2. Query practice records
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/practice-records?questionFrontendId=1',
      });
      assert.equal(listRes.statusCode, 200);
      const listBody = JSON.parse(listRes.payload);
      assert.equal(listBody.total, 1);
      assert.equal(listBody.items[0].id, created.id);

      // 3. Update the record
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/practice-records/${created.id}`,
        payload: {
          notes: 'Updated notes with follow-up complexity analysis',
        },
      });
      assert.equal(patchRes.statusCode, 200);
      const updated = JSON.parse(patchRes.payload);
      assert.equal(updated.notes, 'Updated notes with follow-up complexity analysis');

      // 4. Revoke the record
      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/practice-records/${created.id}`,
      });
      assert.equal(delRes.statusCode, 200);
      const revoked = JSON.parse(delRes.payload);
      assert.equal(revoked.status, 'revoked');
      assert.ok(revoked.revokedAt);

      // 5. Query excluding revoked (default)
      const listAfterRevoke = await app.inject({
        method: 'GET',
        url: '/api/v1/practice-records?questionFrontendId=1',
      });
      assert.equal(JSON.parse(listAfterRevoke.payload).total, 0);

      // 6. Query including revoked
      const listWithRevoked = await app.inject({
        method: 'GET',
        url: '/api/v1/practice-records?questionFrontendId=1&status=all',
      });
      assert.equal(JSON.parse(listWithRevoked.payload).total, 1);
    });

    it('validates practice record input bounds and rejects invalid requests', async () => {
      const { app } = await setupTestApp();

      // Empty practicedAt
      const badRes = await app.inject({
        method: 'POST',
        url: '/api/v1/practice-records',
        payload: {
          questionFrontendId: '1',
          practicedAt: '   ',
          completed: true,
        },
      });
      assert.equal(badRes.statusCode, 400);

      // Nonexistent problem
      const notFoundProblemRes = await app.inject({
        method: 'POST',
        url: '/api/v1/practice-records',
        payload: {
          questionFrontendId: '99999',
          practicedAt: '2026-03-01T10:00:00Z',
          completed: true,
        },
      });
      assert.equal(notFoundProblemRes.statusCode, 404);
    });
  });

  describe('Progress Snapshots Endpoints', () => {
    it('uses catalog identities through correction, revocation and reactivation of a colliding display number', async t => {
      const { store, app, db } = await setupTestApp();
      t.after(async () => { await app.close(); db.close(); });
      await store.importJsonl([
        { id: '47', questionId: '314', title: 'First fixture', difficulty: 'Easy' },
        { id: '314', questionId: '927', title: 'Second fixture', difficulty: 'Easy' },
      ].map(problem => JSON.stringify(problem)).join('\n'));
      const observation = (frontendId: string, lastResult = 'Accepted') => ({
        frontendId, lastSubmitted: '2026-04-11', lastResult, submissions: 3,
      });
      async function preview(...candidates: ReturnType<typeof observation>[]) {
        const response = await app.inject({ method: 'POST', url: '/api/v1/progress-imports/preview', payload: { candidates } });
        assert.equal(response.statusCode, 200, response.body);
        return response.json();
      }
      const commit = (previewId: string) => app.inject({ method: 'POST', url: '/api/v1/progress-imports', payload: { previewId } });
      const path = '/api/v1/progress-snapshots/314';
      assert.equal((await commit((await preview(observation('314'))).previewId)).json().insertedCount, 1);
      assert.equal((await app.inject(path)).statusCode, 404);
      assert.equal((await app.inject(path + '?by=frontendId')).json().questionId, '927');
      assert.equal((await commit((await preview(observation('47'))).previewId)).json().insertedCount, 1);
      const corrected = await app.inject({ method: 'PATCH', url: path + '?by=id', payload: { totalSubmissions: 6 } });
      assert.equal(corrected.json().questionFrontendId, '47');
      const revoked = await app.inject({ method: 'DELETE', url: path, payload: { reason: 'Wrong source' } });
      assert.equal(revoked.json().version, 3);
      const next = await preview(observation('47', 'Wrong Answer'), observation('2'));
      assert.deepEqual([next.insertCount, next.updateCount], [1, 1]);
      const [first, replay] = await Promise.all([commit(next.previewId), commit(next.previewId)]);
      assert.equal(first.statusCode, 200, first.body);
      assert.deepEqual(replay.json(), first.json());
      assert.deepEqual([first.json().insertedCount, first.json().updatedCount], [1, 1]);
      const current = (await app.inject(path)).json();
      assert.deepEqual([current.status, current.version, current.hasAccepted], ['active', 4, false]);
      assert.equal((await app.inject(path + '?by=frontendId')).json().version, 1);
      const history = (await app.inject(path + '/history?by=id')).json().items;
      assert.deepEqual(history.map((row: { version: number; status: string; totalSubmissions: number }) =>
        [row.version, row.status, row.totalSubmissions]), [[4, 'active', 3], [3, 'revoked', 6], [2, 'active', 6], [1, 'active', 3]]);
      assert.equal(history[0].importId, next.previewId);
      assert.equal(history[0].reason, 'import_reactivation');
      assert.deepEqual(db.prepare('SELECT version FROM snapshot_successes WHERE question_id=?').all('314'), []);
    });

    it('requires one preview row per contradictory problem and applies its actual change once', async t => {
      const { store, app, db } = await setupTestApp();
      t.after(async () => { await app.close(); db.close(); });
      const observed = { frontendId: '1', lastSubmitted: '2026-04-10', lastResult: 'Accepted', submissions: 2 };
      const newer = { ...observed, lastSubmitted: '2026-04-11', lastResult: 'Wrong Answer', submissions: 3 };
      const payload = { candidates: [observed, { ...observed, frontendId: '2' }, observed, newer] };
      const prepare = () => app.inject({ method: 'POST', url: '/api/v1/progress-imports/preview', payload });
      let batch = (await prepare()).json();
      const commit = (decisions: object) => app.inject({
        method: 'POST', url: '/api/v1/progress-imports', payload: { previewId: batch.previewId, ...decisions },
      });
      const choices = batch.items.flatMap((row: { action: string }, index: number) => row.action === 'conflict' ? [index] : []);
      assert.deepEqual([choices.length, batch.duplicateCount], [2, 1]);
      for (const decision of [{ confirmedFrontendIds: ['1'] }, { confirmedItemIndexes: choices }, { confirmedItemIndexes: [99] }]) {
        assert.equal((await commit(decision)).json().error, 'INVALID_SELECTION');
        assert.equal(store.queryProgressSnapshots().total, 0);
      }
      assert.equal((await commit({ confirmedItemIndexes: [choices[0]] })).json().insertedCount, 2);
      batch = (await prepare()).json();
      const changed = (await commit({ confirmedItemIndexes: [choices[1]] })).json();
      assert.deepEqual([changed.updatedCount, changed.unchangedCount], [1, 1]);
      const current = store.getProgressSnapshot('q1')!;
      assert.deepEqual([current.version, current.totalSubmissions, current.lastResult, current.hasAccepted], [2, 3, 'Wrong Answer', true]);
      batch = (await prepare()).json();
      assert.equal((await commit({ confirmedItemIndexes: [choices[1]] })).json().unchangedCount, 2);
      assert.equal(store.getProgressSnapshotHistory('q1').length, 2);
    });

    it('rejects invalid counts and blank results without blocking valid progress in the same batch', async t => {
      const { app, db, store } = await setupTestApp();
      t.after(async () => { await app.close(); db.close(); });
      const row = { frontendId: '1', lastSubmitted: '2026-04-11', lastResult: 'Accepted' };
      const invalid = ['-2', '1.5', '2 of 3', 2.5, Number.MAX_SAFE_INTEGER + 1].map(submissions => ({ ...row, submissions }));
      const candidates = [...invalid, { ...row, lastResult: ' ', submissions: 1 }, { ...row, lastResult: '', submissions: 2 },
        { ...row, frontendId: '2', submissions: '1,234 submissions' }, { ...row, frontendId: '404', submissions: 1 }];
      const preview = await app.inject({ method: 'POST', url: '/api/v1/progress-imports/preview', payload: { candidates } });
      assert.equal(preview.statusCode, 200);
      const batch = preview.json();
      assert.deepEqual(batch.errors.map((error: { index: number }) => error.index), [0, 1, 2, 3, 4, 5, 6]);
      const committed = await app.inject({ method: 'POST', url: '/api/v1/progress-imports', payload: { previewId: batch.previewId } });
      assert.equal(committed.statusCode, 200);
      assert.deepEqual(committed.json().errors.slice(0, -1), batch.errors);
      assert.equal(committed.json().errors.at(-1).index, 8);
      assert.match(committed.json().errors.at(-1).message, /#404/);
      assert.equal(store.getProgressSnapshot('q1'), null);
      assert.equal(store.getProgressSnapshot('q2')?.totalSubmissions, 1234);

      // A previous build could persist both bad values. The detail form must still
      // be able to show and repair that row without silently guessing a submission count.
      db.prepare("UPDATE progress_snapshots SET total_submissions=2.5, last_result='' WHERE question_id='q2'").run();
      const path = '/api/v1/progress-snapshots/q2';
      assert.equal((await app.inject(path)).json().totalSubmissions, 2.5);
      const patch = (payload: object) => app.inject({ method: 'PATCH', url: path, payload });
      assert.equal((await patch({ totalSubmissions: 12 })).statusCode, 400);
      assert.equal((await patch({ totalSubmissions: 12, lastResult: 'Accepted' })).statusCode, 200);
      assert.equal((await app.inject(path)).json().totalSubmissions, 12);
    });

    it('requires consent to move a precise submission backwards within the same day', async t => {
      const { app, db, store } = await setupTestApp();
      t.after(async () => { await app.close(); db.close(); });
      const row = { frontendId: '1', lastSubmitted: '2026-04-11T20:00:00Z', lastResult: 'Accepted', submissions: 2 };
      const prepare = async (lastSubmitted: string, submissions: number, lastResult = row.lastResult) => (await app.inject({
        method: 'POST', url: '/api/v1/progress-imports/preview', payload: { candidates: [{ ...row, lastSubmitted, submissions, lastResult }] },
      })).json();
      const commit = (previewId: string, confirmedFrontendIds?: string[]) => app.inject({
        method: 'POST', url: '/api/v1/progress-imports', payload: { previewId, confirmedFrontendIds },
      });
      await commit((await prepare(row.lastSubmitted, 2)).previewId);
      const older = await prepare('2026-04-11T15:00:00+04:00', 3);
      assert.equal(older.items[0].conflictType, 'older_date');
      assert.equal((await commit(older.previewId)).statusCode, 400);
      assert.equal(store.getProgressSnapshot('q1')?.version, 1);
      assert.equal((await commit(older.previewId, ['1'])).json().updatedCount, 1);
      const newer = await prepare('2026-04-11T12:00:00Z', 4);
      assert.equal(newer.items[0].action, 'update');
      assert.equal((await commit(newer.previewId)).json().updatedCount, 1);

      // Existing rows can contain an offset-bearing timestamp as entered in the correction form.
      await store.updateProgressSnapshot('q1', { lastSubmittedAt: '2026-04-12T00:30:00+10:00' });
      assert.equal((await prepare('2026-04-11T14:30:00Z', 4)).items[0].action, 'unchanged');
      assert.equal((await prepare('2026-04-11T14:30:00Z', 4, 'Wrong Answer')).items[0].conflictType, 'conflicting_result_same_date_count');
      assert.equal((await prepare('2026-04-11T15:30:00Z', 5)).items[0].action, 'update');
    });

    it('preserves independent snapshot successes and their time zones across corrections', async t => {
      const { app, db, store } = await setupTestApp();
      t.after(async () => { await app.close(); db.close(); });
      const zone = 'America/New_York';
      const observe = async (date: string, result: string, count: number) => {
        const batch = store.previewProgressImport({ sourceTimezone: zone, candidates: [
          { frontendId: '1', lastSubmitted: date, lastResult: result, submissions: count },
        ] });
        await store.commitProgressImport(batch.previewId, batch);
      };
      const patch = (payload: object) => app.inject({ method: 'PATCH', url: '/api/v1/progress-snapshots/q1', payload });
      const successes = () => db.prepare("SELECT event_time, source_timezone FROM snapshot_successes WHERE question_id='q1' ORDER BY version")
        .all().map(row => [row.event_time, row.source_timezone]);
      await observe('2026-04-09', 'Accepted', 1);
      await observe('2026-04-10', 'Accepted', 2);
      await observe('2026-04-11', 'Wrong Answer', 3);
      const initial = [['2026-04-09', zone], ['2026-04-10', zone]];
      assert.deepEqual(successes(), initial);
      // The renderer also sends the displayed time and result when only the count was edited.
      const corrected = await patch({ lastSubmittedAt: '2026-04-11', timePrecision: 'date', lastResult: 'Wrong Answer', totalSubmissions: 4 });
      assert.equal(corrected.json().hasAccepted, true);
      assert.deepEqual(successes(), initial);
      assert.equal(db.prepare("SELECT source_timezone AS zone FROM progress_snapshots WHERE question_id='q1'").get()?.zone, zone);
      await patch({ lastResult: 'Accepted' });
      await patch({ totalSubmissions: 5 });
      assert.deepEqual(successes(), [...initial, ['2026-04-11', zone]]);
      await patch({ lastSubmittedAt: '2026-04-12' });
      assert.deepEqual(successes(), [...initial, ['2026-04-12', zone]]);
      assert.equal((await patch({ lastResult: 'Wrong Answer' })).json().hasAccepted, true);
      assert.deepEqual(successes(), initial);
      assert.match((await app.inject('/api/v1/export/markdown/1')).body, /^status: Solved$/m);
      await store.revokeProgressSnapshot('q1');
      assert.deepEqual(successes(), []);
    });

    it('rejects stale corrections and revocations even after reactivation and accepts legacy unversioned writes', async t => {
      const { app, db, store } = await setupTestApp();
      t.after(async () => { await app.close(); db.close(); });
      const row = { frontendId: '1', lastSubmitted: '2026-04-11', lastResult: 'Accepted', submissions: 2 };
      const observe = async () => {
        const preview = store.previewProgressImport({ candidates: [row] });
        await store.commitProgressImport(preview.previewId, preview);
      };
      await observe();
      const url = '/api/v1/progress-snapshots/1?by=frontendId';
      const patch = (payload: object) => app.inject({ method: 'PATCH', url, payload });
      const remove = (payload: object) => app.inject({ method: 'DELETE', url, payload });
      assert.equal((await patch({ lastSubmittedAt: '2026-02-31' })).statusCode, 400);
      assert.equal((await remove({ expectedVersion: 'bad' })).statusCode, 400);
      const concurrent = await Promise.all([4, 5].map(totalSubmissions => patch({ totalSubmissions, expectedVersion: 1 })));
      assert.deepEqual(concurrent.map(res => res.statusCode).sort(), [200, 409]);
      assert.equal((await remove({ expectedVersion: 2 })).statusCode, 200);
      await observe();
      for (const response of [await patch({ totalSubmissions: 99, expectedVersion: 2 }), await remove({ expectedVersion: 2 })]) {
        assert.equal(response.statusCode, 409);
        assert.equal(response.json().error, 'SNAPSHOT_VERSION_MISMATCH');
      }
      assert.equal(store.getProgressSnapshot('q1')?.totalSubmissions, 2);
      assert.equal(store.getProgressSnapshotHistory('q1').length, 4);
      assert.equal((await patch({ totalSubmissions: 6 })).json().version, 5);
      assert.equal((await app.inject({ method: 'DELETE', url })).json().version, 6);
    });

    it('exports the complete manual history and review stage in a single Markdown download', async t => {
      const { app, db, store } = await setupTestApp();
      t.after(async () => { await app.close(); db.close(); });
      const records = Array.from({ length: 102 }, (_, i) => ({
        questionFrontendId: '1', practicedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(), completed: i === 0, notes: 'Attempt ' + i,
      }));
      const created = await store.createPracticeRecords(records);
      await store.revokePracticeRecord(created[101].record.id);
      db.prepare('INSERT INTO problem_review_state VALUES (?, ?, ?)').run('q1', JSON.stringify({ stage: 2 }), store.getPracticeRevision());
      const direct = await app.inject('/api/v1/export/markdown/1?lang=en');
      assert.equal(direct.statusCode, 200);
      assert.match(direct.body, /^status: Solved$/m);
      assert.match(direct.body, /^total_practices: 101$/m);
      assert.match(direct.body, /^review_stage: 2$/m);
      assert.match(direct.body, /Attempt 0 \|/);
      assert.doesNotMatch(direct.body, /Attempt 101 \|/);
      assert.equal(direct.body, store.generateKnowledgeFiles('practiced', 'en').find(file => file.name.endsWith('two-sum.md'))?.content);
      assert.equal((await app.inject('/api/v1/export/markdown/missing')).statusCode, 404);
    });

    it('exports the same scoped problems and active success evidence across Markdown and Notion', async t => {
      const { store, app, db } = await setupTestApp();
      t.after(async () => { await app.close(); db.close(); });
      const note = 'Unattempted problem with a saved explanation.';
      await store.upsertProblemNote('3', note);
      for (const [lastResult, submissions] of [['Accepted', 1], ['Wrong Answer', 2]] as const) {
        const preview = store.previewProgressImport({ candidates: [{ frontendId: '1', lastResult, submissions, lastSubmitted: '2026-04-11' }] });
        await store.commitProgressImport(preview.previewId, preview);
      }
      const files = store.generateKnowledgeFiles('practiced', 'en');
      const md = files.find(file => file.name.startsWith('problems/'))!.content;
      const direct = await app.inject('/api/v1/export/markdown/1?lang=en');
      assert.equal(direct.statusCode, 200);
      assert.equal(md, direct.body);
      assert.match(md, /^status: Solved$/m);
      assert.match(md, /^total_practices: 0$/m);
      assert.doesNotMatch(md, /Practice Timeline/);
      assert.match(files.find(file => file.name.endsWith('summary.csv'))!.content, /Solved/);
      assert.equal((await app.inject('/api/v1/export/notion-csv?table=summary&scope=practiced')).body,
        files.find(file => file.name.endsWith('summary.csv'))!.content);
      assert.ok((await app.inject('/api/v1/export/notion-csv?table=summary')).body.includes(note));
      assert.equal(files.some(file => file.content.includes(note)), false);
      assert.ok(store.generateKnowledgeFiles('all', 'en').some(file => file.content.includes(note)));
      await store.revokeProgressSnapshot('q1');
      assert.match((await app.inject('/api/v1/export/markdown/1?lang=zh')).body, /^status: Not Started$/m);
      assert.equal(store.generateKnowledgeFiles('practiced').some(file => file.name.startsWith('problems/')), false);
    });

    it('queries, updates, inspects history, and revokes progress snapshots', async () => {
      const { store, app } = await setupTestApp();

      // Seed an initial snapshot via store
      const preview = store.previewProgressImport({
        candidates: [
          {
            frontendId: '1',
            lastResult: 'Accepted',
            lastSubmitted: '2026-01-15',
            submissions: 3,
          },
        ],
      });
      await store.commitProgressImport(preview.previewId, preview);

      // 1. Query progress snapshots
      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/progress-snapshots/1',
      });
      assert.equal(getRes.statusCode, 200);
      const getBody = JSON.parse(getRes.payload);
      assert.equal(getBody.questionFrontendId, '1');
      assert.equal(getBody.lastResult, 'Accepted');
      assert.equal(getBody.hasAccepted, true);

      // 2. Query history
      const histRes = await app.inject({
        method: 'GET',
        url: '/api/v1/progress-snapshots/1/history',
      });
      assert.equal(histRes.statusCode, 200);
      const history = JSON.parse(histRes.payload);
      assert.equal(history.items.length, 1);
      assert.equal(history.items[0].version, 1);

      // 3. Patch snapshot manually
      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/api/v1/progress-snapshots/1',
        payload: {
          totalSubmissions: 4,
          reason: 'Manual correction of submission count',
        },
      });
      assert.equal(patchRes.statusCode, 200);
      const patched = JSON.parse(patchRes.payload);
      assert.equal(patched.totalSubmissions, 4);
      assert.equal(patched.version, 2);

      // 4. Revoke snapshot
      const delRes = await app.inject({
        method: 'DELETE',
        url: '/api/v1/progress-snapshots/1',
        payload: { reason: 'Incorrect data imported' },
      });
      assert.equal(delRes.statusCode, 200);
      assert.equal(JSON.parse(delRes.payload).status, 'revoked');

      // 5. Query after revoke (active by default)
      const listAfterRevoke = await app.inject({
        method: 'GET',
        url: '/api/v1/progress-snapshots',
      });
      assert.equal(JSON.parse(listAfterRevoke.payload).total, 0);
    });
  });

  describe('Gemini Format & Progress Import Flow', () => {
    it('returns format status and parses raw text using Gemini assistant', async () => {
      const mock = new MockGeminiAssistant();
      const { app } = await setupTestApp(mock);

      // 1. Status endpoint
      const statusRes = await app.inject({
        method: 'GET',
        url: '/api/v1/progress-imports/status',
      });
      assert.equal(statusRes.statusCode, 200);
      const statusBody = JSON.parse(statusRes.payload);
      assert.equal(statusBody.configured, true);
      assert.equal(statusBody.model, 'models/gemini-4-hydrogen');
      assert.deepEqual(statusBody.fallbackModels, []);

      // 2. Format raw text
      const formatRes = await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports/format',
        payload: {
          rawText: '1. Two Sum | Accepted | 01-15\n2. Add Two Numbers | Wrong Answer | 02-01',
          batchYear: 2026,
        },
      });
      assert.equal(formatRes.statusCode, 200);
      const formatBody = JSON.parse(formatRes.payload);
      assert.equal(formatBody.candidates.length, 2);
      assert.equal(formatBody.candidates[0].frontendId, '1');
      assert.equal(formatBody.candidates[0].lastResult, 'Accepted');
      assert.equal(formatBody.candidates[0].lastSubmitted, '2026-01-15');
    });

    it('imports recent submissions alongside fixed dates from LeetCode Practice History', async (t) => {
      // 1 a.m. in Los Angeles. Two hours ago is on the previous local date.
      let now = Date.parse('2026-11-19T09:00:00Z');
      t.mock.method(Date, 'now', () => now);
      const parking = { frontendId: '1603', lastResult: 'Accepted' };
      const assistant = new GeminiAssistant({
        apiKey: 'test-key',
        generateContentFn: async ({ contents }) => {
          const candidates = contents.includes('a few seconds ago')
            ? [{ ...parking, lastSubmitted: 'a few seconds ago', submissions: 2, sourceLine: 1, endLine: 5 }]
            : [
              { ...parking, lastSubmitted: '2 hours ago', submissions: 1, sourceLine: 3, endLine: 7 },
              { frontendId: '92', lastSubmitted: 'Nov 11', lastResult: 'Accepted', submissions: 6, sourceLine: 8, endLine: 12 },
            ];
          return { text: JSON.stringify({ candidates }) };
        },
      });
      const { app, store, db } = await setupTestApp(assistant);
      t.after(async () => {
        await app.close();
        db.close();
      });
      await store.importJsonl([
        JSON.stringify({ id: '1603', title: 'Design Parking System', difficulty: 'Easy' }),
        JSON.stringify({ id: '92', title: 'Reverse Linked List II', difficulty: 'Medium' }),
      ].join('\n'));
      const rawText = 'Practice History\nFilter\n2 hours ago\n1603. Design Parking System\nEasy\nAccepted\n1\nNov 11\n92. Reverse Linked List II\nMed.\nAccepted\n6';
      const formatted = await app.inject({ method: 'POST', url: '/api/v1/progress-imports/format', payload: { rawText } });
      assert.equal(formatted.statusCode, 200);
      const { candidates } = formatted.json();
      assert.equal(candidates[0].lastSubmitted, '2 hours ago');

      const payload = { candidates, batchYear: 2026, sourceTimezone: 'America/Los_Angeles' };
      const response = await app.inject({ method: 'POST', url: '/api/v1/progress-imports/preview', payload });
      assert.equal(response.statusCode, 200);
      const preview = response.json();
      assert.equal(preview.errorCount, 0, JSON.stringify(preview.errors));
      assert.equal(preview.insertCount, 2);

      const committed = await app.inject({
        method: 'POST', url: '/api/v1/progress-imports', payload: { previewId: preview.previewId },
      });
      assert.equal(committed.statusCode, 200);
      assert.equal(committed.json().insertedCount, 2);
      assert.equal(store.getProgressSnapshot('1603')?.lastSubmittedAt, '2026-11-18');
      assert.equal(store.getProgressSnapshot('1603')?.timePrecision, 'date');
      assert.equal(store.getProgressSnapshot('92')?.lastSubmittedAt, '2026-11-11');

      candidates[0].lastSubmitted = '2h ago';
      const repeated = await app.inject({ method: 'POST', url: '/api/v1/progress-imports/preview', payload });
      assert.equal(repeated.statusCode, 200);
      assert.equal(repeated.json().unchangedCount, 2);

      // November 20 in UTC is still November 19 in the saved timezone.
      now = Date.parse('2026-11-20T04:00:00Z');
      await store.updateSettings({ timezone: 'America/Los_Angeles' });
      const fresh = await app.inject({
        method: 'POST', url: '/api/v1/progress-imports/format',
        payload: { rawText: 'a few seconds ago\n1603. Design Parking System\nEasy\nAccepted\n2' },
      });
      assert.equal(fresh.statusCode, 200);
      const freshCandidates = fresh.json().candidates;
      assert.equal(freshCandidates[0].lastSubmitted, 'a few seconds ago');
      const freshResponse = await app.inject({
        method: 'POST', url: '/api/v1/progress-imports/preview', payload: { candidates: freshCandidates },
      });
      assert.equal(freshResponse.statusCode, 200);
      const freshPreview = freshResponse.json();
      assert.equal(freshPreview.errorCount, 0, JSON.stringify(freshPreview.errors));
      assert.equal(freshPreview.updateCount, 1);
      assert.deepEqual(freshPreview.items[0].incomingSnapshot, {
        lastSubmittedAt: '2026-11-19', timePrecision: 'date', lastResult: 'Accepted', totalSubmissions: 2,
      });
      const updated = await app.inject({
        method: 'POST', url: '/api/v1/progress-imports', payload: { previewId: freshPreview.previewId },
      });
      assert.equal(updated.statusCode, 200);
      assert.equal(updated.json().updatedCount, 1);
      assert.equal(store.getProgressSnapshot('1603')?.totalSubmissions, 2);
    });

    it('handles Gemini errors gracefully', async () => {
      const mock = new MockGeminiAssistant();
      mock.shouldFail = true;
      mock.failureCode = 'GEMINI_UNAVAILABLE';
      mock.failureStatus = 503;
      const { app } = await setupTestApp(mock);

      const failRes = await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports/format',
        payload: { rawText: 'some leetcode progress text' },
      });
      assert.equal(failRes.statusCode, 503);
      const body = JSON.parse(failRes.payload);
      assert.equal(body.error, 'GEMINI_UNAVAILABLE');
    });

    it('rejects raw format text exceeding 64 KiB', async () => {
      const { app } = await setupTestApp();
      const hugeText = 'a'.repeat(64 * 1024 + 1);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports/format',
        payload: { rawText: hugeText },
      });
      assert.equal(res.statusCode, 400);
      const body = JSON.parse(res.payload);
      assert.equal(body.error, 'INVALID_REQUEST');
      assert.ok(body.message.includes('64 KiB'));
    });

    it('executes preview and transactional commit with conflict protection and replay', async () => {
      const { app } = await setupTestApp();

      // Step 1: Preview initial import
      const previewRes = await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports/preview',
        payload: {
          candidates: [
            {
              frontendId: '1',
              title: 'Two Sum',
              lastResult: 'Accepted',
              lastSubmitted: '2026-02-01',
              submissions: 5,
            },
            {
              frontendId: '2',
              title: 'Add Two Numbers',
              lastResult: 'Wrong Answer',
              lastSubmitted: '2026-02-01',
              submissions: 2,
            },
          ],
        },
      });
      assert.equal(previewRes.statusCode, 200);
      const previewBody = JSON.parse(previewRes.payload);
      assert.ok(previewBody.previewId);
      assert.equal(previewBody.totalCandidates, 2);
      assert.equal(previewBody.insertCount, 2);
      assert.equal(previewBody.conflictCount, 0);

      // Step 2: Commit initial import
      const commitRes = await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports',
        payload: {
          previewId: previewBody.previewId,
        },
      });
      assert.equal(commitRes.statusCode, 200);
      const commitBody = JSON.parse(commitRes.payload);
      assert.ok(commitBody.id);
      assert.equal(commitBody.insertedCount, 2);

      // Step 3: Preview an import with conflicting data (older date & decreased submissions)
      const conflictPreviewRes = await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports/preview',
        payload: {
          candidates: [
            {
              frontendId: '1',
              lastResult: 'Accepted',
              lastSubmitted: '2026-01-01', // Older date than 2026-02-01
              submissions: 3,             // Decreased submissions from 5
            },
          ],
        },
      });
      assert.equal(conflictPreviewRes.statusCode, 200);
      const conflictPreview = JSON.parse(conflictPreviewRes.payload);
      assert.equal(conflictPreview.conflictCount, 1);
      assert.equal(conflictPreview.items[0].action, 'conflict');

      // The client can correct an empty selection and retry the same preview.
      const failCommitRes = await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports',
        payload: {
          previewId: conflictPreview.previewId,
        },
      });
      assert.equal(failCommitRes.statusCode, 400);
      const failBody = JSON.parse(failCommitRes.payload);
      assert.equal(failBody.error, 'INVALID_SELECTION');
      assert.ok(failBody.message.includes('no valid committable records'));

      // Step 5: Commit with confirmedFrontendIds: ['1'] -> Success
      const okCommitRes = await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports',
        payload: {
          previewId: conflictPreview.previewId,
          confirmedFrontendIds: ['1'],
        },
      });
      assert.equal(okCommitRes.statusCode, 200);
      const okBody = JSON.parse(okCommitRes.payload);
      assert.equal(okBody.updatedCount, 1);

      // Step 6: Durable replay via GET /api/v1/progress-imports/:id
      const replayRes = await app.inject({
        method: 'GET',
        url: `/api/v1/progress-imports/${okBody.id}`,
      });
      assert.equal(replayRes.statusCode, 200);
      const replayBody = JSON.parse(replayRes.payload);
      assert.equal(replayBody.id, okBody.id);
      assert.equal(replayBody.updatedCount, 1);
    });
  });

  describe('Practice Statistics Endpoint', () => {
    it('calculates practice and snapshot statistics correctly', async () => {
      const { app } = await setupTestApp();

      // Initially zero
      const initRes = await app.inject({ method: 'GET', url: '/api/v1/practice/stats' });
      assert.equal(initRes.statusCode, 200);
      const initStats = JSON.parse(initRes.payload);
      assert.equal(initStats.uniqueSolvedProblems, 0);
      assert.equal(initStats.totalManualPractices, 0);
      assert.equal(initStats.totalSnapshots, 0);

      // Add 1 completed manual practice on problem 1
      await app.inject({
        method: 'POST',
        url: '/api/v1/practice-records',
        payload: {
          questionFrontendId: '1',
          practicedAt: '2026-03-01T10:00:00Z',
          completed: true,
        },
      });

      // Add 1 snapshot on problem 2 with Accepted
      const previewRes = await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports/preview',
        payload: {
          candidates: [
            { frontendId: '2', lastResult: 'Accepted', lastSubmitted: '2026-03-01', submissions: 1 },
          ],
        },
      });
      const previewId = JSON.parse(previewRes.payload).previewId;
      await app.inject({
        method: 'POST',
        url: '/api/v1/progress-imports',
        payload: { previewId },
      });

      // Check stats: both 1 and 2 are solved
      const statsRes = await app.inject({ method: 'GET', url: '/api/v1/practice/stats' });
      assert.equal(statsRes.statusCode, 200);
      const stats = JSON.parse(statsRes.payload);
      assert.equal(stats.uniqueSolvedProblems, 2);
      assert.equal(stats.totalManualPractices, 1);
      assert.equal(stats.completedManualPractices, 1);
      assert.equal(stats.totalSnapshots, 1);
      assert.equal(stats.acceptedSnapshots, 1);
    });
  });

  describe('Timezone Settings', () => {
    it('supports updating and querying timezone setting', async () => {
      const { app } = await setupTestApp();

      // Initial settings
      const getRes = await app.inject({ method: 'GET', url: '/api/v1/settings' });
      assert.equal(getRes.statusCode, 200);
      const initial = JSON.parse(getRes.payload);
      assert.equal(initial.timezone, null);

      // Update timezone
      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/api/v1/settings',
        payload: { timezone: 'Asia/Shanghai' },
      });
      assert.equal(patchRes.statusCode, 200);
      const updated = JSON.parse(patchRes.payload);
      assert.equal(updated.timezone, 'Asia/Shanghai');

      // Query again to verify persistence
      const getAgain = await app.inject({ method: 'GET', url: '/api/v1/settings' });
      assert.equal(JSON.parse(getAgain.payload).timezone, 'Asia/Shanghai');
    });
  });

  describe('GeminiAssistant Retry and Multi-tier Fallback Unit Tests', () => {
    it('executes primary model successfully when no errors occur', async () => {
      const calls: string[] = [];
      const assistant = new GeminiAssistant({
        apiKey: 'test-key',
        model: 'models/gemini-4-hydrogen',
        fallbackModels: ['models/gemini-3.7-flash', 'models/gemini-3.6-flash'],
        initialBackoffMs: 0,
        generateContentFn: async ({ model }) => {
          calls.push(model);
          return {
            text: JSON.stringify({
              candidates: [
                {
                  frontendId: '1',
                  title: 'Two Sum',
                  lastSubmitted: '2026-01-01',
                  lastResult: 'Accepted',
                  submissions: 1,
                },
              ],
            }),
          };
        },
      });

      const res = await assistant.formatProgressText('1. Two Sum | Accepted | 2026-01-01');
      assert.equal(res.model, 'models/gemini-4-hydrogen');
      assert.equal(res.candidates.length, 1);
      assert.equal(res.candidates[0].frontendId, '1');
      assert.deepEqual(calls, ['models/gemini-4-hydrogen']);
    });

    it('retries transient 503 error on primary model and recovers successfully', async () => {
      const calls: string[] = [];
      let attempt = 0;
      const assistant = new GeminiAssistant({
        apiKey: 'test-key',
        model: 'models/gemini-4-hydrogen',
        fallbackModels: ['models/gemini-3.7-flash', 'models/gemini-3.6-flash'],
        maxRetriesPerModel: 2,
        initialBackoffMs: 0,
        generateContentFn: async ({ model }) => {
          calls.push(model);
          attempt++;
          if (attempt === 1) {
            // First attempt fails with transient high demand error
            throw new Error('503 The model is currently experiencing high demand.');
          }
          // Retry attempt succeeds on the same model
          return {
            text: JSON.stringify({
              candidates: [
                {
                  frontendId: '1',
                  title: 'Two Sum',
                  lastSubmitted: '2026-01-01',
                  lastResult: 'Accepted',
                  submissions: 1,
                },
              ],
            }),
          };
        },
      });

      const res = await assistant.formatProgressText('1. Two Sum | Accepted');
      assert.equal(res.model, 'models/gemini-4-hydrogen');
      assert.equal(res.candidates.length, 1);
      // Confirms 2 attempts on primary model without escalating to fallback
      assert.deepEqual(calls, ['models/gemini-4-hydrogen', 'models/gemini-4-hydrogen']);
    });

    it('falls back to tier 1 model (models/gemini-3.7-flash) when primary model exhausts retries', async () => {
      const calls: string[] = [];
      const assistant = new GeminiAssistant({
        apiKey: 'test-key',
        model: 'models/gemini-4-hydrogen',
        fallbackModels: ['models/gemini-3.7-flash', 'models/gemini-3.6-flash'],
        maxRetriesPerModel: 1, // 1 retry -> 2 attempts total on primary
        initialBackoffMs: 0,
        generateContentFn: async ({ model }) => {
          calls.push(model);
          if (model === 'models/gemini-4-hydrogen') {
            throw new Error('503 Service Unavailable: overloaded');
          }
          return {
            text: JSON.stringify({
              candidates: [
                {
                  frontendId: '2',
                  title: 'Add Two Numbers',
                  lastSubmitted: '2026-01-02',
                  lastResult: 'Accepted',
                  submissions: 2,
                },
              ],
            }),
          };
        },
      });

      const res = await assistant.formatProgressText('2. Add Two Numbers | Accepted');
      // Model tag in result must indicate the fallback model that actually fulfilled the request
      assert.equal(res.model, 'models/gemini-3.7-flash');
      assert.equal(res.candidates.length, 1);
      assert.deepEqual(calls, [
        'models/gemini-4-hydrogen',
        'models/gemini-4-hydrogen',
        'models/gemini-3.7-flash',
      ]);
    });

    it('falls back to tier 2 model (models/gemini-3.6-flash) when tier 1 also fails', async () => {
      const calls: string[] = [];
      const assistant = new GeminiAssistant({
        apiKey: 'test-key',
        model: 'models/gemini-4-hydrogen',
        fallbackModels: ['models/gemini-3.7-flash', 'models/gemini-3.6-flash'],
        maxRetriesPerModel: 1,
        initialBackoffMs: 0,
        generateContentFn: async ({ model }) => {
          calls.push(model);
          if (model !== 'models/gemini-3.6-flash') {
            throw new Error('503 Service Unavailable');
          }
          return {
            text: JSON.stringify({
              candidates: [
                {
                  frontendId: '3',
                  title: 'Longest Substring',
                  lastSubmitted: '2026-01-03',
                  lastResult: 'Accepted',
                  submissions: 3,
                },
              ],
            }),
          };
        },
      });

      const res = await assistant.formatProgressText('3. Longest Substring | Accepted');
      assert.equal(res.model, 'models/gemini-3.6-flash');
      assert.equal(res.candidates.length, 1);
      assert.deepEqual(calls, [
        'models/gemini-4-hydrogen',
        'models/gemini-4-hydrogen',
        'models/gemini-3.7-flash',
        'models/gemini-3.7-flash',
        'models/gemini-3.6-flash',
      ]);
    });

    it('skips retries on current model and immediately steps down when receiving 404 model-not-found', async () => {
      const calls: string[] = [];
      const assistant = new GeminiAssistant({
        apiKey: 'test-key',
        model: 'models/unsupported-primary',
        fallbackModels: ['models/gemini-3.7-flash'],
        maxRetriesPerModel: 2,
        initialBackoffMs: 0,
        generateContentFn: async ({ model }) => {
          calls.push(model);
          if (model === 'models/unsupported-primary') {
            throw new Error('404 models/unsupported-primary is not found');
          }
          return {
            text: JSON.stringify({ candidates: [] }),
          };
        },
      });

      const res = await assistant.formatProgressText('1. Two Sum');
      assert.equal(res.model, 'models/gemini-3.7-flash');
      // Deprecated/unknown model must be attempted only once before immediate stepdown
      assert.deepEqual(calls, ['models/unsupported-primary', 'models/gemini-3.7-flash']);
    });

    it('aborts immediately and throws 401 when receiving fatal authentication error', async () => {
      const calls: string[] = [];
      const assistant = new GeminiAssistant({
        apiKey: 'invalid-key',
        model: 'models/gemini-4-hydrogen',
        fallbackModels: ['models/gemini-3.7-flash'],
        maxRetriesPerModel: 2,
        initialBackoffMs: 0,
        generateContentFn: async ({ model }) => {
          calls.push(model);
          throw new Error('API_KEY_INVALID: 401 Unauthorized');
        },
      });

      await assert.rejects(
        () => assistant.formatProgressText('1. Two Sum'),
        (err: GeminiFormatError) => {
          assert.equal(err.code, 'GEMINI_AUTH_ERROR');
          assert.equal(err.status, 401);
          return true;
        }
      );
      // Auth error is fatal across all models; no retries and no fallbacks attempted
      assert.deepEqual(calls, ['models/gemini-4-hydrogen']);
    });

    it('exhausts all fallback tiers and retries, throwing classified GEMINI_UNAVAILABLE error', async () => {
      const assistant = new GeminiAssistant({
        apiKey: 'test-key',
        model: 'models/gemini-4-hydrogen',
        fallbackModels: ['models/gemini-3.7-flash', 'models/gemini-3.6-flash'],
        maxRetriesPerModel: 1,
        initialBackoffMs: 0,
        generateContentFn: async () => {
          throw new Error('503 Service Unavailable: high demand');
        },
      });

      await assert.rejects(
        () => assistant.formatProgressText('1. Two Sum'),
        (err: GeminiFormatError) => {
          assert.equal(err.code, 'GEMINI_UNAVAILABLE');
          assert.equal(err.status, 503);
          assert.ok(err.message.includes('models/gemini-4-hydrogen -> models/gemini-3.7-flash -> models/gemini-3.6-flash'));
          return true;
        }
      );
    });

    it('reports configured status and fallback models chain accurately via getStatus()', () => {
      const assistant = new GeminiAssistant({
        apiKey: 'test-key',
        model: 'models/gemini-4-hydrogen',
        fallbackModels: ['models/gemini-3.7-flash', 'models/gemini-3.6-flash'],
      });
      const status = assistant.getStatus();
      assert.equal(status.configured, true);
      assert.equal(status.model, 'models/gemini-4-hydrogen');
      assert.deepEqual(status.fallbackModels, ['models/gemini-3.7-flash', 'models/gemini-3.6-flash']);
    });

    it('handles empty input immediately without making model calls', async () => {
      let called = false;
      const assistant = new GeminiAssistant({
        apiKey: 'test-key',
        model: 'models/gemini-4-hydrogen',
        generateContentFn: async () => {
          called = true;
          return { text: '{}' };
        },
      });

      const res = await assistant.formatProgressText('   \n   ');
      assert.equal(called, false);
      assert.deepEqual(res.candidates, []);
      assert.equal(res.model, 'models/gemini-4-hydrogen');
    });

    it('rejects inputs larger than 64 KiB with 413 PAYLOAD_TOO_LARGE', async () => {
      const assistant = new GeminiAssistant({ apiKey: 'test-key' });
      const huge = 'x'.repeat(64 * 1024 + 1);

      await assert.rejects(
        () => assistant.formatProgressText(huge),
        (err: GeminiFormatError) => {
          assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
          assert.equal(err.status, 413);
          return true;
        }
      );
    });
  });
});
