/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonContextCompositionAccuracy =
  | 'actual'
  | 'estimated'
  | 'compressed'
  | 'unavailable';

export type DaemonContextCompositionVisibility =
  | 'user_visible'
  | 'metadata_only'
  | 'unavailable';

export type DaemonContextCompositionSourceKind =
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

export interface DaemonContextCompositionPromptLayer {
  id: string;
  sourceKind: DaemonContextCompositionSourceKind;
  cacheTier: 'stable' | 'context' | 'volatile';
  sourceLabel?: string;
  estimatedTokens: number;
  accuracy: DaemonContextCompositionAccuracy;
  visibility: DaemonContextCompositionVisibility;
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

export interface DaemonContextCompositionStartupItem {
  id: string;
  sourceKind: DaemonContextCompositionSourceKind;
  label: string;
  estimatedTokens: number;
  accuracy: DaemonContextCompositionAccuracy;
  visibility: DaemonContextCompositionVisibility;
  meta?: {
    announcedDate?: string;
    serverNames?: string[];
    toolCount?: number;
  };
  content?: string;
  contentTruncated?: boolean;
}

export interface DaemonContextCompositionCompressionInfo {
  isCompressed: boolean;
  accuracy: DaemonContextCompositionAccuracy;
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
  visibility: DaemonContextCompositionVisibility;
  summaryContent?: string;
  summaryTruncated?: boolean;
}

export interface DaemonContextCompositionTurnItem {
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
  accuracy: DaemonContextCompositionAccuracy;
  hiddenThoughtPartCount: number;
  toolCallCount: number;
  toolNames: string[];
  mediaCount: number;
  hasCompactedContent: boolean;
  visibility: DaemonContextCompositionVisibility;
  userPreview?: string;
  userPreviewTruncated?: boolean;
  assistantPreview?: string;
  assistantPreviewTruncated?: boolean;
}

export interface DaemonSessionContextComposition {
  modelName: string;
  contextWindowSize: number;
  contextWindowKnown?: boolean;
  lastReportedContextTokens?: number;
  activeHistoryAvailable: boolean;
  overallAccuracy: DaemonContextCompositionAccuracy;
  isCompressed: boolean;
  redactionStats: {
    internalLayersWithheld: number;
    hiddenThoughtsOmitted: number;
    secretsRedactedCount: number;
  };
  systemPrompt: {
    estimatedTokens: number;
    accuracy: DaemonContextCompositionAccuracy;
    layers: DaemonContextCompositionPromptLayer[];
  };
  startupContext: {
    estimatedTokens: number;
    accuracy: DaemonContextCompositionAccuracy;
    skipped: boolean;
    items: DaemonContextCompositionStartupItem[];
  };
  compression: DaemonContextCompositionCompressionInfo;
  turns: {
    estimatedTokens: number;
    accuracy: DaemonContextCompositionAccuracy;
    totalTurns: number;
    truncated: boolean;
    omittedEarlierTurns: number;
    items: DaemonContextCompositionTurnItem[];
  };
}

export interface DaemonSessionContextCompositionStatus {
  v: number;
  sessionId: string;
  collectedAt: string;
  composition: DaemonSessionContextComposition;
}
