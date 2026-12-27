/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonWorkspaceNewSessionModelMode =
  | 'default'
  | 'pinned'
  | 'last-used'
  | 'inherit'
  | 'unavailable';

export type DaemonWorkspaceNewSessionEffortMode =
  | 'default'
  | 'last-used'
  | 'inherit'
  | 'lowest'
  | 'balanced'
  | 'highest'
  | 'none'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type DaemonWorkspaceNewSessionPolicyScope = 'user' | 'workspace';

export interface DaemonWorkspaceNewSessionPolicyPreview {
  modelMode: DaemonWorkspaceNewSessionModelMode;
  /** Resolved ACP modelId when modelMode === 'pinned' and channel is available. */
  modelId?: string;
  /** Scope supplying the non-default model policy (absent when 'default'). */
  modelScope?: DaemonWorkspaceNewSessionPolicyScope;
  effortMode: DaemonWorkspaceNewSessionEffortMode;
  /** Resolved reasoning selection for the preview target model when determinable server-side. */
  reasoningEffort?:
    | 'none'
    | 'default'
    | 'low'
    | 'medium'
    | 'high'
    | 'xhigh'
    | 'max';
  /** Scope supplying the non-default effort policy (absent when 'default'). */
  effortScope?: DaemonWorkspaceNewSessionPolicyScope;
}
