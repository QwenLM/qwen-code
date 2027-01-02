/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Workspace + session hooks diagnostic surfaces, extracted from the daemon
 * types barrel so it stays under its size ratchet. Re-exported from
 * types.ts; every existing import site keeps working.
 */

import type { DaemonStatusCell } from './types.js';
import type { DaemonHookHealthStatus } from './hooks-management-types.js';

// ---------------------------------------------------------------------------
// Issue #4514 T3.9: workspace + session hooks diagnostic surfaces.
// ---------------------------------------------------------------------------

/**
 * Widened event-name union for hook events. Core's `HookEventName` is a
 * closed enum; the `(string & {})` arm keeps SDK consumers forward-compat
 * when the daemon returns a new event name not yet in the SDK's enum.
 */
export type DaemonHookEventName =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'PostToolBatch'
  | 'Notification'
  | 'UserPromptSubmit'
  | 'UserPromptExpansion'
  | 'SessionStart'
  | 'Stop'
  | 'SubagentStart'
  | 'SubagentStop'
  | 'PreCompact'
  | 'PostCompact'
  | 'SessionEnd'
  | 'PermissionRequest'
  | 'PermissionDenied'
  | 'StopFailure'
  | 'TodoCreated'
  | 'TodoCompleted'
  | 'InstructionsLoaded'
  | 'FileChanged'
  | (string & {});

export type DaemonHookMatcherKind =
  | 'toolName'
  | 'agentType'
  | 'trigger'
  | 'sessionTrigger'
  | 'error'
  | 'notificationType'
  | 'commandName'
  | 'filePath';

export interface DaemonHookEventMeta {
  description: string;
  matcherKind?: DaemonHookMatcherKind;
}

export interface DaemonCommandHookConfig {
  type: 'command';
  command: string;
  /** Display text for an exec-form hook, with settings placeholders intact. */
  commandText?: string;
  name?: string;
  description?: string;
  timeout?: number;
  hasCustomPath?: boolean;
  async?: boolean;
  shell?: 'bash' | 'powershell';
  statusMessage?: string;
  requiresCheckout?: boolean;
}

export interface DaemonHttpHookConfig {
  type: 'http';
  url: string;
  name?: string;
  description?: string;
  timeout?: number;
  allowedEnvVars?: string[];
  if?: string;
  statusMessage?: string;
  once?: boolean;
}

export interface DaemonFunctionHookConfig {
  type: 'function';
  id?: string;
  name?: string;
  description?: string;
  timeout?: number;
  errorMessage?: string;
  statusMessage?: string;
}

export interface DaemonPromptHookConfig {
  type: 'prompt';
  prompt: string;
  name?: string;
  description?: string;
  timeout?: number;
  model?: string;
  statusMessage?: string;
}

export interface DaemonUnknownHookConfig {
  type: string;
  name?: string;
  description?: string;
  timeout?: number;
  statusMessage?: string;
}

export type DaemonHookConfig =
  | DaemonCommandHookConfig
  | DaemonHttpHookConfig
  | DaemonFunctionHookConfig
  | DaemonPromptHookConfig
  | DaemonUnknownHookConfig;

export type DaemonHookSource =
  | 'project'
  | 'user'
  | 'system'
  | 'extensions'
  | 'session';

export interface DaemonHookEntry {
  kind: 'hook';
  eventName: DaemonHookEventName;
  config: DaemonHookConfig;
  source: DaemonHookSource;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  /** Why a disabled hook is off (e.g. 'untrusted'); absent when enabled. */
  disabledReason?: string;
  hookId?: string;
  skillRoot?: string;
  /** Stable management key (v1 contract shared with the hooks-core PR). */
  hookKey?: string;
  disabledScopes?: Array<'user' | 'workspace' | 'system' | 'systemDefaults'>;
  ambiguous?: boolean;
  health?: DaemonHookHealthStatus;
  muteMessage?: string;
}

export interface DaemonWorkspaceHooksStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  disabled: boolean;
  hooks: DaemonHookEntry[];
  events: Record<string, DaemonHookEventMeta>;
  /** Project hooks await the user's approval; see the hooks approve control. */
  pendingApproval?: boolean;
  /** Sanitized display lines of the withheld hooks, for the approval prompt. */
  pendingApprovalHooks?: string[];
  /**
   * The hash of the block the prompt renders. Echo it back to
   * `approveWorkspaceHooks` so the decision binds to the exact block the
   * user reviewed; a block that changed since the render stays pending.
   */
  pendingApprovalHash?: string;
  errors?: DaemonStatusCell[];
  allHooksDisabled?: boolean;
  allHooksDisabledScope?: 'user' | 'workspace' | 'system' | 'systemDefaults';
  /** Internal provenance only; the daemon always withholds it on the wire. */
  disabledHookKeys?: string[];
  brokenCount?: number;
  writable?: boolean;
}

export interface DaemonSessionHooksStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  disabled: boolean;
  hooks: DaemonHookEntry[];
  errors?: DaemonStatusCell[];
}
