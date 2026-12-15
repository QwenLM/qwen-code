/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Backend-neutral view contract for the on-demand Context Composition
 * inspector. Structurally compatible with
 * `DaemonSessionContextCompositionStatus` so daemon callers pass their status
 * without an adapter while Managed or custom hosts supply a neutral source.
 */
export type ContextCompositionAccuracy =
  | 'actual'
  | 'estimated'
  | 'compressed'
  | 'unavailable';

export type ContextCompositionVisibility =
  | 'user_visible'
  | 'metadata_only'
  | 'unavailable';

export type ContextCompositionSourceKind =
  | 'builtin_system'
  | 'custom_system'
  | 'output_style'
  | 'instruction_files'
  | 'append_system'
  | 'auto_memory'
  | 'media_guidance'
  | 'environment'
  | 'git_snapshot'
  | 'date_reminder'
  | 'mcp_instructions'
  | 'deferred_tools'
  | 'unknown_prelude';

export interface ContextCompositionPromptLayerView {
  id: string;
  sourceKind: ContextCompositionSourceKind;
  cacheTier: 'stable' | 'context' | 'volatile';
  sourceLabel?: string;
  estimatedTokens: number;
  accuracy: ContextCompositionAccuracy;
  visibility: ContextCompositionVisibility;
  meta?: {
    fileCount?: number;
    filePaths?: string[];
    styleName?: string;
    styleDescription?: string;
    keepCodingInstructions?: boolean;
    sandboxActive?: boolean;
    customOverride?: boolean;
  };
}

export interface ContextCompositionStartupItemView {
  id: string;
  sourceKind: ContextCompositionSourceKind;
  label: string;
  estimatedTokens: number;
  accuracy: ContextCompositionAccuracy;
  visibility: ContextCompositionVisibility;
  meta?: {
    announcedDate?: string;
    serverNames?: string[];
    toolCount?: number;
  };
  content?: string;
  contentTruncated?: boolean;
}

export interface ContextCompositionCompressionView {
  isCompressed: boolean;
  accuracy: ContextCompositionAccuracy;
  summaryEstimatedTokens: number;
  attachmentsEstimatedTokens: number;
  restoredAttachmentCount: number;
  hasRetainedTail: boolean;
  compressionCount?: number;
  lastCompression?: {
    timestamp?: string;
    originalTokenCount?: number;
    newTokenCount?: number;
    accuracy: 'actual' | 'estimated';
  };
  visibility: ContextCompositionVisibility;
  summaryContent?: string;
  summaryTruncated?: boolean;
}

export interface ContextCompositionTurnView {
  turnNumber: number;
  promptId?: string;
  estimatedTokens: number;
  breakdown: {
    userTokens: number;
    assistantTokens: number;
    toolCallTokens: number;
    toolResultTokens: number;
    mediaTokens: number;
  };
  accuracy: ContextCompositionAccuracy;
  hiddenThoughtPartCount: number;
  toolCallCount: number;
  toolNames: string[];
  mediaCount: number;
  hasCompactedContent: boolean;
  visibility: ContextCompositionVisibility;
  userPreview?: string;
  userPreviewTruncated?: boolean;
  assistantPreview?: string;
  assistantPreviewTruncated?: boolean;
}

export interface ContextCompositionDataView {
  modelName: string;
  contextWindowSize: number;
  contextWindowKnown?: boolean;
  lastReportedContextTokens?: number;
  activeHistoryAvailable: boolean;
  overallAccuracy: ContextCompositionAccuracy;
  isCompressed: boolean;
  redactionStats: {
    internalLayersWithheld: number;
    hiddenThoughtsOmitted: number;
    secretsRedactedCount: number;
  };
  systemPrompt: {
    estimatedTokens: number;
    accuracy: ContextCompositionAccuracy;
    layers: ContextCompositionPromptLayerView[];
  };
  startupContext: {
    estimatedTokens: number;
    accuracy: ContextCompositionAccuracy;
    skipped: boolean;
    items: ContextCompositionStartupItemView[];
  };
  compression: ContextCompositionCompressionView;
  turns: {
    estimatedTokens: number;
    accuracy: ContextCompositionAccuracy;
    totalTurns: number;
    truncated: boolean;
    omittedEarlierTurns: number;
    items: ContextCompositionTurnView[];
  };
}

export interface ContextCompositionReading {
  sessionId: string;
  collectedAt: string;
  composition: ContextCompositionDataView;
}

export interface ContextCompositionSource {
  read(options?: {
    signal?: AbortSignal;
  }): Promise<ContextCompositionReading | null>;
}

export function formatCompositionTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0';
  if (tokens >= 999_950) return `${(tokens / 1_000_000).toFixed(1)}m`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export interface CompositionSearchResult {
  query: string;
  active: boolean;
  totalMatches: number;
  matchedPromptLayerIds: Set<string>;
  matchedStartupIds: Set<string>;
  compressionMatched: boolean;
  matchedTurnNumbers: Set<number>;
}

function includesNormalized(
  value: string | undefined,
  needle: string,
): boolean {
  return typeof value === 'string' && value.toLowerCase().includes(needle);
}

export interface CompositionSearchOptions {
  formatLayerTitle?: (layer: ContextCompositionPromptLayerView) => string;
  formatStartupTitle?: (item: ContextCompositionStartupItemView) => string;
}

/**
 * Pure client-side search across all user-visible fields returned in a
 * `ContextCompositionDataView`. Withheld internal text is absent from the
 * payload and therefore can never match.
 */
export function searchContextComposition(
  composition: ContextCompositionDataView,
  rawQuery: string,
  options?: CompositionSearchOptions,
): CompositionSearchResult {
  const query = rawQuery.trim();
  const needle = query.toLowerCase();
  const matchedPromptLayerIds = new Set<string>();
  const matchedStartupIds = new Set<string>();
  const matchedTurnNumbers = new Set<number>();

  if (!needle) {
    return {
      query: '',
      active: false,
      totalMatches: 0,
      matchedPromptLayerIds,
      matchedStartupIds,
      compressionMatched: false,
      matchedTurnNumbers,
    };
  }

  for (const layer of composition.systemPrompt.layers) {
    const localizedTitle = options?.formatLayerTitle?.(layer);
    const matched =
      includesNormalized(localizedTitle, needle) ||
      includesNormalized(layer.sourceLabel, needle) ||
      includesNormalized(layer.id, needle) ||
      includesNormalized(layer.cacheTier, needle) ||
      includesNormalized(layer.meta?.styleName, needle) ||
      includesNormalized(layer.meta?.styleDescription, needle) ||
      (layer.meta?.filePaths?.some((fp) => includesNormalized(fp, needle)) ??
        false);
    if (matched) matchedPromptLayerIds.add(layer.id);
  }

  for (const item of composition.startupContext.items) {
    const localizedTitle = options?.formatStartupTitle?.(item);
    const matched =
      includesNormalized(localizedTitle, needle) ||
      includesNormalized(item.label, needle) ||
      includesNormalized(item.meta?.announcedDate, needle) ||
      (item.meta?.serverNames?.some((name) =>
        includesNormalized(name, needle),
      ) ??
        false) ||
      (item.visibility === 'user_visible' &&
        includesNormalized(item.content, needle));
    if (matched) matchedStartupIds.add(item.id);
  }

  const compressionMatched =
    composition.compression.isCompressed &&
    composition.compression.visibility === 'user_visible' &&
    includesNormalized(composition.compression.summaryContent, needle);

  for (const turn of composition.turns.items) {
    const matched =
      includesNormalized(`#${turn.turnNumber}`, needle) ||
      includesNormalized(turn.userPreview, needle) ||
      includesNormalized(turn.assistantPreview, needle) ||
      turn.toolNames.some((tool) => includesNormalized(tool, needle));
    if (matched) matchedTurnNumbers.add(turn.turnNumber);
  }

  const totalMatches =
    matchedPromptLayerIds.size +
    matchedStartupIds.size +
    (compressionMatched ? 1 : 0) +
    matchedTurnNumbers.size;

  return {
    query,
    active: true,
    totalMatches,
    matchedPromptLayerIds,
    matchedStartupIds,
    compressionMatched,
    matchedTurnNumbers,
  };
}

export interface HighlightSegment {
  text: string;
  match: boolean;
}

/**
 * Splits `text` into plain / matched segments for safe React rendering
 * (never emits raw HTML).
 */
export function splitHighlightSegments(
  text: string,
  rawQuery: string,
): HighlightSegment[] {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle || !text) return [{ text, match: false }];

  const lower = text.toLowerCase();
  const segments: HighlightSegment[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const found = lower.indexOf(needle, cursor);
    if (found === -1) {
      segments.push({ text: text.slice(cursor), match: false });
      break;
    }
    if (found > cursor) {
      segments.push({ text: text.slice(cursor, found), match: false });
    }
    segments.push({
      text: text.slice(found, found + needle.length),
      match: true,
    });
    cursor = found + needle.length;
  }

  return segments.length > 0 ? segments : [{ text, match: false }];
}
