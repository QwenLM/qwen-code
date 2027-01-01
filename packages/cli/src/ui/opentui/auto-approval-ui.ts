/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutoApprovalSnapshot } from '@qwen-code/qwen-code-core/permissions/auto-approval.js';
import { formatDuration, formatTokenCount } from '../utils/formatters.js';

export type AutoApprovalDisplay = {
  label: string;
  detail?: string;
  tone: 'dim' | 'green' | 'yellow' | 'red';
};

export function autoApprovalToneColor(
  tone: AutoApprovalDisplay['tone'],
  theme: typeof import('../semantic-colors.js').theme,
) {
  switch (tone) {
    case 'green':
      return theme.status.success;
    case 'yellow':
      return theme.status.warning;
    case 'red':
      return theme.status.error;
    default:
      return theme.text.secondary;
  }
}

const REVIEWING_DISPLAY_DELAY_MS = 500;

function sourceLabel(source: string): string {
  switch (source) {
    case 'classifier':
      return 'classifier';
    case 'fast-path:non-shell':
      return 'fast path';
    case 'blocked:destructive-command':
      return 'destructive guard';
    case 'fallback':
      return 'fallback';
    case 'policy':
      return 'policy';
    case 'allow-rule':
      return 'allow rule';
    default:
      return 'source';
  }
}

function stageLabel(stage: AutoApprovalSnapshot['stages'][number]): string {
  const stageName =
    stage.stage === 'fast' ||
    stage.stage === 'thinking' ||
    stage.stage === 'main'
      ? stage.stage
      : 'stage';
  const parts: string[] = [stageName];
  if (stage.model) parts.push(stage.model);
  const tokenParts = [
    ['input', stage.inputTokens],
    ['output', stage.outputTokens],
    ['total', stage.totalTokens],
  ] as const;
  const tokens = tokenParts.flatMap(([name, value]) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? [`${name} ${formatTokenCount(value)}`]
      : [],
  );
  if (tokens.length > 0) parts.push(tokens.join(', '));
  if (stage.durationMs !== undefined)
    parts.push(formatDuration(stage.durationMs, { hideTrailingZeros: true }));
  return parts.join(' · ');
}

function resultLabel(result: string): string {
  switch (result) {
    case 'approved':
    case 'blocked':
    case 'fallback':
    case 'cancelled':
      return result;
    default:
      return 'result';
  }
}

export function autoApprovalDisplay(
  snapshot: AutoApprovalSnapshot,
  now = Date.now(),
): AutoApprovalDisplay | undefined {
  const startedAt = snapshot.stages[0]?.startedAt;
  if (
    snapshot.result === 'reviewing' &&
    (startedAt === undefined || now - startedAt < REVIEWING_DISPLAY_DELAY_MS)
  ) {
    return undefined;
  }

  const source = sourceLabel(snapshot.source);
  if (snapshot.result === 'reviewing') {
    const stage = snapshot.stages.at(-1);
    return {
      label: `Auto · reviewing${stage ? ` · ${stageLabel(stage)}` : ''}`,
      tone: 'yellow',
    };
  }

  const tone =
    snapshot.result === 'approved'
      ? 'green'
      : snapshot.result === 'fallback'
        ? 'yellow'
        : snapshot.result === 'blocked' || snapshot.result === 'cancelled'
          ? 'red'
          : 'dim';
  const detail = [
    source,
    snapshot.durationMs === undefined
      ? undefined
      : formatDuration(snapshot.durationMs, { hideTrailingZeros: true }),
    ...snapshot.stages
      .filter((stage) => stage.status !== 'running')
      .map(stageLabel),
  ]
    .filter(Boolean)
    .join(' · ');
  return { label: `Auto · ${resultLabel(snapshot.result)}`, detail, tone };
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
    label: `Auto · ${known}/${calls.length}`,
    detail: Object.entries(counts)
      .filter(([, count]) => count)
      .map(([result, count]) => `${count} ${result}`)
      .join(' · '),
    tone: 'dim',
  };
}

export const autoApprovalReviewDelayMs = REVIEWING_DISPLAY_DELAY_MS;
