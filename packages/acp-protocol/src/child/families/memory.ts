/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SERVE_CONTROL_EXT_METHODS } from '../methods.js';

/**
 * What the daemon asks of the child. None of it needs a session.
 *
 * The code of a refusal is `-32602` for invalid params, `-32009` with
 * `managed_memory_unavailable` in `data.errorKind` when the child has no
 * memory to manage, and `-32099` with another `errorKind`, such as
 * `remember_failed` or `dream_timeout`, when it did not succeed. The import
 * plan has neither of the last two.
 */
export interface MemoryRequests {
  [SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability]: {
    params: { cwd: string };
    result: { available: boolean };
  };
  /** An agent decides where to write it. */
  [SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember]: {
    params: { cwd: string } & BridgeWorkspaceMemoryRememberRequest;
    result: BridgeWorkspaceMemoryRememberResult;
  };
  [SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget]: {
    params: { cwd: string } & BridgeWorkspaceMemoryForgetRequest;
    result: BridgeWorkspaceMemoryForgetResult;
  };
  /** An agent tidies up what the memory has. */
  [SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream]: {
    params: { cwd: string };
    result: BridgeWorkspaceMemoryDreamResult;
  };
  /**
   * The model proposes what to do with each source. The child writes nothing.
   * Refused with `-32602` when the child has no memory to manage or the
   * folder is not trusted.
   */
  [SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan]: {
    params: MemoryImportPlanParams;
    result: MemoryImportPlanResult;
  };
}

export type BridgeWorkspaceMemoryRememberContextMode = 'workspace' | 'clean';
export type BridgeWorkspaceMemoryRememberTargetScope = 'project' | 'user';
export type BridgeAutoMemoryTopic =
  | 'user'
  | 'feedback'
  | 'project'
  | 'reference';

export interface BridgeWorkspaceMemoryRememberRequest {
  content: string;
  contextMode: BridgeWorkspaceMemoryRememberContextMode;
  scope?: BridgeWorkspaceMemoryRememberTargetScope;
}

export interface BridgeWorkspaceMemoryRememberResult {
  summary?: string;
  filesTouched: string[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface BridgeWorkspaceMemoryForgetRequest {
  query: string;
  scope?: BridgeWorkspaceMemoryRememberTargetScope;
}

export interface BridgeWorkspaceMemoryForgetMatch {
  topic: BridgeAutoMemoryTopic;
  summary: string;
  filePath: string;
}

export interface BridgeWorkspaceMemoryForgetResult {
  summary?: string;
  removedEntries: BridgeWorkspaceMemoryForgetMatch[];
  touchedTopics: BridgeAutoMemoryTopic[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface BridgeWorkspaceMemoryDreamResult {
  summary?: string;
  touchedTopics: BridgeAutoMemoryTopic[];
  dedupedEntries: number;
}

export type MemoryImportPlanParams = {
  scope: BridgeWorkspaceMemoryRememberTargetScope;
  sources: Array<{ id: string; content: string }>;
  /** What the memory has; `indexOnly` when `content` is only a summary. */
  existing: Array<{ ref: string; content: string; indexOnly?: boolean }>;
};

export interface MemoryImportPlanResult {
  /** One for each source. */
  items: Array<{
    id: string;
    decision: 'new' | 'duplicate' | 'conflict' | 'skip';
    reason: string;
    /** The memory files to write; empty unless the decision is `new`. */
    documents: string[];
  }>;
}
