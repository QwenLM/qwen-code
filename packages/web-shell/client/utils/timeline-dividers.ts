/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types.js';
import { parseContextCompressionMeta } from './contextCompression.js';
import { getModelDisplayName } from './modelDisplay.js';

export interface ModelCatalogLabelEntry {
  id: string;
  baseModelId?: string;
  label?: string;
}

export interface ModelChangeDividerData {
  previousModelId?: string;
  previousModelLabel?: string;
  modelId: string;
  modelLabel?: string;
  pending?: boolean;
}

export interface ReasoningEffortChangeDividerData {
  previous?: string;
  next: string;
  pending?: boolean;
}

const KNOWN_REASONING_EFFORT_KEYS = new Set([
  'none',
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

export function parseModelChangeDividerData(
  value: unknown,
): ModelChangeDividerData | undefined {
  if (!isRecord(value)) return undefined;
  const modelId = readNonEmptyString(value['modelId']);
  if (!modelId) return undefined;
  const previousModelId = readNonEmptyString(value['previousModelId']);
  const modelLabel = readNonEmptyString(value['modelLabel']);
  const previousModelLabel = readNonEmptyString(value['previousModelLabel']);
  const pending = value['pending'] === true;
  return {
    modelId,
    ...(previousModelId ? { previousModelId } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    ...(previousModelLabel ? { previousModelLabel } : {}),
    ...(pending ? { pending: true } : {}),
  };
}

export function parseReasoningEffortChangeDividerData(
  value: unknown,
): ReasoningEffortChangeDividerData | undefined {
  if (!isRecord(value)) return undefined;
  const next = readNonEmptyString(value['next']);
  if (!next) return undefined;
  const previous = readNonEmptyString(value['previous']);
  const pending = value['pending'] === true;
  return {
    ...(previous ? { previous } : {}),
    next,
    ...(pending ? { pending: true } : {}),
  };
}

export function formatModelDividerName(
  modelId: string | undefined,
  modelLabel?: string,
): string | undefined {
  const explicitLabel = readNonEmptyString(modelLabel);
  if (explicitLabel) return explicitLabel;
  const trimmedId = readNonEmptyString(modelId);
  if (!trimmedId || trimmedId.startsWith('qwen-route:')) return undefined;
  return getModelDisplayName(trimmedId);
}

export function formatReasoningEffortDividerValue(
  value: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const normalized = value.trim();
  if (KNOWN_REASONING_EFFORT_KEYS.has(normalized)) {
    return t(`reasoning.effort.${normalized}`);
  }
  return normalized;
}

/**
 * Compact token count for the compaction chat divider (`128k`, `1.5k`, `850`,
 * `1.2M`), preserving the `~` prefix for locally estimated counts.
 */
export function formatCompactCompressionTokens(
  count: number,
  isEstimated: boolean,
): string {
  const prefix = isEstimated ? '~' : '';
  if (count >= 999_500) {
    return `${prefix}${Number((count / 1_000_000).toFixed(1))}M`;
  }
  if (count >= 10_000) {
    return `${prefix}${Math.round(count / 1_000)}k`;
  }
  if (count >= 1_000) {
    return `${prefix}${Number((count / 1_000).toFixed(1))}k`;
  }
  return `${prefix}${count}`;
}

export function resolveModelLabelFromCatalog(
  models: readonly ModelCatalogLabelEntry[],
  modelId: string | undefined,
): string | undefined {
  if (!modelId) return undefined;
  const exact = models.find((candidate) => candidate.id === modelId);
  if (exact?.label) return exact.label;
  const byBase = models.filter(
    (candidate) => candidate.baseModelId === modelId && candidate.label,
  );
  if (byBase.length === 1) return byBase[0]!.label;
  if (byBase.length > 1) {
    const firstLabel = byBase[0]!.label;
    if (byBase.every((candidate) => candidate.label === firstLabel)) {
      return firstLabel;
    }
  }
  return undefined;
}

export function enrichModelChangeLabels(
  messages: Message[],
  models: readonly ModelCatalogLabelEntry[] | undefined,
): Message[] {
  if (!models || models.length === 0 || messages.length === 0) return messages;
  let updated: Message[] | undefined;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role !== 'system' || message.source !== 'model_change') {
      continue;
    }
    const parsed = parseModelChangeDividerData(message.data);
    if (!parsed) continue;
    const resolvedLabel =
      parsed.modelLabel ?? resolveModelLabelFromCatalog(models, parsed.modelId);
    const resolvedPreviousLabel =
      parsed.previousModelLabel ??
      resolveModelLabelFromCatalog(models, parsed.previousModelId);
    if (
      resolvedLabel === parsed.modelLabel &&
      resolvedPreviousLabel === parsed.previousModelLabel
    ) {
      continue;
    }
    updated ??= messages.slice();
    updated[i] = {
      ...message,
      data: {
        ...parsed,
        ...(resolvedLabel ? { modelLabel: resolvedLabel } : {}),
        ...(resolvedPreviousLabel
          ? { previousModelLabel: resolvedPreviousLabel }
          : {}),
      },
    };
  }
  return updated ?? messages;
}

export function isTimelineDividerAssistantBlock(
  block: DaemonTranscriptBlock | undefined,
): boolean {
  if (block?.kind !== 'assistant') return false;
  const source = block.meta?.['source'];
  if (
    source === 'model_change' ||
    source === 'reasoning_effort_change' ||
    source === 'chat_compression'
  ) {
    return true;
  }
  const compression = parseContextCompressionMeta(
    block.meta?.['contextCompression'],
  );
  return compression !== undefined && compression.phase !== 'notice';
}
