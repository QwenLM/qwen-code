/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { STATUS_SCHEMA_VERSION } from './status.js';

export type ServeContextCompositionAccuracy =
  | 'actual'
  | 'estimated'
  | 'compressed'
  | 'unavailable';

export type ServeContextCompositionVisibility =
  | 'user_visible'
  | 'metadata_only'
  | 'unavailable';

export type ServeContextCompositionSourceKind =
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

export interface ServeContextCompositionPromptLayer {
  id: string;
  sourceKind: ServeContextCompositionSourceKind;
  cacheTier: 'stable' | 'context' | 'volatile';
  sourceLabel?: string;
  estimatedTokens: number;
  accuracy: ServeContextCompositionAccuracy;
  visibility: ServeContextCompositionVisibility;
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

export interface ServeContextCompositionStartupItem {
  id: string;
  sourceKind: ServeContextCompositionSourceKind;
  label: string;
  estimatedTokens: number;
  accuracy: ServeContextCompositionAccuracy;
  visibility: ServeContextCompositionVisibility;
  meta?: {
    announcedDate?: string;
    serverNames?: string[];
    toolCount?: number;
  };
  content?: string;
  contentTruncated?: boolean;
}

export interface ServeContextCompositionCompressionInfo {
  isCompressed: boolean;
  accuracy: ServeContextCompositionAccuracy;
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
  visibility: ServeContextCompositionVisibility;
  summaryContent?: string;
  summaryTruncated?: boolean;
}

export interface ServeContextCompositionTurnItem {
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
  accuracy: ServeContextCompositionAccuracy;
  hiddenThoughtPartCount: number;
  toolCallCount: number;
  toolNames: string[];
  mediaCount: number;
  hasCompactedContent: boolean;
  visibility: ServeContextCompositionVisibility;
  userPreview?: string;
  userPreviewTruncated?: boolean;
  assistantPreview?: string;
  assistantPreviewTruncated?: boolean;
}

export interface ServeSessionContextComposition {
  modelName: string;
  contextWindowSize: number;
  contextWindowKnown?: boolean;
  /** Provider-reported prompt token count from the active chat's last single API request (never cumulative billing totals). */
  lastReportedContextTokens?: number;
  activeHistoryAvailable: boolean;
  overallAccuracy: ServeContextCompositionAccuracy;
  isCompressed: boolean;
  redactionStats: {
    internalLayersWithheld: number;
    hiddenThoughtsOmitted: number;
    secretsRedactedCount: number;
  };
  systemPrompt: {
    estimatedTokens: number;
    accuracy: ServeContextCompositionAccuracy;
    layers: ServeContextCompositionPromptLayer[];
  };
  startupContext: {
    estimatedTokens: number;
    accuracy: ServeContextCompositionAccuracy;
    skipped: boolean;
    items: ServeContextCompositionStartupItem[];
  };
  compression: ServeContextCompositionCompressionInfo;
  turns: {
    estimatedTokens: number;
    accuracy: ServeContextCompositionAccuracy;
    totalTurns: number;
    truncated: boolean;
    omittedEarlierTurns: number;
    items: ServeContextCompositionTurnItem[];
  };
}

export interface ServeSessionContextCompositionStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  collectedAt: string;
  composition: ServeSessionContextComposition;
}
