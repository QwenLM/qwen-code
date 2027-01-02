/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { AutoApprovalSnapshot } from '@qwen-code/sdk-protocol';
import { useI18n } from '../../i18n';
import { formatTokenCount } from './toolFormatting';
import { formatDurationMs } from './tools/toolDisplay';
import styles from './tools/ToolChrome.module.css';

export const AUTO_APPROVAL_REVIEWING_DELAY_MS = 500;

export function formatAutoApprovalDuration(durationMs: number): string {
  return formatDurationMs(durationMs) || '0s';
}

export function autoApprovalResultKey(
  result: AutoApprovalSnapshot['result'],
): string {
  return `autoApproval.result.${result}`;
}

export function autoApprovalSourceKey(
  source: AutoApprovalSnapshot['source'],
): string {
  return `autoApproval.source.${source}`;
}

export function autoApprovalReasonKey(
  reasonCode: NonNullable<AutoApprovalSnapshot['reasonCode']>,
): string {
  return `autoApproval.reason.${reasonCode}`;
}

export function autoApprovalStageKey(
  stage: AutoApprovalSnapshot['stages'][number]['stage'],
): string {
  return `autoApproval.stage.${stage}`;
}

export function autoApprovalStageStatusKey(
  status: AutoApprovalSnapshot['stages'][number]['status'],
): string {
  return `autoApproval.stageStatus.${status}`;
}

export function isAutoApprovalReviewVisible(
  snapshot: AutoApprovalSnapshot,
  now: number,
): boolean {
  if (snapshot.result !== 'reviewing') return true;
  const startedAt = snapshot.stages[0]?.startedAt;
  return (
    startedAt !== undefined &&
    now - startedAt >= AUTO_APPROVAL_REVIEWING_DELAY_MS
  );
}

function useAutoApprovalReviewVisible(snapshot: AutoApprovalSnapshot): boolean {
  const [visible, setVisible] = useState(() =>
    isAutoApprovalReviewVisible(snapshot, Date.now()),
  );

  const startedAt = snapshot.stages[0]?.startedAt;
  useEffect(() => {
    if (snapshot.result !== 'reviewing') {
      setVisible(true);
      return;
    }
    if (startedAt === undefined) {
      setVisible(false);
      const timer = window.setTimeout(
        () => setVisible(true),
        AUTO_APPROVAL_REVIEWING_DELAY_MS,
      );
      return () => window.clearTimeout(timer);
    }
    const remaining = Math.max(
      0,
      startedAt + AUTO_APPROVAL_REVIEWING_DELAY_MS - Date.now(),
    );
    if (remaining === 0) {
      setVisible(true);
      return;
    }
    setVisible(false);
    const timer = window.setTimeout(() => setVisible(true), remaining);
    return () => window.clearTimeout(timer);
  }, [snapshot.id, snapshot.result, startedAt]);

  return visible;
}

export function AutoApprovalBadge({
  snapshot,
}: {
  snapshot: AutoApprovalSnapshot;
}) {
  const { t } = useI18n();
  const visible = useAutoApprovalReviewVisible(snapshot);
  if (!visible) return null;
  const stage = snapshot.stages.at(-1);
  return (
    <span
      className={styles.autoApprovalBadge}
      data-testid="auto-approval-status"
    >
      {t(autoApprovalResultKey(snapshot.result))}
      {stage && ` · ${t(autoApprovalStageKey(stage.stage))}`}
    </span>
  );
}

export function LaunchReview({
  snapshot,
  className,
  available = true,
}: {
  snapshot: AutoApprovalSnapshot;
  className: string;
  available?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const visible = useAutoApprovalReviewVisible(snapshot);
  if (!visible || (!available && !open)) return null;
  return (
    <details className={className} open={open} tabIndex={open ? 0 : undefined}>
      <summary
        onClick={(event) => {
          event.preventDefault();
          setOpen(!open);
        }}
      >
        {t('autoApproval.title')}
      </summary>
      <AutoApprovalDetails snapshot={snapshot} hideTitle />
    </details>
  );
}

export function AutoApprovalDetails({
  snapshot,
  hideTitle = false,
}: {
  snapshot: AutoApprovalSnapshot;
  hideTitle?: boolean;
}) {
  const { t } = useI18n();
  const visible = useAutoApprovalReviewVisible(snapshot);
  if (!visible) return null;

  return (
    <section
      className={styles.autoApprovalDetails}
      data-testid="auto-approval-details"
    >
      {!hideTitle && (
        <div className={styles.payloadLabel}>{t('autoApproval.title')}</div>
      )}
      <div className={styles.autoApprovalResult}>
        {t(autoApprovalResultKey(snapshot.result))}
      </div>
      <div className={styles.autoApprovalMeta}>
        <span>{t('autoApproval.sourceLabel')}</span>
        <span>{t(autoApprovalSourceKey(snapshot.source))}</span>
      </div>
      {snapshot.reasonCode && (
        <div className={styles.autoApprovalMeta}>
          <span>{t('autoApproval.reasonLabel')}</span>
          <span>{t(autoApprovalReasonKey(snapshot.reasonCode))}</span>
        </div>
      )}
      {snapshot.durationMs !== undefined && (
        <div className={styles.autoApprovalMeta}>
          <span>{t('autoApproval.duration')}</span>
          <span>{formatAutoApprovalDuration(snapshot.durationMs)}</span>
        </div>
      )}
      {snapshot.stages.map((stage, index) => (
        <div
          className={styles.autoApprovalStage}
          key={`${stage.stage}-${index}`}
        >
          <div className={styles.autoApprovalStageHeader}>
            <span>{t(autoApprovalStageKey(stage.stage))}</span>
            <span>{t(autoApprovalStageStatusKey(stage.status))}</span>
          </div>
          {stage.model && (
            <div className={styles.autoApprovalMeta}>
              <span>{t('autoApproval.model')}</span>
              <span dir="auto">{stage.model}</span>
            </div>
          )}
          {stage.durationMs !== undefined && (
            <div className={styles.autoApprovalMeta}>
              <span>{t('autoApproval.stageDuration')}</span>
              <span>{formatAutoApprovalDuration(stage.durationMs)}</span>
            </div>
          )}
          {(
            [
              ['inputTokens', 'autoApproval.inputTokens'],
              ['outputTokens', 'autoApproval.outputTokens'],
              ['totalTokens', 'autoApproval.totalTokens'],
            ] as const
          ).map(([field, label]) =>
            stage[field] !== undefined ? (
              <div className={styles.autoApprovalMeta} key={field}>
                <span>{t(label)}</span>
                <span>{formatTokenCount(stage[field]!)}</span>
              </div>
            ) : null,
          )}
        </div>
      ))}
    </section>
  );
}
