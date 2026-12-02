/**
 * Progress preview and conflict resolution section component for ProgressWorkbench.
 */
import React from 'react';
import type { ProgressImportPreview } from '../api.ts';
import { translations, type Language } from '../i18n.ts';
import { formatInstant } from '../date-format.ts';

interface ProgressPreviewSectionProps {
  step: number;
  steps: string[];
  preview: ProgressImportPreview;
  confirmed: Map<string, number>;
  setConfirmed: React.Dispatch<React.SetStateAction<Map<string, number>>>;
  frozen: boolean;
  busy: 'format' | 'preview' | 'commit' | null;
  uncertain: boolean;
  lang: Language;
  onBack: () => void;
  onContinueOrCommit: () => void;
}

/**
 * Render diff review table, conflict override checkboxes, and commit authorization controls.
 */
export const ProgressPreviewSection: React.FC<ProgressPreviewSectionProps> = ({
  step,
  steps,
  preview,
  confirmed,
  setConfirmed,
  frozen,
  busy,
  uncertain,
  lang,
  onBack,
  onContinueOrCommit,
}) => {
  const zh = lang === 'zh';
  const t = translations[lang];
  const conflictMessages: Record<string, string> = {
    older_date: t.conflictOlderDate,
    decreased_submissions: t.conflictDecreasedSubmissions,
    conflicting_result_same_date_count: t.conflictSameDateDiffResult,
    intra_batch_contradiction: t.conflictIntraBatch,
    unmatched_problem: t.conflictUnmatched,
  };

  const eligible =
    preview.items.filter(
      (item, index) => item.allowedToCommit || confirmed.get(item.frontendId) === index,
    ).length;

  return (
    <section className="import-stage">
      <h2>{steps[step]}</h2>
      <div className="summary-counts">
        <span>
          {zh ? '有效' : 'Valid'} <strong>{preview.validCount}</strong>
        </span>
        <span>
          {zh ? '冲突' : 'Conflicts'} <strong>{preview.conflictCount}</strong>
        </span>
        <span>
          {zh ? '错误' : 'Errors'} <strong>{preview.errorCount}</strong>
        </span>
        <span>
          {zh ? '重复' : 'Duplicates'} <strong>{preview.duplicateCount}</strong>
        </span>
      </div>
      <div className="preview-items">
        {preview.items.map((item, index) => (
          <article className={'preview-item ' + item.action} key={index}>
            <div className="section-heading">
              <h3>
                #{item.frontendId} {item.problemTitle}
              </h3>
              <span className="badge">
                {
                  {
                    insert: zh ? '新增' : 'Insert',
                    update: zh ? '更新' : 'Update',
                    unchanged: zh ? '未变' : 'Unchanged',
                    conflict: zh ? '冲突' : 'Conflict',
                    duplicate: zh ? '重复' : 'Duplicate',
                    error: zh ? '错误' : 'Error',
                  }[item.action]
                }
              </span>
            </div>
            <div className="snapshot-diff">
              {item.currentSnapshot && (
                <div>
                  <small>{zh ? '当前快照' : 'Current snapshot'}</small>
                  <p>
                    {item.currentSnapshot.lastSubmittedAt} · {item.currentSnapshot.lastResult} ·{' '}
                    {item.currentSnapshot.totalSubmissions}
                  </p>
                </div>
              )}
              <div>
                <small>{zh ? '导入值' : 'Incoming value'}</small>
                <p>
                  {item.incomingSnapshot.lastSubmittedAt} · {item.incomingSnapshot.lastResult} ·{' '}
                  {item.incomingSnapshot.totalSubmissions}
                </p>
              </div>
            </div>
            {(item.error || item.conflictReason || (item.conflictType && conflictMessages[item.conflictType])) && (
              <p className="warning-text">
                {(item.conflictType && conflictMessages[item.conflictType]) || item.error || item.conflictReason}
              </p>
            )}
            {item.action === 'conflict' && !item.error && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  disabled={step === 3 || frozen}
                  checked={confirmed.get(item.frontendId) === index}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setConfirmed((old) => {
                      const next = new Map(old);
                      if (checked) next.set(item.frontendId, index);
                      else next.delete(item.frontendId);
                      return next;
                    });
                  }}
                />
                {item.conflictType === 'intra_batch_contradiction'
                  ? (zh ? `为 #${item.frontendId} 只采用这项观测（${item.incomingSnapshot.lastSubmittedAt}，${item.incomingSnapshot.lastResult}，${item.incomingSnapshot.totalSubmissions} 次）`
                    : `Use only this observation for #${item.frontendId} (${item.incomingSnapshot.lastSubmittedAt}, ${item.incomingSnapshot.lastResult}, ${item.incomingSnapshot.totalSubmissions} submissions)`)
                  : zh
                  ? '我已核对，允许覆盖此题快照'
                  : 'I reviewed this problem and allow its snapshot to be replaced'}
              </label>
            )}
          </article>
        ))}
      </div>
      {preview.errors.length > 0 && (
        <details open>
          <summary>{zh ? '校验错误' : 'Validation errors'}</summary>
          <ul>
            {preview.errors.map((item, i) => (
              <li key={i}>
                #{item.index + 1} {item.message}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="coverage-note">
        {zh
          ? '未确认的冲突、重复和无效行将跳过。有效集合一次提交，累计次数按快照替换，不进行累加。'
          : 'Unconfirmed conflicts, duplicates and invalid rows are skipped. The valid set commits together; cumulative counts replace snapshot values rather than adding to them.'}
      </p>
      <p>
        {zh ? '本次选中可处理行数：' : 'Selected processable rows: '}
        {eligible} · {zh ? '预览有效至 ' : 'Preview valid until '}
        {formatInstant(preview.expiresAt, lang, { preset: 'time' })}
      </p>
      <div className="form-actions">
        <button className="btn btn-secondary" disabled={frozen} onClick={onBack}>
          {zh ? '返回修改' : 'Back to edit'}
        </button>
        <button
          className="btn btn-primary"
          disabled={busy !== null || eligible === 0}
          onClick={onContinueOrCommit}
        >
          {busy === 'commit'
            ? zh
              ? '导入中…'
              : 'Importing…'
            : step === 2
              ? zh
                ? '继续确认'
                : 'Continue to confirmation'
              : uncertain
                ? zh
                  ? '重试本次导入'
                  : 'Retry this import'
                : zh
                  ? '确认导入'
                  : 'Confirm import'}
        </button>
      </div>
    </section>
  );
};
