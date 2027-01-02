/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';
import type { AutoApprovalSnapshot } from '@qwen-code/qwen-code-core/permissions/auto-approval.js';
import { t } from '../../i18n/index.js';
import { formatDuration, formatTokenCount } from '../utils/formatters.js';
import { sanitizeTerminalLine } from '../utils/textUtils.js';

export type AutoApprovalDisplay = {
  label: string;
  detail?: string;
  tone: 'dim' | 'green' | 'yellow' | 'red';
};

export const autoApprovalReviewDelayMs = 500;

export function autoApprovalReservesRow(
  snapshot: AutoApprovalSnapshot | undefined,
): boolean {
  return (
    snapshot !== undefined &&
    (snapshot.result !== 'reviewing' || snapshot.stages.length > 0)
  );
}

export function useClampedAutoApproval() {
  const seenRef = useRef(new Map<string, number>());
  return useCallback((snapshot: AutoApprovalSnapshot | undefined) => {
    if (!snapshot) return snapshot;
    if (snapshot.result !== 'reviewing') {
      seenRef.current.delete(snapshot.id);
      return snapshot;
    }
    const startedAt = snapshot.stages[0]?.startedAt;
    if (startedAt === undefined) return snapshot;
    // A remote daemon clock can run ahead; bound the reveal wait to one delay from first sight.
    const seenAt = seenRef.current.get(snapshot.id) ?? Date.now();
    seenRef.current.set(snapshot.id, seenAt);
    if (startedAt <= seenAt) return snapshot;
    return {
      ...snapshot,
      stages: [
        { ...snapshot.stages[0], startedAt: seenAt },
        ...snapshot.stages.slice(1),
      ],
    };
  }, []);
}

const sources = {
  classifier: 'classifier',
  'fast-path:shell': 'shell fast path',
  'fast-path:non-shell': 'fast path',
  'blocked:destructive-command': 'destructive guard',
  fallback: 'fallback',
  policy: 'policy',
  'allow-rule': 'allow rule',
} satisfies Record<AutoApprovalSnapshot['source'], string>;

const reasons = {
  classifier_blocked: 'classifier blocked',
  destructive_command: 'destructive command',
  safety_check: 'safety check',
  ask_rule: 'ask rule',
  plan_mode_floor: 'plan mode',
  org_ask_ceiling: 'organization policy',
  classifier_unavailable: 'classifier unavailable',
  external_write: 'external write',
  external_read: 'external read',
  external_directory: 'external directory',
  classifier_blocked_retry: 'blocked retry',
  consecutive_block: 'consecutive blocks',
  consecutive_unavailable: 'repeatedly unavailable',
  total_denial: 'session denial limit',
} satisfies Record<NonNullable<AutoApprovalSnapshot['reasonCode']>, string>;

function stageLabel(stage: AutoApprovalSnapshot['stages'][number]): string {
  const stageName =
    stage.stage === 'fast' ||
    stage.stage === 'thinking' ||
    stage.stage === 'main'
      ? stage.stage
      : 'stage';
  const parts: string[] = [t(stageName)];
  if (stage.status === 'unavailable' || stage.status === 'cancelled')
    parts.push(t(stage.status));
  if (stage.model) parts.push(sanitizeTerminalLine(stage.model));
  if (stage.status !== 'completed') return parts.join(' · ');
  const tokenParts = [
    ['input', stage.inputTokens],
    ['output', stage.outputTokens],
    ['total', stage.totalTokens],
  ] as const;
  const tokens = tokenParts.flatMap(([name, value]) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? [`${t(name)} ${formatTokenCount(value)}`]
      : [],
  );
  if (tokens.length > 0) parts.push(tokens.join(', '));
  if (stage.durationMs !== undefined)
    parts.push(formatDuration(stage.durationMs, { hideTrailingZeros: true }));
  return parts.join(' · ');
}

function resultLabel(result: string): string {
  switch (result) {
    case 'reviewing':
    case 'approved':
    case 'fallback':
    case 'cancelled':
      return t(result);
    case 'blocked':
      return t('Blocked').toLowerCase();
    default:
      return t('result');
  }
}

export function autoApprovalDisplay(
  snapshot: AutoApprovalSnapshot,
  now = Date.now(),
): AutoApprovalDisplay | undefined {
  const { source, reasonCode, result } = snapshot;
  const label = `${t('Auto')} · ${resultLabel(result)}`;
  if (result === 'reviewing') {
    const startedAt = snapshot.stages[0]?.startedAt;
    if (startedAt === undefined || now - startedAt < autoApprovalReviewDelayMs)
      return undefined;
    const stage = snapshot.stages.at(-1);
    return {
      label: stage ? `${label} · ${stageLabel(stage)}` : label,
      tone: 'yellow',
    };
  }

  const tone =
    result === 'approved'
      ? 'green'
      : result === 'fallback'
        ? 'yellow'
        : result === 'blocked' || result === 'cancelled'
          ? 'red'
          : 'dim';
  const redundantReason =
    (source === 'blocked:destructive-command' &&
      reasonCode === 'destructive_command') ||
    (source === 'classifier' && reasonCode === 'classifier_blocked');
  const detail = [
    source === 'fallback' && result === 'fallback'
      ? undefined
      : t(Object.hasOwn(sources, source) ? sources[source] : 'source'),
    reasonCode &&
      !redundantReason &&
      t(Object.hasOwn(reasons, reasonCode) ? reasons[reasonCode] : 'reason'),
    snapshot.durationMs === undefined
      ? undefined
      : formatDuration(snapshot.durationMs, { hideTrailingZeros: true }),
    ...snapshot.stages
      .filter((stage) => stage.status !== 'running')
      .map(stageLabel),
  ]
    .filter(Boolean)
    .join(' · ');
  return { label, detail, tone };
}

export function autoApprovalGroupDisplay(
  calls: ReadonlyArray<{ autoApproval?: AutoApprovalSnapshot }>,
  now = Date.now(),
): AutoApprovalDisplay | undefined {
  if (calls.length === 1) {
    const snapshot = calls[0].autoApproval;
    return snapshot && autoApprovalDisplay(snapshot, now);
  }
  const counts = {
    blocked: 0,
    cancelled: 0,
    fallback: 0,
    reviewing: 0,
    approved: 0,
  };
  let known = 0;
  for (const { autoApproval } of calls) {
    if (!autoApproval || !Object.hasOwn(counts, autoApproval.result)) continue;
    if (
      autoApproval.result === 'reviewing' &&
      !autoApprovalDisplay(autoApproval, now)
    )
      continue;
    counts[autoApproval.result]++;
    known++;
  }
  if (!known) return undefined;
  return {
    label: `${t('Auto')} · ${known}/${calls.length}`,
    detail: Object.entries(counts)
      .filter(([, count]) => count)
      .map(([result, count]) => `${count} ${resultLabel(result)}`)
      .join(' · '),
    tone:
      counts.blocked || counts.cancelled
        ? 'red'
        : counts.fallback || counts.reviewing
          ? 'yellow'
          : counts.approved === calls.length
            ? 'green'
            : 'dim',
  };
}
