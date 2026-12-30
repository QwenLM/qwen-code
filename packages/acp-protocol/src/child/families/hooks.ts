/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../methods.js';
import type {
  ServeStatusCell,
  STATUS_SCHEMA_VERSION,
} from './context-status.js';

/** What the daemon asks of the child. */
export interface HooksRequests {
  /** The hooks in the settings and in the extensions. */
  [SERVE_STATUS_EXT_METHODS.workspaceHooks]: {
    params: { cwd: string; includeHealth?: boolean };
    result: WorkspaceHooksResult;
  };
  /** The hooks that only one live session has, such as those of a skill. */
  [SERVE_STATUS_EXT_METHODS.sessionHooks]: {
    params: { sessionId: string; includeHealth?: boolean };
    result: SessionHooksResult;
  };
  /**
   * Applies the user's decision about the workspace's project hooks to the
   * live sessions. The daemon has already stored it.
   */
  [SERVE_CONTROL_EXT_METHODS.projectHooksApprove]: {
    params: {
      decision: 'approve' | 'reject';
      /**
       * `pendingApprovalHash` of the hooks that the user saw. A session that
       * has other hooks by now keeps them pending.
       */
      hash?: string;
    };
    result: { decision: 'approve' | 'reject'; reloaded: true };
  };
  /** Reads the hooks in the settings again, for the live sessions too. */
  [SERVE_CONTROL_EXT_METHODS.workspaceHooksReload]: {
    params: { cwd: string };
    result: {
      /** False when a part of it failed. */
      reloaded: boolean;
    };
  };
}

export type ServeHookMatcherKind =
  | 'toolName'
  | 'agentType'
  | 'trigger'
  | 'sessionTrigger'
  | 'error'
  | 'notificationType'
  | 'commandName'
  | 'filePath';

export interface ServeHookEventMeta {
  description: string;
  matcherKind?: ServeHookMatcherKind;
}

export interface ServeCommandHookConfig {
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
  requiresCheckout?: boolean;
  statusMessage?: string;
}

export interface ServeHttpHookConfig {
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

export interface ServeFunctionHookConfig {
  type: 'function';
  id?: string;
  name?: string;
  description?: string;
  timeout?: number;
  errorMessage?: string;
  statusMessage?: string;
}

export interface ServePromptHookConfig {
  type: 'prompt';
  prompt: string;
  name?: string;
  description?: string;
  timeout?: number;
  model?: string;
  statusMessage?: string;
}

export interface ServeUnknownHookConfig {
  type: string;
  name?: string;
  description?: string;
  timeout?: number;
  statusMessage?: string;
}

export type ServeHookConfig =
  | ServeCommandHookConfig
  | ServeHttpHookConfig
  | ServeFunctionHookConfig
  | ServePromptHookConfig
  | ServeUnknownHookConfig;

export type ServeHookSource =
  | 'project'
  | 'user'
  | 'system'
  | 'extensions'
  | 'session';

/**
 * Read-only static health of a hook config, computed by the serve layer
 * under the contract shared with the hooks-core PR (PR 1). Never executes
 * the hook.
 */
export interface ServeHookHealthStatus {
  status: 'ok' | 'warning' | 'broken';
  code?:
    | 'missing_executable'
    | 'missing_script'
    | 'platform_path_mismatch'
    | 'legacy_ms_timeout';
  message?: string;
}

export const HOOK_PUBLIC_PROJECTION = 'redacted-v1' as const;

/** A hook without its secrets, such as headers and environment variables. */
export interface HookStatusEntry {
  kind: 'hook';
  eventName: string;
  config: ServeHookConfig;
  source: ServeHookSource;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  /** Why a disabled hook is off; absent when enabled or the reason is entry-local. */
  disabledReason?: string;
  /**
   * Says that the child has left the secrets out. The daemon shows less of an
   * entry that lacks it.
   */
  publicProjection?: typeof HOOK_PUBLIC_PROJECTION;
  /** Stable management key (v1 contract shared with hooks-core). */
  hookKey?: string;
  /** Static health; absent when not requested or unavailable. */
  health?: ServeHookHealthStatus;
  muteMessage?: string;
  hookId?: string;
  skillRoot?: string;
}

export interface WorkspaceHooksResult {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  disabled: boolean;
  hooks: HookStatusEntry[];
  events: Record<string, ServeHookEventMeta>;
  /**
   * The workspace's project hooks await the user's approval decision. A
   * client renders its approval affordance from this flag and records the
   * decision via SERVE_CONTROL_EXT_METHODS.projectHooksApprove.
   */
  pendingApproval?: boolean;
  /** Sanitized display lines of the withheld hooks, for the approval prompt. */
  pendingApprovalHooks?: string[];
  /**
   * The canonical hash of the block this prompt renders. The client echoes
   * it back with the decision so the daemon binds that decision to the
   * exact block the user reviewed; a block that changed since the render
   * stays pending instead of being approved unseen.
   */
  pendingApprovalHash?: string;
  errors?: ServeStatusCell[];
}

export interface SessionHooksResult {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  disabled: boolean;
  hooks: HookStatusEntry[];
  errors?: ServeStatusCell[];
}
