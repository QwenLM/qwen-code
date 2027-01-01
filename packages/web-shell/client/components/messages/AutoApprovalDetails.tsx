/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { AutoApprovalSnapshot } from '@qwen-code/sdk-protocol';
import type { ACPToolCall } from '../../adapters/types';
import { isActiveToolStatus } from '../../adapters/toolClassification';
import { useI18n } from '../../i18n';
import { formatDurationMs } from './tools/toolDisplay';
import styles from './tools/ToolChrome.module.css';

export const AUTO_APPROVAL_REVIEWING_DELAY_MS = 500;

export function visibleAutoApproval(
  tool: ACPToolCall | undefined,
): AutoApprovalSnapshot | undefined {
  const snapshot = tool?.autoApproval;
  return snapshot &&
    (snapshot.result !== 'reviewing' || isActiveToolStatus(tool?.status ?? ''))
    ? snapshot
    : undefined;
}

export function formatAutoApprovalDuration(durationMs: number): string {
  if (durationMs === 0) return '0s';
  if (durationMs < 1000) return `${durationMs}ms`;
  if (durationMs < 60_000) return `${Math.round(durationMs / 100) / 10}s`;
  return formatDurationMs(durationMs);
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
    const elapsed =
      startedAt === undefined ? 0 : Math.max(0, Date.now() - startedAt);
    const remaining = AUTO_APPROVAL_REVIEWING_DELAY_MS - elapsed;
    if (remaining <= 0) {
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

export function AutoApprovalDisclosure({
  snapshot,
}: {
  snapshot: AutoApprovalSnapshot;
}) {
  return <AutoApprovalDetails snapshot={snapshot} collapsible />;
}

export function AutoApprovalDetails({
  snapshot,
  collapsible = false,
}: {
  snapshot: AutoApprovalSnapshot;
  collapsible?: boolean;
}) {
  const { t, language } = useI18n();
  const visible = useAutoApprovalReviewVisible(snapshot);
  if (!visible) return null;

  const title = t('autoApproval.title');
  const details = (
    <section
      className={styles.autoApprovalDetails}
      data-testid="auto-approval-details"
    >
      {!collapsible && <div className={styles.payloadLabel}>{title}</div>}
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
                <span>{stage[field].toLocaleString(language)}</span>
              </div>
            ) : null,
          )}
        </div>
      ))}
    </section>
  );
  if (!collapsible) return details;
  return (
    <details className={styles.lineDetail}>
      <summary>{title}</summary>
      {details}
    </details>
  );
}
