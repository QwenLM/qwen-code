/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonContextStartupDetail {
  key: string;
  kind:
    | 'mcp_instructions'
    | 'agent_roster'
    | 'environment'
    | 'git_snapshot'
    | 'deferred_tools'
    | 'other';
  label: string;
  tokens: number;
}

export type ContextUsageInspectCategory =
  | 'systemPrompt'
  | 'builtinTools'
  | 'mcpTools'
  | 'instructionFiles'
  | 'memoryFiles'
  | 'skills'
  | 'startupContext'
  | 'messages';

export interface DaemonSessionContextUsageItemOptions {
  category: ContextUsageInspectCategory;
  itemKey?: string;
  part?: string;
  maxBytes?: number;
  snapshotRevision?: string;
}

export interface DaemonSessionContextUsageItemStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  workspaceRoot?: string;
  item: {
    category: ContextUsageInspectCategory;
    itemKey: string;
    part?: string;
    title: string;
    subtitle?: string;
    format: 'markdown' | 'json' | 'text';
    content: string;
    estimatedTokens: number;
    byteLength: number;
    totalBytes: number;
    truncated: boolean;
    note?: string;
    absolutePath?: string;
  };
}

export type DaemonContextMessageSort = 'order' | 'tokens_desc';
export type DaemonContextMessageFilter =
  | 'all'
  | 'compressed'
  | 'reminder'
  | 'tool'
  | 'user_model';

export interface DaemonSessionContextUsageMessagesOptions {
  offset?: number;
  limit?: number;
  sort?: DaemonContextMessageSort;
  filter?: DaemonContextMessageFilter;
}

export type DaemonContextMessageKind =
  | 'compressed_summary'
  | 'post_compact_attachment'
  | 'system_reminder'
  | 'task_notification'
  | 'tool_call'
  | 'tool_response'
  | 'user'
  | 'model'
  | 'unknown';

export interface DaemonContextMessagePartSummary {
  partIndex: number;
  kind:
    | 'text'
    | 'system_reminder'
    | 'memory_recall'
    | 'task_notification'
    | 'function_call'
    | 'function_response'
    | 'media'
    | 'thought';
  label: string;
  estimatedTokens: number;
  billedCategory?: 'skills';
  previewText: string;
  mimeType?: string;
}

export interface DaemonContextMessageIndexEntry {
  index: number;
  role: 'user' | 'model' | 'unknown';
  kind: DaemonContextMessageKind;
  estimatedTokens: number;
  messagesBilledTokens: number;
  previewText: string;
  partCount: number;
  parts: DaemonContextMessagePartSummary[];
  promptId?: string;
  hasMedia: boolean;
  isCompressedPrefix?: boolean;
}

export interface DaemonSessionContextUsageMessagesStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  workspaceRoot?: string;
  snapshotRevision: string;
  totalEntries: number;
  filteredEntries: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  totalEstimatedTokens: number;
  compressedPrefixCount: number;
  entries: DaemonContextMessageIndexEntry[];
}
