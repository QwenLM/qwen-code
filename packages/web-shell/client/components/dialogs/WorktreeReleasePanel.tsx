/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Loader2Icon } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useI18n } from '../../i18n';
import { formatBytes } from './daemon-status-format';
import type { WorktreeReleaseState } from './worktree-release';
import styles from './GitWorktreesDialog.module.css';

export interface WorktreeReleasePanelProps {
  state: WorktreeReleaseState;
  executeAvailable: boolean;
  onRequestConfirmation: () => void;
  onCancelConfirmation: () => void;
  onExecute: () => void;
  onRetryPreview: () => void;
  onClose: () => void;
}

export function WorktreeReleasePanel({
  state,
  executeAvailable,
  onRequestConfirmation,
  onCancelConfirmation,
  onExecute,
  onRetryPreview,
  onClose,
}: WorktreeReleasePanelProps) {
  const { t } = useI18n();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const executeRef = useRef<HTMLButtonElement>(null);
  const previousPhase = useRef(state.phase);
  useEffect(() => {
    if (state.phase === 'confirming') {
      cancelRef.current?.focus();
    } else if (
      previousPhase.current === 'confirming' &&
      state.phase === 'previewed'
    ) {
      executeRef.current?.focus();
    }
    previousPhase.current = state.phase;
  }, [state.phase]);

  if (state.phase === 'previewing') {
    return (
      <section
        className={styles.releasePanel}
        data-testid="worktree-release-panel"
        aria-live="polite"
      >
        <span className={styles.releaseStatus} role="status">
          <Loader2Icon size={13} className={styles.spin} />
          {t('worktreeOps.release.previewing')}
        </span>
      </section>
    );
  }

  const preview = state.preview;
  if (!preview) {
    return (
      <section
        className={styles.releasePanel}
        data-testid="worktree-release-panel"
        aria-live="polite"
      >
        <p className={styles.releaseError} role="alert">
          {t('worktreeOps.release.failed', {
            error: state.message ?? '',
          })}
        </p>
        <div className={styles.releaseActions}>
          <button
            type="button"
            className={styles.btn}
            onClick={onRetryPreview}
            data-testid="worktree-release-preview-again"
          >
            {t('worktreeOps.release.previewAgain')}
          </button>
          <button type="button" className={styles.btn} onClick={onClose}>
            {t('gitWorktrees.cancel')}
          </button>
        </div>
      </section>
    );
  }

  const confirming = state.phase === 'confirming';
  const executing = state.phase === 'executing';
  const terminal =
    state.phase === 'success' ||
    state.phase === 'error' ||
    state.phase === 'stale';

  return (
    <section
      className={styles.releasePanel}
      data-testid="worktree-release-panel"
      aria-label={t('worktreeOps.release.title')}
      aria-live={executing ? 'polite' : undefined}
    >
      <div className={styles.releaseHeader}>
        <h4 className={styles.releaseTitle}>
          {t('worktreeOps.release.title')}
        </h4>
        {!executing && !confirming && (
          <button type="button" className={styles.btn} onClick={onClose}>
            {t('gitWorktrees.cancel')}
          </button>
        )}
      </div>
      <div className={styles.releasePath} dir="ltr">
        {state.path}
      </div>
      <div className={styles.releasePaths}>
        <strong>{t('worktreeOps.release.onlyDisposable')}</strong>
        {preview.onlyDisposablePaths.length === 0 ? (
          <span className={styles.releaseEmpty}>
            {t('worktreeOps.release.noPaths')}
          </span>
        ) : (
          <ul>
            {preview.onlyDisposablePaths.map((path) => (
              <li key={path} className={styles.releasePath} dir="ltr">
                {path}
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className={styles.releaseMeta}>
        {t('worktreeOps.release.releasable')}:{' '}
        <bdi>{formatBytes(preview.releasableBytes)}</bdi>
      </p>
      {!preview.allowed && preview.blockedReason && (
        <p className={styles.releaseBlocked} role="alert">
          {t('worktreeOps.release.blocked', {
            reason: preview.blockedReason,
          })}
        </p>
      )}
      {state.phase === 'stale' && (
        <p className={styles.releaseBlocked} role="alert">
          {t('worktreeOps.release.stale')}
        </p>
      )}
      {state.phase === 'error' && state.message && (
        <p className={styles.releaseError} role="alert">
          {t('worktreeOps.release.failed', { error: state.message })}
        </p>
      )}
      {state.phase === 'success' && state.result && (
        <p className={styles.releaseSuccess} role="status">
          {t('worktreeOps.release.released', {
            bytes: formatBytes(state.result.releasedBytes),
          })}
        </p>
      )}
      {confirming && (
        <div
          className={styles.releaseConfirm}
          role="alertdialog"
          aria-label={`${t('worktreeOps.release.confirm')} ${state.path}`}
        >
          <p>{t('worktreeOps.release.confirm')}</p>
          <div className={styles.releaseActions}>
            <button
              ref={cancelRef}
              type="button"
              className={styles.btn}
              onClick={onCancelConfirmation}
              data-testid="worktree-release-confirm-cancel"
            >
              {t('gitWorktrees.cancel')}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              disabled={!preview.allowed || !executeAvailable}
              onClick={onExecute}
              data-testid="worktree-release-confirm"
            >
              {t('worktreeOps.release.confirmAction')}
            </button>
          </div>
        </div>
      )}
      {executing && (
        <span className={styles.releaseStatus} role="status">
          <Loader2Icon size={13} className={styles.spin} />
          {t('worktreeOps.release.executing')}
        </span>
      )}
      {state.phase === 'previewed' && executeAvailable && (
        <div className={styles.releaseActions}>
          <button
            ref={executeRef}
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            disabled={!preview.allowed}
            onClick={onRequestConfirmation}
            data-testid="worktree-release-execute"
          >
            {t('worktreeOps.release.execute')}
          </button>
        </div>
      )}
      {terminal && state.phase !== 'success' && (
        <div className={styles.releaseActions}>
          <button
            type="button"
            className={styles.btn}
            onClick={onRetryPreview}
            data-testid="worktree-release-preview-again"
          >
            {t('worktreeOps.release.previewAgain')}
          </button>
        </div>
      )}
    </section>
  );
}
