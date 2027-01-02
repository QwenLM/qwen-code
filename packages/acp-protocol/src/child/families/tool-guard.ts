/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SERVE_CONTROL_EXT_METHODS } from '../methods.js';

export interface ToolGuardRequestsToDaemon {
  /**
   * Whether the child may run a tool, just before it does. Required for shell
   * commands of a child that the daemon starts with
   * `QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD`. Without an answer it may not.
   */
  [SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare]: {
    params: ExternalToolGuardPrepareParams;
    result: ExternalToolGuardPrepareResult;
  };
}

export type ExternalToolGuardPrepareParams = {
  readonly sessionId: string;
  /**
   * Runtime-owned active-prompt binding. Absent for context-less shell
   * checks: subagent reasoning loops, cron turns, background notifications,
   * and resumed background agents run without an invocation context by
   * design. A host policy that requires a live prompt must fail closed when
   * the binding is missing.
   */
  readonly promptId?: string;
  readonly toolCallId: string;
  /** `run_shell_command` or `monitor` for a shell, whatever the child calls it. */
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** Child-runtime provenance, not a model argument or an OS credential. */
  readonly permissionChecked?: boolean;
  /**
   * Directory the child will actually run the tool in, when it differs from
   * the session's own. Untrusted: the host validates it against state it
   * owns before using it as a containment basis.
   */
  readonly invocationCwd?: string;
};

export type ExternalToolGuardPrepareResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason?: string };
