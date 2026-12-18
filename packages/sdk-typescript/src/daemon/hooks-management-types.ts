/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hooks management contract types shared with the hooks-core PR (PR 1) and
 * the CLI TUI PR (PR 3): the static health status and the request/result
 * shapes of the daemon's hooks management writes.
 */

/** Read-only static health of a hook config; never executes the hook. */
export interface DaemonHookHealthStatus {
  status: 'ok' | 'warning' | 'broken';
  code?:
    | 'missing_executable'
    | 'missing_script'
    | 'platform_path_mismatch'
    | 'legacy_ms_timeout';
  message?: string;
}

/** PATCH /workspace/hooks/state (and the workspace-qualified sibling). */
export interface DaemonHooksStateUpdateRequest {
  scope: 'user' | 'workspace';
  /** Write the top-level disableAllHooks toggle in this scope. */
  disableAllHooks?: boolean;
  /** hookKeys to add to hooks.disabled (dedup, order-preserving). */
  disable?: string[];
  /** hookKeys to remove from hooks.disabled. */
  enable?: string[];
  /**
   * Optional registered workspace (id or cwd) whose runtime environment
   * produced the supplied keys for a `scope: 'user'` write on the primary route.
   */
  environmentWorkspace?: string;
}

export interface DaemonHooksStateUpdateResult {
  scope: 'user' | 'workspace';
  /** False on a cold daemon, an older child, or when a locked session refuses a live toggle. */
  reloaded: boolean;
  requiresRestart?: boolean;
}

/** DELETE /workspace/hooks (and the workspace-qualified sibling). */
export interface DaemonHookDeleteRequest {
  scope: 'user' | 'workspace';
  hookKey: string;
  /** Narrow the search to one event when provided. */
  eventName?: string;
  /**
   * Optional registered workspace (id or cwd) whose runtime environment
   * produced `hookKey` for a `scope: 'user'` delete on the primary route.
   */
  environmentWorkspace?: string;
}

export interface DaemonHookDeleteResult {
  scope: 'user' | 'workspace';
  hookKey: string;
  reloaded: boolean;
}
