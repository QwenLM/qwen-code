/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
  ToolLocation,
  ToolResult,
  ToolResultDisplay,
} from '../tools/tools.js';
import { ToolNames } from '../tools/tool-names.js';

export const EXECUTION_TOOL_NAMES = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
  ToolNames.NOTEBOOK_EDIT,
  ToolNames.GLOB,
  ToolNames.GREP,
  ToolNames.LS,
  ToolNames.SHELL,
  ToolNames.TASK_STOP,
]);

/**
 * The first-phase tools a Managed session runs in its Runtime worker, the
 * set that worker admits.
 */
export const MANAGED_RUNTIME_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
  ToolNames.SHELL,
]);

/** JSON with sorted object keys, so equal parameters compare equal. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) =>
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? Object.fromEntries(
          Object.entries(nested).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : nested,
  );
}

/** The error kind a turn fails with when a Runtime call outcome is unknown. */
export const MANAGED_RUNTIME_OUTCOME_UNKNOWN =
  'managed_runtime_outcome_unknown';

/**
 * A Runtime tool call ended without an outcome the host could learn: the
 * call may or may not have taken effect, so it must neither be reported as
 * failed nor run again.
 */
export class ManagedRuntimeOutcomeUnknownError extends Error {
  readonly errorKind = MANAGED_RUNTIME_OUTCOME_UNKNOWN;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ManagedRuntimeOutcomeUnknownError';
  }
}

export class ExecutionCleanupError extends Error {
  readonly retryCleanup?: () => Promise<void>;

  constructor(
    message?: string,
    options?: ErrorOptions & { retryCleanup?: () => Promise<void> },
  ) {
    super(message, options);
    this.retryCleanup = options?.retryCleanup;
  }
}

export interface ExecutionModification {
  oldContent: string;
  newContent: string;
}

export interface ExecutionPreparation {
  id: string;
  toolName: string;
  params: Record<string, unknown>;
  modification?: ExecutionModification;
  /**
   * The scheduler's function-call id for the call this invocation serves,
   * when it carries one. The environment-facing `id` stays the invocation's
   * own; durable records key on the scheduler's id so the recorded history
   * and the Runtime log name one call the same.
   */
  callId?: string;
}

export interface PreparedExecution {
  params: Record<string, unknown>;
  description: string;
  locations: ToolLocation[];
}

type WithoutCallback<T> = T extends unknown ? Omit<T, 'onConfirm'> : never;
export type ExecutionConfirmation =
  WithoutCallback<ToolCallConfirmationDetails>;

/** One tool session; the owner must dispose it before releasing its workspace. */
export interface ExecutionEnvironment {
  readonly toolNames?: ReadonlySet<string>;
  /** Temporary output store shared with the harness and owned by this session. */
  readonly outputDirectory?: string;
  /**
   * Validated POSIX workspace root on a remote host (such as SSH), when
   * prepared tool paths belong to a remote filesystem rather than the local
   * workspace.
   */
  readonly remoteWorkspaceDirectory?: string;
  prepare(
    request: ExecutionPreparation,
    signal: AbortSignal,
  ): Promise<PreparedExecution>;
  permission(id: string, signal: AbortSignal): Promise<PermissionDecision>;
  confirmation(id: string, signal: AbortSignal): Promise<ExecutionConfirmation>;
  confirm(
    id: string,
    outcome: ToolConfirmationOutcome,
    payload: ToolConfirmationPayload | undefined,
    signal: AbortSignal,
  ): Promise<void>;
  execute(
    id: string,
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    originalShellCommand?: string | null,
  ): Promise<ToolResult>;
  modificationContent(
    toolName: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ current: string; proposed: string }>;
  release(id: string, signal: AbortSignal): Promise<void>;
  invalidateReadCache(paths?: readonly string[]): Promise<void>;
  dispose(): Promise<void>;
}

export type ExecutionEnvironmentFactory = (
  config: Config,
  signal: AbortSignal,
) => Promise<ExecutionEnvironment>;

export type ExecutionWorkerRequest =
  | { method: 'prepare'; request: ExecutionPreparation }
  | {
      method: 'permission' | 'confirmation' | 'release';
      invocationId: string;
    }
  | {
      method: 'execute';
      invocationId: string;
      originalShellCommand?: string | null;
    }
  | {
      method: 'confirm';
      invocationId: string;
      outcome: ToolConfirmationOutcome;
      payload?: ToolConfirmationPayload;
    }
  | {
      method: 'modificationContent';
      toolName: string;
      params: Record<string, unknown>;
    }
  | { method: 'invalidateReadCache'; paths?: readonly string[] }
  | { method: 'dispose' };

export interface ExecutionWorkerOptions {
  workspace: string;
  outputDirectory?: string;
  sessionId: string;
  truncateToolOutputLines: number;
  truncateToolOutputThreshold?: number;
  fileReadCacheDisabled: boolean;
  blockReadsOutsideWorkingDirectories?: boolean;
  fileFiltering?: ReturnType<Config['getFileFilteringOptions']>;
  defaultFileEncoding?: ReturnType<Config['getDefaultFileEncoding']>;
  shellDefaultTimeoutMs?: number;
  shellHeartbeatIntervalMs?: number;
  maxBufferedOutputBytes?: number;
}

export type ExecutionWorkerMessage =
  | { id: string; request: ExecutionWorkerRequest }
  | { cancel: string };

export type ExecutionWorkerReply =
  | { id: string; result: unknown }
  | { id: string; error: string }
  | { id: string; update: ToolResultDisplay };
