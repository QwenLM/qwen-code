/**
 * @license
 * Copyright 2027 Qwen Team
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
  | 'startupContext';

export interface DaemonSessionContextUsageItemOptions {
  category: ContextUsageInspectCategory;
  itemKey?: string;
  part?: string;
  maxBytes?: number;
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
