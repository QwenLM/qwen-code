/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { WorktreeFacts } from './WorktreeFacts';
import { useI18n } from '../../../i18n';
import { Button } from '../../ui/button';
import { Checkbox } from '../../ui/checkbox';
import {
  getWorktreeDisplayName,
  type WorktreeGovernanceEntry,
} from './worktree-cleanup-model';
import type {
  WorktreeCleanupProgress,
  WorktreeCleanupSummary,
} from './worktree-cleanup-runner';
import styles from './WorktreeCleanup.module.css';

export type WorktreeWizardState =
  | { stage: 'idle' }
  | {
      stage: 'preview';
      targetPaths: string[];
      protectedCount?: number;
      forceTargetPaths?: string[];
      forceConfirmed?: boolean;
    }
  | { stage: 'running'; progress: WorktreeCleanupProgress; stopping: boolean }
  | { stage: 'summary'; summary: WorktreeCleanupSummary };

interface WorktreeCleanupWizardProps {
  state: WorktreeWizardState;
  entryByPath: ReadonlyMap<string, WorktreeGovernanceEntry>;
  onTogglePreviewPath: (path: string) => void;
  onToggleForceOptIn: () => void;
  onCancelPreview: () => void;
  onConfirmRun: () => void;
  onStopRun: () => void;
  onDismissSummary: () => void;
}

function ArtifactTags({ entry }: { entry: WorktreeGovernanceEntry }) {
  const { worktree } = entry;
  if (!worktree.hasNodeModules && !worktree.hasDist) return null;
  return (
    <>
      {worktree.hasNodeModules && (
        <span
          className={styles.tagArtifact}
          data-testid="worktree-artifact-node-modules"
        >
          node_modules
        </span>
      )}
      {worktree.hasDist && (
        <span
          className={styles.tagArtifact}
          data-testid="worktree-artifact-dist"
        >
          dist
        </span>
      )}
    </>
  );
}

export function WorktreeCleanupWizard({
  state,
  entryByPath,
  onTogglePreviewPath,
  onToggleForceOptIn,
  onCancelPreview,
  onConfirmRun,
  onStopRun,
  onDismissSummary,
}: WorktreeCleanupWizardProps) {
  const { t } = useI18n();

  if (state.stage === 'idle') return null;

  if (state.stage === 'preview') {
    const safeTargets = state.targetPaths
      .map((path) => entryByPath.get(path))
      .filter(
        (entry): entry is WorktreeGovernanceEntry =>
          entry !== undefined && entry.isSafeToClean,
      );
    const forceCandidates = (state.forceTargetPaths ?? [])
      .map((path) => entryByPath.get(path))
      .filter(
        (entry): entry is WorktreeGovernanceEntry =>
          entry !== undefined &&
          !entry.isSafeToClean &&
          entry.isForceCleanEligible,
      );
    const forceConfirmed = state.forceConfirmed === true;
    const forceTargetCount = forceConfirmed ? forceCandidates.length : 0;
    const totalTargetCount = safeTargets.length + forceTargetCount;
    const previewCount = safeTargets.length + forceCandidates.length;
    const title =
      forceCandidates.length > 0
        ? t('worktreeOps.wizard.batchTitle', { count: previewCount })
        : t('worktreeOps.wizard.previewTitle', { count: safeTargets.length });

    return (
      <section
        className={styles.wizardPanel}
        data-testid="worktree-batch-panel"
        aria-label={title}
      >
        <div className={styles.wizardHeader}>
          <h4 className={styles.wizardTitle}>{title}</h4>
          {!!state.protectedCount && (
            <span className={styles.wizardProtectedNote}>
              {t('worktreeOps.wizard.protectedSummary', {
                count: state.protectedCount,
              })}
            </span>
          )}
        </div>
        {forceCandidates.length === 0 && (
          <p className={styles.wizardNotice}>
            {t('worktreeOps.wizard.previewNotice')}
          </p>
        )}

        <div className={styles.previewList}>
          {safeTargets.map((entry) => {
            const name = getWorktreeDisplayName(entry.worktree);
            return (
              <label key={entry.worktree.path} className={styles.previewItem}>
                <Checkbox
                  checked={true}
                  aria-label={t('worktreeOps.select.rowLabel', { name })}
                  onCheckedChange={() =>
                    onTogglePreviewPath(entry.worktree.path)
                  }
                />
                <span className={styles.previewItemBody}>
                  <span className={styles.previewItemName}>{name}</span>
                  <WorktreeFacts entry={entry} />
                  <span className={styles.previewItemPath} dir="ltr">
                    {entry.worktree.path}
                  </span>
                </span>
                <span className={styles.rowGovernanceTags}>
                  <ArtifactTags entry={entry} />
                  {entry.terminalPrState === 'merged' && (
                    <span className={styles.tagMerged}>
                      {t('worktreeOps.badge.mergedPr')}
                    </span>
                  )}
                  {entry.terminalPrState === 'closed' && (
                    <span className={styles.tagClosed}>
                      {t('worktreeOps.badge.closedPr')}
                    </span>
                  )}
                  {entry.isStale7d && (
                    <span className={styles.tagStale}>
                      {t('worktreeOps.badge.stale7d')}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </div>

        {forceCandidates.length > 0 && (
          <div
            className={styles.forceSection}
            data-testid="worktree-force-section"
          >
            <h5 className={styles.forceTitle}>
              {t('worktreeOps.wizard.forceSectionTitle', {
                count: forceCandidates.length,
              })}
            </h5>
            <p className={styles.forceNotice}>
              {t('worktreeOps.wizard.forceNotice')}
            </p>
            <label className={styles.forceOptIn}>
              <Checkbox
                checked={forceConfirmed}
                aria-label={t('worktreeOps.wizard.forceOptIn', {
                  count: forceCandidates.length,
                })}
                onCheckedChange={onToggleForceOptIn}
              />
              <span>
                {t('worktreeOps.wizard.forceOptIn', {
                  count: forceCandidates.length,
                })}
              </span>
            </label>
            <div className={styles.previewList}>
              {forceCandidates.map((entry) => {
                const name = getWorktreeDisplayName(entry.worktree);
                return (
                  <div
                    key={entry.worktree.path}
                    className={styles.previewItem}
                    data-testid="worktree-force-preview-item"
                  >
                    <span className={styles.previewItemBody}>
                      <span className={styles.previewItemName}>{name}</span>
                      <WorktreeFacts entry={entry} />
                      <span className={styles.previewItemPath} dir="ltr">
                        {entry.worktree.path}
                      </span>
                    </span>
                    <span className={styles.rowGovernanceTags}>
                      <ArtifactTags entry={entry} />
                      {entry.terminalPrState === 'merged' && (
                        <span className={styles.tagMerged}>
                          {t('worktreeOps.badge.mergedPr')}
                        </span>
                      )}
                      {entry.terminalPrState === 'closed' && (
                        <span className={styles.tagClosed}>
                          {t('worktreeOps.badge.closedPr')}
                        </span>
                      )}
                      {entry.isStale7d && (
                        <span className={styles.tagStale}>
                          {t('worktreeOps.badge.stale7d')}
                        </span>
                      )}
                      {entry.isDirty && (
                        <span className={styles.tagForced}>
                          {t('gitWorktrees.dirty', { count: entry.dirtyCount })}
                        </span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className={styles.wizardFooter}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCancelPreview}
          >
            {t('gitWorktrees.cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid="worktree-batch-confirm"
            disabled={totalTargetCount === 0}
            onClick={onConfirmRun}
          >
            {forceTargetCount > 0
              ? t('worktreeOps.wizard.confirmForceRemove', {
                  count: totalTargetCount,
                })
              : t('worktreeOps.wizard.confirmRemove', {
                  count: safeTargets.length,
                })}
          </Button>
        </div>
      </section>
    );
  }

  if (state.stage === 'running') {
    const pct =
      state.progress.total > 0
        ? Math.min(
            100,
            Math.round((state.progress.completed / state.progress.total) * 100),
          )
        : 0;
    return (
      <section
        className={styles.wizardPanel}
        data-testid="worktree-batch-panel"
        aria-live="polite"
      >
        <div className={styles.wizardHeader}>
          <h4 className={styles.wizardTitle}>
            {t('worktreeOps.wizard.runningTitle', {
              completed: state.progress.completed,
              total: state.progress.total,
            })}
          </h4>
        </div>
        <div
          className={styles.progressTrack}
          role="progressbar"
          aria-valuenow={state.progress.completed}
          aria-valuemin={0}
          aria-valuemax={state.progress.total}
        >
          <div className={styles.progressFill} style={{ width: `${pct}%` }} />
        </div>
        <div className={styles.summaryStats}>
          <span className={`${styles.statChip} ${styles.statRemoved}`}>
            {t('worktreeOps.wizard.statRemoved', {
              count: state.progress.removed,
            })}
          </span>
          <span className={`${styles.statChip} ${styles.statSkipped}`}>
            {t('worktreeOps.wizard.statSkipped', {
              count: state.progress.skipped,
            })}
          </span>
          <span className={`${styles.statChip} ${styles.statRefused}`}>
            {t('worktreeOps.wizard.statRefused', {
              count: state.progress.refused,
            })}
          </span>
          {(state.progress.forced ?? 0) > 0 && (
            <span className={`${styles.statChip} ${styles.statForced}`}>
              {t('worktreeOps.wizard.statForced', {
                count: state.progress.forced ?? 0,
              })}
            </span>
          )}
        </div>
        <div className={styles.wizardFooter}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={state.stopping}
            onClick={onStopRun}
          >
            {state.stopping
              ? t('worktreeOps.wizard.stopping')
              : t('worktreeOps.wizard.stopRemaining')}
          </Button>
        </div>
      </section>
    );
  }

  const { summary } = state;
  const dirRemainsCount = summary.removed.filter(
    (item) => item.directoryRemains,
  ).length;
  const forcedCount = summary.removed.filter((item) => item.forced).length;

  return (
    <section
      className={styles.wizardPanel}
      data-testid="worktree-batch-panel"
      aria-live="polite"
    >
      <div className={styles.wizardHeader}>
        <h4 className={styles.wizardTitle}>
          {t('worktreeOps.wizard.summaryTitle')}
        </h4>
      </div>
      <div className={styles.summaryStats}>
        <span className={`${styles.statChip} ${styles.statRemoved}`}>
          {t('worktreeOps.wizard.statRemoved', {
            count: summary.removed.length,
          })}
        </span>
        <span className={`${styles.statChip} ${styles.statSkipped}`}>
          {t('worktreeOps.wizard.statSkipped', {
            count: summary.skipped.length,
          })}
        </span>
        <span className={`${styles.statChip} ${styles.statRefused}`}>
          {t('worktreeOps.wizard.statRefused', {
            count: summary.refused.length,
          })}
        </span>
        {forcedCount > 0 && (
          <span className={`${styles.statChip} ${styles.statForced}`}>
            {t('worktreeOps.wizard.statForced', { count: forcedCount })}
          </span>
        )}
      </div>
      {dirRemainsCount > 0 && (
        <p className={styles.wizardNotice}>
          {t('worktreeOps.wizard.directoryRemains', { count: dirRemainsCount })}
        </p>
      )}
      {summary.refused.length > 0 && (
        <div>
          <div className={styles.wizardProtectedNote}>
            {t('worktreeOps.wizard.refusedListTitle')}
          </div>
          <ul className={styles.resultList}>
            {summary.refused.map((item) => (
              <li key={item.path} className={styles.resultItem}>
                <span className={styles.previewItemName}>{item.name}</span>
                <span className={styles.previewItemPath} dir="ltr">
                  {item.path}
                </span>
                <span className={styles.resultReason}>
                  {item.code ? `${item.code}: ${item.message}` : item.message}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {summary.skipped.length > 0 && (
        <div>
          <div className={styles.wizardProtectedNote}>
            {t('worktreeOps.wizard.skippedListTitle')}
          </div>
          <ul className={styles.resultList}>
            {summary.skipped.map((item) => (
              <li key={item.path} className={styles.resultItem}>
                <span className={styles.previewItemName}>{item.name}</span>
                <span className={styles.resultReason}>
                  {item.reason === 'aborted'
                    ? t('worktreeOps.wizard.abortedReason')
                    : t(`worktreeOps.block.${item.reason}`)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className={styles.wizardFooter}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onDismissSummary}
        >
          {t('worktreeOps.wizard.done')}
        </Button>
      </div>
    </section>
  );
}
