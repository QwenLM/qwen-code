/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  ShellTerminationError,
  type ProcessExecutionTiming,
} from '../utils/ShellCommand.js';
import {
  drainPendingKillBackstops,
  trackKillBackstop,
} from '../utils/process-utils.js';
import type { ShellType } from '../utils/shell/shellProvider.js';
import { randomUUID } from 'node:crypto';
import { runLogger } from '../utils/runLogger.js';
import {
  evictTaskOutput,
  MAX_TASK_OUTPUT_BYTES_DISPLAY,
} from '../utils/task/diskOutput.js';
import {
  interpretBackgroundBashExitOne,
  isPosixBackgroundShell,
} from '../tools/shell-exit-status.js';
import { sanitizeOutput } from '../utils/textUtils.js';
import {
  enqueuePendingNotification,
  removeByFilter,
} from './messageQueueManager.js';
import {
  BACKGROUND_BASH_DEADLINE_NOTE,
  buildTaskNotificationXml,
  buildCompletionSummary,
  buildMonitorCompletionSummary,
  type TaskNotificationStatus,
} from './taskNotification.js';
import {
  createTaskNotificationEvent,
  createTaskUpdatedEvent,
  enqueueSubagentSdkEvent,
} from '../agents/subagent-sdk-events.js';

export type ExecutionMethod = 'child_process' | 'websocket' | 'none';

export interface ExecutionResult {
  processTiming?: ProcessExecutionTiming;
  rawOutput?: Buffer;
  output: string;
  /** Captured stdout when the caller requests stream-preserving execution. */
  stdout?: string;
  /** Captured stderr when the caller requests stream-preserving execution. */
  stderr?: string;
  /** True when a piped Monitor command emitted any stdout bytes before exiting. */
  hasStdout?: boolean;
  exitCode: number | null;
  signal: number | null;
  error: Error | null;
  aborted: boolean;
  /** The process tree could not be confirmed stopped, even if its leader exited. */
  terminationError?: string;
  timedOut?: boolean;
  timeoutMs?: number;
  /** The command was terminated after its task output file exceeded the hard cap. */
  outputLimitExceeded?: boolean;
  pid: number | undefined;
  executionMethod: ExecutionMethod;
  /** Stable UUID used to correlate telemetry across one execution lifecycle. */
  telemetryExecutionId?: string;
  backgrounded?: boolean;
  backgroundReason?: BackgroundReason;
  /** Path to the raw .output file when it was too large to read fully into memory. */
  outputFilePath?: string;
  /** Size in bytes of the raw .output file. */
  outputFileSize?: number;
}

/**
 * Why a foreground execution was detached into the background.
 * - `user`: the user explicitly pressed the background shortcut.
 * - `model`: the model requested background execution via tool parameters.
 * - `timeout`: foreground execution hit its timeout and was preserved.
 * - `auto`: the system proactively detached execution for policy or budget reasons.
 */
export type BackgroundReason = 'user' | 'model' | 'timeout' | 'auto';

export interface ExecutionHandle {
  pid: number | undefined;
  result: Promise<ExecutionResult>;
}

export type ExecutionOutputEvent =
  | {
      type: 'data';
      chunk: string;
      /** Total line count (estimated for large files). */
      totalLines?: number;
      /** Total byte count of all output so far. */
      totalBytes?: number;
      /** True when `chunk` is a full output snapshot instead of an incremental delta. */
      isSnapshot?: boolean;
    }
  | {
      type: 'exit';
      exitCode: number | null;
      signal: number | null;
    };

export interface ExecutionCompletionOptions {
  exitCode?: number | null;
  signal?: number | null;
  error?: Error | null;
  aborted?: boolean;
}

/** Flush buffered Monitor output, returning the last batch for a natural shell exit. */
export type FinishMonitor = (attachToStatus: boolean) => string | undefined;

export interface ExternalExecutionRegistration {
  finishMonitor?: FinishMonitor;
  shellType?: ShellType;
  executionMethod: ExecutionMethod;
  /** Stable task identifier exposed to model tools and SDK consumers. */
  taskId?: string;
  /** Session that owns the execution. */
  sessionId?: string;
  /** Subagent that created the execution. Undefined for the main session. */
  ownerAgentId?: string;
  /** Distinguishes ordinary background Bash from Monitor. */
  taskKind?: 'bash' | 'monitor';
  /** Tool call that launched the execution. */
  toolUseId?: string;
  /** Per-turn identity snapshot captured when the execution was created. */
  customContext?: Readonly<Record<string, string>>;
  /** Makes this execution eligible for SDK foreground-to-background control. */
  backgroundControlType?: 'local_bash' | 'local_agent';
  /** Human-readable label for the background task UI (e.g. the command string). */
  label?: string;
  /** Original shell command for local Bash and Monitor tasks. */
  command?: string;
  /** Output file path for the background task (used in XML notification). */
  outputPath?: string;
  /** Epoch timestamp (ms) when a background Bash execution reaches its time limit. */
  deadlineAt?: number;
  initialOutput?: string;
  getBackgroundOutput?: () => string;
  getSubscriptionSnapshot?: () => string | undefined;
  writeInput?: (input: string) => void;
  /** Transition the underlying execution before releasing the foreground caller. */
  background?: (taskId?: string) => boolean;
  kill?: (reason?: string) => void | Promise<void>;
  isActive?: () => boolean;
  formatInjection?: FormatInjectionFn;
  completionBehavior?: CompletionBehavior;
  descendantsExited?: Promise<boolean>;
}

export interface ExecutionTaskMetadata {
  finishMonitor?: FinishMonitor;
  shellType?: ShellType;
  taskId?: string;
  sessionId?: string;
  ownerAgentId?: string;
  taskKind?: 'bash' | 'monitor';
  toolUseId?: string;
  /** Per-turn identity snapshot captured when the execution was created. */
  customContext?: Readonly<Record<string, string>>;
  /** Makes this execution eligible for SDK foreground-to-background control. */
  backgroundControlType?: 'local_bash' | 'local_agent';
  outputPath?: string;
  deadlineAt?: number;
}

/**
 * Callback that an execution creator provides to control how its output
 * is formatted when reinjected into the model conversation after backgrounding.
 * Return `null` to skip injection entirely.
 */
export type FormatInjectionFn = (
  output: string,
  error: Error | null,
) => string | null;

/**
 * Controls what happens when a backgrounded execution completes:
 * - `'inject'`  — full formatted output is injected into the conversation; task auto-dismisses from UI.
 * - `'notify'`  — a short pointer (e.g. "output saved to /tmp/...") is injected; task auto-dismisses from UI.
 * - `'silent'`  — nothing is injected; task stays in the UI until manually dismissed.
 *
 * Background shell commands always use `'notify'` (unconditional).
 * The `'silent'` option is reserved for internal tasks (e.g. skill extraction) that
 * should not trigger agent responses.
 *
 * The distinction between `inject` and `notify` is semantic for now (both inject + dismiss),
 * but enables the system to treat them differently in the future (e.g. LLM-decided injection).
 */
export type CompletionBehavior = 'inject' | 'notify' | 'silent';

interface ManagedExecutionBase {
  finishMonitor?: FinishMonitor;
  backgroundReason?: BackgroundReason;
  shellType?: ShellType;
  startedAt: number;
  telemetryExecutionId: string;
  executionMethod: ExecutionMethod;
  taskId?: string;
  sessionId?: string;
  ownerAgentId?: string;
  taskKind?: 'bash' | 'monitor';
  toolUseId?: string;
  /** Per-turn identity snapshot captured when the execution was created. */
  customContext?: Readonly<Record<string, string>>;
  backgroundControlType?: 'local_bash' | 'local_agent';
  label?: string;
  command?: string;
  output: string;
  backgrounded?: boolean;
  /** Present while a stop is in flight, including when the process exit settles first. */
  killReason?: string;
  /** True when the print-mode wait ceiling initiated termination of this execution. */
  printWaitCeilingReached?: boolean;
  stopToolUseId?: string;
  shellStopNotice?: 'owner';
  /** Atomic dedup flag — once set, no duplicate notification is enqueued. */
  notified?: boolean;
  /** Output file path for the background task (used in XML notification). */
  outputPath?: string;
  deadlineAt?: number;
  formatInjection?: FormatInjectionFn;
  completionBehavior?: CompletionBehavior;
  getBackgroundOutput?: () => string;
  getSubscriptionSnapshot?: () => string | undefined;
}

/**
 * Payload emitted when an execution is moved to the background.
 */
export interface BackgroundStartInfo {
  shellType?: ShellType;
  executionId: number;
  telemetryExecutionId: string;
  executionMethod: ExecutionMethod;
  taskId?: string;
  sessionId?: string;
  ownerAgentId?: string;
  taskKind?: 'bash' | 'monitor';
  toolUseId?: string;
  /** Per-turn identity snapshot captured when the execution was created. */
  customContext?: Readonly<Record<string, string>>;
  outputPath?: string;
  deadlineAt?: number;
  command?: string;
  label: string;
  output: string;
  reason?: BackgroundReason;
  completionBehavior: CompletionBehavior;
}

export type BackgroundStartListener = (info: BackgroundStartInfo) => void;

/**
 * Payload emitted when a previously-backgrounded execution settles.
 */
export interface BackgroundCompletionInfo {
  status: 'completed' | 'failed' | 'killed';
  shellType?: ShellType;
  taskKind?: 'bash' | 'monitor';
  backgroundReason?: BackgroundReason;
  processTiming?: ProcessExecutionTiming;
  aborted: boolean;
  terminationError?: string;
  timedOut?: boolean;
  executionId: number;
  telemetryExecutionId: string;
  executionMethod: ExecutionMethod;
  taskId?: string;
  sessionId?: string;
  toolUseId?: string;
  command?: string;
  startedAt: number;
  exitCode: number | null;
  signal: number | null;
  output: string;
  error: Error | null;
  /** Pre-formatted injection text from the execution creator, or `null` if skipped. */
  injectionText: string | null;
  completionBehavior: CompletionBehavior;
}

export type BackgroundCompletionListener = (
  info: BackgroundCompletionInfo,
) => void;

interface VirtualExecutionState extends ManagedExecutionBase {
  kind: 'virtual';
  onKill?: (reason?: string) => void | Promise<void>;
}

interface ExternalExecutionState extends ManagedExecutionBase {
  kind: 'external';
  writeInput?: (input: string) => void;
  background?: (taskId?: string) => boolean;
  kill?: (reason?: string) => void | Promise<void>;
  isActive?: () => boolean;
  descendantsExited?: Promise<boolean>;
}

type ManagedExecutionState = VirtualExecutionState | ExternalExecutionState;

/** Resolve the effective completion behavior for a managed execution. */
function resolveCompletionBehavior(
  execution: ManagedExecutionBase,
): CompletionBehavior {
  return (
    execution.completionBehavior ??
    (execution.formatInjection ? 'inject' : 'notify')
  );
}

const NON_PROCESS_EXECUTION_ID_START = 2_000_000_000;

/**
 * 停止原因白名单：这些停止语义本身不需要再发一条终态 `<task-notification>`
 * 唤醒模型（例如用户手动停止，或 Monitor 已经发过结构化到期/过载通知）。
 */
const SUPPRESSED_TERMINAL_NOTIFICATION_KILL_REASONS = new Set<string>([
  'user_shell_stop',
  'monitor_timeout',
  'monitor_overload',
  'task_stop',
]);

/**
 * Central owner for execution backgrounding lifecycle across shell and tools.
 */
export class ExecutionLifecycleService {
  private static readonly EXIT_INFO_TTL_MS = 5 * 60 * 1000;
  private static nextExecutionId = NON_PROCESS_EXECUTION_ID_START;

  private static activeExecutions = new Map<number, ManagedExecutionState>();
  private static activeResolvers = new Map<
    number,
    (result: ExecutionResult) => void
  >();
  private static activeListeners = new Map<
    number,
    Set<(event: ExecutionOutputEvent) => void>
  >();
  private static pendingKills = new Map<string, Promise<void>>();
  private static exitedExecutionInfo = new Map<
    number,
    {
      telemetryExecutionId: string;
      sessionId?: string;
      exitCode: number;
      signal?: number;
      killReason?: string;
    }
  >();
  private static backgroundCompletionListeners =
    new Set<BackgroundCompletionListener>();

  private static foregroundBashListeners = new Set<BackgroundStartListener>();

  static onForegroundBash(listener: BackgroundStartListener): () => void {
    this.foregroundBashListeners.add(listener);
    return () => this.foregroundBashListeners.delete(listener);
  }

  private static backgroundStartListeners = new Set<BackgroundStartListener>();

  /**
   * Registers a listener that fires when any execution is moved to the background.
   * This is the hook for the UI to automatically discover backgrounded executions.
   */
  static onBackground(listener: BackgroundStartListener): void {
    this.backgroundStartListeners.add(listener);
  }

  /**
   * Unregisters a background start listener.
   */
  static offBackground(listener: BackgroundStartListener): void {
    this.backgroundStartListeners.delete(listener);
  }

  /**
   * Registers a listener that fires when a previously-backgrounded
   * execution settles (completes or errors).
   */
  static onBackgroundComplete(listener: BackgroundCompletionListener): void {
    this.backgroundCompletionListeners.add(listener);
  }

  /**
   * Unregisters a background completion listener.
   */
  static offBackgroundComplete(listener: BackgroundCompletionListener): void {
    this.backgroundCompletionListeners.delete(listener);
  }

  /** Returns the telemetry UUID for an active execution. */
  static getTelemetryExecutionId(executionId: number): string | undefined {
    return this.activeExecutions.get(executionId)?.telemetryExecutionId;
  }

  private static storeExitInfo(
    executionId: number,
    telemetryExecutionId: string,
    exitCode: number,
    signal?: number,
    killReason?: string,
    sessionId?: string,
  ): void {
    const exit = {
      telemetryExecutionId,
      sessionId,
      exitCode,
      signal,
      killReason,
    };
    this.exitedExecutionInfo.set(executionId, exit);
    setTimeout(() => {
      if (this.exitedExecutionInfo.get(executionId) === exit) {
        this.exitedExecutionInfo.delete(executionId);
      }
    }, this.EXIT_INFO_TTL_MS).unref();
  }

  private static allocateExecutionId(): number {
    let executionId = ++this.nextExecutionId;
    while (this.activeExecutions.has(executionId)) {
      executionId = ++this.nextExecutionId;
    }
    return executionId;
  }

  private static createPendingResult(
    executionId: number,
  ): Promise<ExecutionResult> {
    return new Promise<ExecutionResult>((resolve) => {
      this.activeResolvers.set(executionId, resolve);
    });
  }

  private static createAbortedResult(
    executionId: number,
    execution: ManagedExecutionState,
  ): ExecutionResult {
    const output = execution.getBackgroundOutput?.() ?? execution.output;
    return {
      rawOutput: Buffer.from(output, 'utf8'),
      output,
      exitCode: 130,
      signal: null,
      error: new Error('Operation cancelled by user.'),
      aborted: true,
      pid: executionId,
      executionMethod: execution.executionMethod,
      telemetryExecutionId: execution.telemetryExecutionId,
    };
  }

  /**
   * Resets lifecycle state for isolated unit tests.
   */
  static resetForTest(): void {
    this.activeExecutions.clear();
    this.activeResolvers.clear();
    this.activeListeners.clear();
    this.pendingKills.clear();
    this.exitedExecutionInfo.clear();
    this.backgroundCompletionListeners.clear();
    this.backgroundStartListeners.clear();
    this.foregroundBashListeners.clear();
    this.nextExecutionId = NON_PROCESS_EXECUTION_ID_START;
  }

  /** An exited child may still own its lifecycle slot while its output is flushing. */
  static attachShellExecution(pid: number, registration: ExternalExecutionRegistration): ExecutionHandle {
    const occupied = this.activeExecutions.has(pid) || this.activeResolvers.has(pid);
    const id = occupied ? this.allocateExecutionId() : pid;
    return this.attachExecution(id, registration);
  }

  static attachExecution(
    executionId: number,
    registration: ExternalExecutionRegistration,
  ): ExecutionHandle {
    if (
      this.activeExecutions.has(executionId) ||
      this.activeResolvers.has(executionId)
    ) {
      throw new Error(`Execution ${executionId} is already attached.`);
    }
    this.exitedExecutionInfo.delete(executionId);

    runLogger.debug(
      `[Lifecycle] attachExecution: id=${executionId}, method=${registration.executionMethod}, ` +
        `completionBehavior=${registration.completionBehavior}`,
    );

    this.activeExecutions.set(executionId, {
      startedAt: Date.now(),
      telemetryExecutionId: randomUUID(),
      executionMethod: registration.executionMethod,
      taskId: registration.taskId,
      sessionId: registration.sessionId,
      ownerAgentId: registration.ownerAgentId,
      finishMonitor: registration.finishMonitor,
      taskKind: registration.taskKind,
      shellType: registration.shellType,
      toolUseId: registration.toolUseId,
      customContext: registration.customContext,
      backgroundControlType: registration.backgroundControlType,
      label: registration.label,
      command: registration.command,
      output: registration.initialOutput ?? '',
      kind: 'external',
      outputPath: registration.outputPath,
      deadlineAt: registration.deadlineAt,
      getBackgroundOutput: registration.getBackgroundOutput,
      getSubscriptionSnapshot: registration.getSubscriptionSnapshot,
      writeInput: registration.writeInput,
      background: registration.background,
      kill: registration.kill,
      isActive: registration.isActive,
      formatInjection: registration.formatInjection,
      completionBehavior: registration.completionBehavior,
      descendantsExited: registration.descendantsExited,
    });

    return {
      pid: executionId,
      result: this.createPendingResult(executionId),
    };
  }

  static createExecution(
    initialOutput = '',
    onKill?: (reason?: string) => void | Promise<void>,
    executionMethod: ExecutionMethod = 'none',
    formatInjection?: FormatInjectionFn,
    label?: string,
    completionBehavior?: CompletionBehavior,
    metadata?: ExecutionTaskMetadata,
  ): ExecutionHandle {
    const executionId = this.allocateExecutionId();

    this.activeExecutions.set(executionId, {
      startedAt: Date.now(),
      telemetryExecutionId: randomUUID(),
      executionMethod,
      taskId: metadata?.taskId,
      sessionId: metadata?.sessionId,
      ownerAgentId: metadata?.ownerAgentId,
      finishMonitor: metadata?.finishMonitor,
      taskKind: metadata?.taskKind,
      shellType: metadata?.shellType,
      toolUseId: metadata?.toolUseId,
      customContext: metadata?.customContext,
      backgroundControlType: metadata?.backgroundControlType,
      outputPath: metadata?.outputPath,
      deadlineAt: metadata?.deadlineAt,
      label,
      output: initialOutput,
      kind: 'virtual',
      onKill,
      formatInjection,
      completionBehavior,
      getBackgroundOutput: () => {
        const state = this.activeExecutions.get(executionId);
        return state?.output ?? initialOutput;
      },
      getSubscriptionSnapshot: () => {
        const state = this.activeExecutions.get(executionId);
        return state?.output ?? initialOutput;
      },
    });

    return {
      pid: executionId,
      result: this.createPendingResult(executionId),
    };
  }

  static hasActiveNotifiableExecutions(): boolean {
    for (const execution of this.activeExecutions.values()) {
      if (resolveCompletionBehavior(execution) !== 'silent') {
        return true;
      }
    }
    return false;
  }

  static appendOutput(executionId: number, chunk: string): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution || chunk.length === 0) {
      return;
    }

    execution.output += chunk;
    this.emitEvent(executionId, { type: 'data', chunk });
  }

  static setTaskMetadata(
    executionId: number,
    metadata: ExecutionTaskMetadata,
  ): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution) return;
    Object.assign(execution, metadata);
  }

  static emitEvent(executionId: number, event: ExecutionOutputEvent): void {
    const listeners = this.activeListeners.get(executionId);
    if (listeners) {
      listeners.forEach((listener) => listener(event));
    }
  }

  private static resolvePending(
    executionId: number,
    result: ExecutionResult,
  ): void {
    const resolve = this.activeResolvers.get(executionId);
    if (!resolve) {
      return;
    }

    resolve(result);
    this.activeResolvers.delete(executionId);
  }

  private static enqueueBackgroundNotification(
    fallbackTaskId: number | string,
    execution: Pick<
      ManagedExecutionBase,
      | 'taskId'
      | 'outputPath'
      | 'toolUseId'
      | 'taskKind'
      | 'executionMethod'
      | 'shellType'
      | 'sessionId'
      | 'ownerAgentId'
      | 'customContext'
    >,
    summary: string,
    status?: TaskNotificationStatus,
    note?: string,
    event?: string,
  ): void {
    const taskType =
      execution.taskKind === 'monitor'
        ? execution.executionMethod === 'websocket'
          ? ('monitor_ws' as const)
          : ('monitor' as const)
        : isPosixBackgroundShell(execution.taskKind, execution.shellType)
          ? ('local_bash' as const)
          : undefined;
    enqueuePendingNotification({
      prompt: buildTaskNotificationXml({
        taskId: execution.taskId ?? fallbackTaskId,
        outputPath: execution.outputPath ?? '',
        status,
        summary,
        note,
        event,
        toolUseId: execution.toolUseId,
      }),
      commandMode: 'task-notification',
      ...(taskType !== undefined
        ? {
            origin: {
              kind: 'task-notification' as const,
              taskType,
              ...(taskType === 'local_bash' &&
                status &&
                execution.sessionId &&
                execution.taskId && { producer: 'session-task' as const }),
            },
          }
        : {}),
      priority: status && !execution.taskKind ? 'later' : 'next',
      sessionId: execution.sessionId,
      targetAgentId: execution.ownerAgentId,
      ...(execution.customContext !== undefined
        ? { customContext: execution.customContext }
        : {}),
    });
  }

  static notifyBackgroundTimeoutStopFailed(
    executionId: number,
    timeoutMs: number,
  ): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution?.backgrounded || resolveCompletionBehavior(execution) === 'silent') {
      return;
    }
    const description = execution.label ?? `PID ${executionId}`;
    this.enqueueBackgroundNotification(
      executionId,
      execution,
      `Background command "${description}" timed out after ${timeoutMs} ms. The stop attempt failed. The task may still be running and is available to TaskStop.`,
    );
  }

  private static settleExecution(
    executionId: number,
    result: ExecutionResult,
  ): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      runLogger.debug(
        `[Lifecycle] settleExecution: id=${executionId} — no active execution found, skipping`,
      );
      return;
    }

    runLogger.debug(
      `[Lifecycle] settleExecution: id=${executionId}, backgrounded=${execution.backgrounded}, ` +
        `aborted=${result.aborted}, completionBehavior=${execution.completionBehavior}, ` +
        `notified=${execution.notified}, exitCode=${result.exitCode}`,
    );

    const isBash = isPosixBackgroundShell(
      execution.taskKind,
      execution.shellType,
    );
    const bashDeadline =
      (result.timedOut === true || execution.printWaitCeilingReached === true) &&
      isBash;
    const exitNote =
      isBash && execution.command && result.exitCode === 1
        ? interpretBackgroundBashExitOne(execution.command, result.signal)
        : undefined;
    const unconfirmedStopError =
      result.terminationError ??
      (result.error instanceof ShellTerminationError
        ? result.error.message
        : undefined);
    const wasStopped =
      bashDeadline ||
      result.aborted === true ||
      Boolean(result.signal) ||
      (execution.killReason !== undefined &&
        unconfirmedStopError !== undefined);
    if (wasStopped && unconfirmedStopError !== undefined) {
      runLogger.warn(
        `[Lifecycle] execution settled as stopped with unconfirmed descendant cleanup: id=${executionId}, reason=${execution.killReason ?? 'signal'}, error=${unconfirmedStopError}`,
      );
    }
    const effectiveTerminationError = wasStopped
      ? undefined
      : result.terminationError;
    const status: BackgroundCompletionInfo['status'] =
      effectiveTerminationError !== undefined ||
      (!wasStopped && result.error instanceof ShellTerminationError) ||
      (result.timedOut && !bashDeadline)
        ? 'failed'
        : wasStopped
          ? 'killed'
          : result.error ||
              (result.exitCode !== null && result.exitCode !== 0 && !exitNote)
            ? 'failed'
            : 'completed';
    const stoppedMonitor =
      execution.taskKind === 'monitor' &&
      status === 'killed' &&
      result.aborted &&
      !result.outputLimitExceeded;
    const finalEvent = execution.finishMonitor?.(!stoppedMonitor);
    result.telemetryExecutionId ??= execution.telemetryExecutionId;

    if (
      isBash &&
      !execution.backgrounded &&
      execution.backgroundControlType === 'local_bash' &&
      execution.sessionId &&
      execution.taskId
    ) {
      enqueueSubagentSdkEvent(
        execution.sessionId,
        createTaskNotificationEvent({
          sessionId: execution.sessionId,
          taskId: execution.taskId,
          toolUseId: execution.toolUseId,
          status: status === 'killed' ? 'stopped' : status,
          outputFile: '',
          summary: execution.label ?? '',
        }),
      );
      if (
        execution.shellStopNotice === 'owner' &&
        status === 'killed' &&
        result.aborted
      ) {
        this.enqueueExplicitOwnerShellStop(executionId, execution);
      }
    }

    if (
      execution.kind === 'external' &&
      execution.descendantsExited &&
      !execution.killReason &&
      !result.aborted &&
      !result.timedOut &&
      !result.outputLimitExceeded &&
      resolveCompletionBehavior(execution) !== 'silent'
    ) {
      // Descendants have no registered session task. The queued notice must
      // produce its own SDK event, independently of the shell's completion.
      const noticeId = `bash-descendants-${execution.telemetryExecutionId}`;
      const route = {
        taskKind: execution.taskKind,
        executionMethod: execution.executionMethod,
        shellType: execution.shellType,
        sessionId: execution.sessionId,
        ownerAgentId: execution.ownerAgentId,
        toolUseId: execution.toolUseId,
        customContext: execution.customContext,
      };
      void execution.descendantsExited
        .then((exited) => {
          if (exited) {
            this.enqueueBackgroundNotification(
              noticeId,
              route,
              'Processes that outlived this Bash command appear to have exited. Their exit status is unavailable.',
              'stopped',
            );
          }
        })
        .catch((err: unknown) => {
          runLogger.warn('Could not deliver Bash descendant exit notification', err);
        });
    }

    // Fire background completion listeners if this was a backgrounded execution.
    if (
      execution.backgrounded &&
      (!result.aborted || execution.taskKind !== undefined || result.terminationError !== undefined)
    ) {
      const behavior = resolveCompletionBehavior(execution);

      runLogger.debug(
        `[Lifecycle] settleExecution: id=${executionId}, resolved behavior=${behavior}`,
      );
      const rawInjection =
        behavior !== 'silent' && execution.formatInjection
          ? execution.formatInjection(result.output, result.error)
          : null;

      const injectionText = rawInjection ? sanitizeOutput(rawInjection) : null;

      // Enqueue XML notification via messageQueueManager.
      // Atomic dedup: only enqueue once per execution.
      if (!execution.notified && behavior !== 'silent') {
        execution.notified = true;

        const description = execution.label ?? `PID ${executionId}`;
        let summary: string;
        if (bashDeadline && status === 'killed') {
          summary = `Background command "${description}" was stopped after reaching its background time limit`;
        } else if (result.timedOut) {
          const timeLimit =
            result.timeoutMs !== undefined ? ` after ${result.timeoutMs} ms` : '';
          const outcome =
            result.error instanceof ShellTerminationError
              ? 'Process tree termination could not be confirmed.'
              : 'The command was stopped.';
          summary = `Background command "${description}" timed out${timeLimit}. ${outcome}`;
        } else if (effectiveTerminationError !== undefined) {
          summary = `Could not confirm termination of background command "${description}": ${effectiveTerminationError}`;
        } else if (result.outputLimitExceeded) {
          summary = `Background command "${description}" was stopped: output file exceeded ${MAX_TASK_OUTPUT_BYTES_DISPLAY}`;
        } else {
          summary =
            execution.taskKind === 'monitor'
              ? buildMonitorCompletionSummary(
                  description,
                  status,
                  result.exitCode ?? undefined,
                  result.hasStdout !== undefined
                    ? result.hasStdout || finalEvent !== undefined
                    : undefined,
                )
              : buildCompletionSummary(
                  description,
                  status,
                  result.exitCode ?? undefined,
                  exitNote,
                );
        }
        const outputPath = execution.outputPath ?? '';

        if (execution.sessionId && execution.taskId) {
          enqueueSubagentSdkEvent(
            execution.sessionId,
            createTaskUpdatedEvent({
              sessionId: execution.sessionId,
              taskId: execution.taskId,
              status,
              endTime: Date.now(),
            }),
            execution.stopToolUseId,
          );
        }

        const stoppedByCaller =
          (execution.killReason === 'user_shell_stop' ||
            (isBash && execution.killReason === 'subagent_exit')) &&
          status === 'killed' &&
          result.aborted &&
          !result.timedOut &&
          !result.outputLimitExceeded;
        if (
          (isBash || stoppedMonitor) &&
          execution.sessionId &&
          execution.taskId
        ) {
          enqueueSubagentSdkEvent(
            execution.sessionId,
            createTaskNotificationEvent({
              sessionId: execution.sessionId,
              taskId: execution.taskId,
              toolUseId: execution.toolUseId,
              status: status === 'killed' ? 'stopped' : status,
              outputFile: outputPath,
              summary:
                stoppedByCaller || stoppedMonitor ? description : summary,
            }),
            execution.stopToolUseId,
          );
        }

        const suppressTerminalNotification =
          stoppedByCaller ||
          stoppedMonitor ||
          (execution.killReason !== undefined &&
            SUPPRESSED_TERMINAL_NOTIFICATION_KILL_REASONS.has(
              execution.killReason,
            ) &&
            status === 'killed' &&
            result.aborted &&
            !result.timedOut &&
            !result.outputLimitExceeded);
        if (stoppedByCaller && execution.shellStopNotice === 'owner') {
          this.enqueueExplicitOwnerShellStop(executionId, execution);
        } else if (!suppressTerminalNotification) {
          this.enqueueBackgroundNotification(
            executionId,
            execution,
            summary,
            status,
            bashDeadline && status === 'killed'
              ? BACKGROUND_BASH_DEADLINE_NOTE
              : undefined,
            finalEvent,
          );
          runLogger.debug(
            `[Lifecycle] enqueued task-notification: id=${executionId}, status=${status}`,
          );
        }

        // Release the in-memory output after the task settles.
        if (outputPath) {
          const taskId = path.basename(outputPath, '.output');
          if (taskId) {
            evictTaskOutput(taskId).catch((err) => {
              runLogger.debug(`[Lifecycle] evictTaskOutput failed: ${err}`);
            });
          }
        }
      }

      const info: BackgroundCompletionInfo = {
        status,
        shellType: execution.shellType,
        taskKind: execution.taskKind,
        backgroundReason: execution.backgroundReason,
        processTiming: result.processTiming,
        aborted: result.aborted,
        ...(effectiveTerminationError !== undefined && {
          terminationError: effectiveTerminationError,
        }),
        ...(result.timedOut ? { timedOut: true } : {}),
        executionId,
        telemetryExecutionId: execution.telemetryExecutionId,
        executionMethod: execution.executionMethod,
        taskId: execution.taskId,
        sessionId: execution.sessionId,
        toolUseId: execution.toolUseId,
        command: execution.command,
        startedAt: execution.startedAt,
        exitCode: result.exitCode,
        signal: result.signal,
        output: result.output,
        error: result.error,
        injectionText,
        completionBehavior: behavior,
      };

      for (const listener of this.backgroundCompletionListeners) {
        try {
          listener(info);
        } catch (error) {
          runLogger.warn(`Background completion listener failed: ${error}`);
        }
      }
    }

    this.resolvePending(executionId, result);
    this.emitEvent(executionId, {
      type: 'exit',
      exitCode: result.exitCode,
      signal: result.signal,
    });

    this.activeListeners.delete(executionId);
    this.activeExecutions.delete(executionId);
    this.storeExitInfo(
      executionId,
      execution.telemetryExecutionId,
      result.exitCode ?? 0,
      result.signal ?? undefined,
      execution.killReason,
      execution.sessionId,
    );
  }

  static completeExecution(
    executionId: number,
    options?: ExecutionCompletionOptions,
  ): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      return;
    }

    const {
      error = null,
      aborted = false,
      exitCode = error ? 1 : 0,
      signal = null,
    } = options ?? {};

    const output = execution.getBackgroundOutput?.() ?? execution.output;

    this.settleExecution(executionId, {
      rawOutput: Buffer.from(output, 'utf8'),
      output,
      exitCode,
      signal,
      error,
      aborted,
      pid: executionId,
      executionMethod: execution.executionMethod,
    });
  }

  static completeWithResult(
    executionId: number,
    result: ExecutionResult,
  ): void {
    runLogger.debug(
      `[Lifecycle] completeWithResult: id=${executionId}, exitCode=${result.exitCode}, aborted=${result.aborted}`,
    );
    this.settleExecution(executionId, result);
  }

  static background(
    executionId: number,
    reason?: BackgroundReason,
  ): BackgroundStartInfo | undefined {
    runLogger.debug(`[Lifecycle] background: id=${executionId}`);
    const resolve = this.activeResolvers.get(executionId);
    if (!resolve) {
      return undefined;
    }

    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      return undefined;
    }

    if (
      execution.kind === 'external' &&
      execution.background?.(execution.taskId) === false
    ) {
      return undefined;
    }

    const output = execution.getBackgroundOutput?.() ?? execution.output;

    resolve({
      rawOutput: Buffer.from(''),
      output,
      exitCode: null,
      signal: null,
      error: null,
      aborted: false,
      pid: executionId,
      executionMethod: execution.executionMethod,
      telemetryExecutionId: execution.telemetryExecutionId,
      backgrounded: true,
      backgroundReason: reason,
    });

    this.activeResolvers.delete(executionId);
    execution.backgrounded = true;
    execution.backgroundReason = reason;

    const info = this.taskRegistrationInfo(executionId, execution, output, reason);
    for (const listener of this.backgroundStartListeners) {
      listener(info);
    }
    return info;
  }

  static registerForegroundBash(executionId: number): void {
    const execution = this.activeExecutions.get(executionId);
    if (!execution || execution.backgrounded || execution.backgroundControlType)
      return;
    execution.backgroundControlType = 'local_bash';
    const info = this.taskRegistrationInfo(
      executionId,
      execution,
      execution.getBackgroundOutput?.() ?? execution.output,
    );
    for (const listener of this.foregroundBashListeners) listener(info);
  }

  private static taskRegistrationInfo(
    executionId: number,
    execution: ManagedExecutionState,
    output: string,
    reason?: BackgroundReason,
  ): BackgroundStartInfo {
    return {
      executionId,
      telemetryExecutionId: execution.telemetryExecutionId,
      executionMethod: execution.executionMethod,
      taskId: execution.taskId,
      sessionId: execution.sessionId,
      ownerAgentId: execution.ownerAgentId,
      taskKind: execution.taskKind,
      shellType: execution.shellType,
      toolUseId: execution.toolUseId,
      customContext: execution.customContext,
      outputPath: execution.outputPath,
      deadlineAt: execution.deadlineAt,
      command: execution.command,
      label:
        execution.label ?? `${execution.executionMethod} (ID: ${executionId})`,
      output,
      reason,
      completionBehavior: resolveCompletionBehavior(execution),
    };
  }

  private static enqueueExplicitOwnerShellStop(
    executionId: number,
    execution: ManagedExecutionState,
  ): void {
    enqueuePendingNotification({
      prompt: buildTaskNotificationXml({
        taskId: execution.taskId ?? executionId,
        toolUseId: execution.toolUseId,
        outputPath: '',
        status: 'stopped',
        summary: `Task "${execution.label ?? `PID ${executionId}`}" was stopped by main session`,
      }),
      commandMode: 'task-notification',
      origin: {
        kind: 'task-notification',
        taskType: 'local_bash',
      },
      priority: 'next',
      sessionId: execution.sessionId,
      targetAgentId: execution.ownerAgentId,
      customContext: execution.customContext,
    });
  }

  /**
   * Background eligible foreground executions for one session. When a tool
   * use ID is provided, only the execution created by that tool call is
   * targeted. Returns true when at least one execution transitioned.
   */
  static backgroundTasks(options: {
    sessionId?: string;
    toolUseId?: string;
    reason?: BackgroundReason;
  }): boolean {
    let backgrounded = false;
    for (const [executionId, execution] of [
      ...this.activeExecutions.entries(),
    ]) {
      if (execution.backgrounded) continue;
      if (execution.backgroundControlType === undefined) continue;
      if (
        options.sessionId !== undefined &&
        execution.sessionId !== options.sessionId
      ) {
        continue;
      }
      if (
        options.toolUseId !== undefined &&
        execution.toolUseId !== options.toolUseId
      ) {
        continue;
      }
      if (this.background(executionId, options.reason ?? 'user')) {
        backgrounded = true;
      }
    }
    return backgrounded;
  }

  static subscribe(
    executionId: number,
    listener: (event: ExecutionOutputEvent) => void,
  ): () => void {
    if (!this.activeListeners.has(executionId)) {
      this.activeListeners.set(executionId, new Set());
    }
    this.activeListeners.get(executionId)?.add(listener);

    const execution = this.activeExecutions.get(executionId);
    if (execution) {
      const snapshot =
        execution.getSubscriptionSnapshot?.() ??
        (execution.output.length > 0 ? execution.output : undefined);
      if (snapshot && (typeof snapshot !== 'string' || snapshot.length > 0)) {
        listener({ type: 'data', chunk: snapshot, isSnapshot: true });
      }
    }

    return () => {
      this.activeListeners.get(executionId)?.delete(listener);
      if (this.activeListeners.get(executionId)?.size === 0) {
        this.activeListeners.delete(executionId);
      }
    };
  }

  static onExit(
    executionId: number,
    callback: (exitCode: number, signal?: number) => void,
  ): () => void {
    if (this.activeExecutions.has(executionId)) {
      const listener = (event: ExecutionOutputEvent) => {
        if (event.type === 'exit') {
          callback(event.exitCode ?? 0, event.signal ?? undefined);
          unsubscribe();
        }
      };
      const unsubscribe = this.subscribe(executionId, listener);
      return unsubscribe;
    }

    const exitedInfo = this.exitedExecutionInfo.get(executionId);
    if (exitedInfo) {
      callback(exitedInfo.exitCode, exitedInfo.signal);
    }

    return () => {};
  }

  /** External Shell, PTY and Monitor executions still registered for this agent. */
  static shellIdsForAgent(sessionId: string, agentId: string): number[] {
    const ids: number[] = [];
    for (const [id, execution] of this.activeExecutions) {
      if (
        (execution.kind === 'external' || execution.taskKind === 'monitor') &&
        execution.sessionId === sessionId &&
        execution.ownerAgentId === agentId
      ) {
        ids.push(id);
      }
    }
    return ids;
  }

  static backgroundShellIdsForSession(sessionId: string): number[] {
    const ids: number[] = [];
    for (const [id, task] of this.activeExecutions) {
      if (
        task.sessionId === sessionId &&
        task.backgrounded &&
        task.taskKind === 'bash' &&
        (task.kind !== 'external' || !task.isActive || this.isActive(id))
      ) {
        ids.push(id);
      }
    }
    return ids;
  }

  /**
   * 判断该 Monitor 的停止是否需要丢弃尚未刷出的尾部 stdout 残余缓冲，
   * 避免用户手动停止或到期/过载停止后再漏发一次模型唤醒通知。
   */
  static shouldSuppressMonitorFlush(executionId: number): boolean {
    const killReason =
      this.activeExecutions.get(executionId)?.killReason ??
      this.exitedExecutionInfo.get(executionId)?.killReason;
    return (
      killReason !== undefined &&
      SUPPRESSED_TERMINAL_NOTIFICATION_KILL_REASONS.has(killReason)
    );
  }

  /**
   * 判断该执行是否已在停止进行中（含用户手动停止、TaskStop、过载停止）或已退出。
   * 用于防止停止窗口期内到期的 Monitor 定时器重复发送到期通知与二次触发 kill。
   */
  static isStoppingOrExited(executionId: number): boolean {
    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      return this.exitedExecutionInfo.has(executionId);
    }
    return (
      execution.killReason !== undefined ||
      this.pendingKills.has(execution.telemetryExecutionId)
    );
  }

  static stopShellForUser(
    executionId: number,
    toolUseId?: string,
    notice?: ManagedExecutionBase['shellStopNotice'],
  ): Promise<void> {
    const task = this.activeExecutions.get(executionId);
    // An external exit may still be flushing output. Joining it must preserve its cause.
    if (task?.kind === 'external' && task.isActive?.() === false) {
      return this.kill(executionId);
    }
    return this.kill(executionId, 'user_shell_stop', toolUseId, notice);
  }

  static async stopShellsForAgent(
    sessionId: string,
    agentId: string,
    parentToolUseId?: string,
  ): Promise<boolean> {
    const ids = this.shellIdsForAgent(sessionId, agentId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (ids.length === 0) return true;
      const stops = ids.map((id) =>
        this.kill(id, 'subagent_exit', parentToolUseId),
      );
      return await Promise.race([
        Promise.allSettled(stops).then((results) =>
          results.every((r) => r.status === 'fulfilled'),
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => {
            runLogger.warn('[Lifecycle] timed out stopping subagent shells', {
              sessionId,
              agentId,
            });
            resolve(false);
          }, 10_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      try {
        removeByFilter(
          (command) =>
            command.commandMode === 'task-notification' &&
            command.sessionId === sessionId &&
            command.targetAgentId === agentId,
        );
      } catch (error) {
        runLogger.warn('[Lifecycle] failed to clear subagent notifications', {
          sessionId,
          agentId,
          error: String(error),
        });
      }
    }
  }

  /**
   * Marks an active execution as being stopped due to the non-interactive print
   * background wait ceiling so its completion notice explains why it stopped.
   */
  static notePrintWaitCeiling(executionId: number): void {
    const execution = this.activeExecutions.get(executionId);
    if (execution) {
      execution.printWaitCeilingReached = true;
    }
  }

  /**
   * Immediately settles an active background execution as stopped (`killed`)
   * while running OS process-tree cleanup asynchronously in the background.
   */
  static stopBackgroundExecution(
    executionId: number,
    reason?: string,
    toolUseId?: string,
  ): void {
    runLogger.debug(
      `[Lifecycle] stopBackgroundExecution: id=${executionId}, reason=${reason ?? 'unknown'}`,
    );
    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      return;
    }

    execution.killReason = reason;
    execution.stopToolUseId = toolUseId;
    const identity = execution.telemetryExecutionId;
    if (!this.pendingKills.has(identity)) {
      const killPromise = trackKillBackstop(
        (async () => {
          try {
            if (execution.kind === 'virtual') {
              await execution.onKill?.(reason);
            }

            if (execution.kind === 'external') {
              await execution.kill?.(reason);
            }
          } catch (error) {
            runLogger.warn(
              `[Lifecycle] async stop cleanup failed: id=${executionId}, reason=${reason ?? 'unknown'}, error=${String(error)}`,
            );
          }
        })(),
      );
      this.pendingKills.set(identity, killPromise);
      const removePendingKill = () => {
        this.pendingKills.delete(identity);
      };
      void killPromise.then(removePendingKill, removePendingKill);
    }

    if (this.activeExecutions.get(executionId) === execution) {
      this.completeWithResult(
        executionId,
        this.createAbortedResult(executionId, execution),
      );
    }
  }

  static kill(
    executionId: number,
    reason?: string,
    toolUseId?: string,
    shellStopNotice?: ManagedExecutionBase['shellStopNotice'],
  ): Promise<void> {
    runLogger.debug(
      `[Lifecycle] kill: id=${executionId}, reason=${reason ?? 'unknown'}`,
    );
    const execution = this.activeExecutions.get(executionId);
    // A previous process using this PID may still have a stop callback in flight.
    const identity = execution?.telemetryExecutionId
      ?? this.exitedExecutionInfo.get(executionId)?.telemetryExecutionId;
    const pendingKill = identity && this.pendingKills.get(identity);
    if (pendingKill) {
      return pendingKill;
    }
    if (!execution) {
      return Promise.resolve();
    }

    execution.killReason = reason;
    execution.stopToolUseId = toolUseId;
    execution.shellStopNotice = shellStopNotice;
    const killPromise = (async () => {
      try {
        if (execution.kind === 'virtual') {
          await execution.onKill?.(reason);
        }

        if (execution.kind === 'external') {
          await execution.kill?.(reason);
        }
      } catch (error) {
        runLogger.warn(
          `[Lifecycle] kill callback failed: id=${executionId}, error=${String(error)}`,
        );
        if (execution.kind === 'external') {
          // Keep ownership and the task's running state so a failed OS-level
          // stop can be surfaced to the caller and retried during shutdown.
          execution.killReason = undefined;
          execution.stopToolUseId = undefined;
          execution.shellStopNotice = undefined;
          throw error;
        }
      }

      // The execution may have completed naturally while its asynchronous kill
      // callback was running. Only settle the exact state that initiated this
      // kill, so a reused execution ID cannot be affected.
      if (this.activeExecutions.get(executionId) === execution) {
        this.completeWithResult(
          executionId,
          this.createAbortedResult(executionId, execution),
        );
      }
    })();

    this.pendingKills.set(execution.telemetryExecutionId, killPromise);
    const removePendingKill = () => {
      this.pendingKills.delete(execution.telemetryExecutionId);
    };
    void killPromise.then(removePendingKill, removePendingKill);
    return killPromise;
  }

  /**
   * Terminates every execution still owned by this CLI process and waits for
   * all registered kill callbacks to finish.
   *
   * This intentionally uses the lifecycle registry rather than the task UI
   * registry: foreground executions are attached here immediately, while only
   * background executions are exposed as tasks.
   */
  static async terminateAll(reason = 'session_shutdown'): Promise<void> {
    const executionIds = [...this.activeExecutions.keys()];
    runLogger.debug(
      `[Lifecycle] terminateAll: activeExecutions=${executionIds.length}, pendingKills=${this.pendingKills.size}`,
    );

    const pending = new Set<Promise<void>>(this.pendingKills.values());
    for (const executionId of executionIds) {
      pending.add(this.kill(executionId, reason));
    }
    await Promise.allSettled(pending);
    await drainPendingKillBackstops();
  }

  /**
   * Terminates every active execution and drains in-flight kills scoped strictly
   * to `sessionId`, leaving sibling sessions in multi-session daemon processes untouched.
   */
  static async terminateSession(
    sessionId: string,
    reason = 'session_shutdown',
    timeoutMs = 5_000,
  ): Promise<void> {
    if (!sessionId) {
      return;
    }

    const executionIds: number[] = [];
    const pending = new Set<Promise<void>>();

    for (const [executionId, execution] of this.activeExecutions.entries()) {
      if (execution.sessionId !== sessionId) continue;
      executionIds.push(executionId);
      const inFlight = this.pendingKills.get(execution.telemetryExecutionId);
      if (inFlight) pending.add(inFlight);
    }

    for (const info of this.exitedExecutionInfo.values()) {
      if (info.sessionId !== sessionId) continue;
      const inFlight = this.pendingKills.get(info.telemetryExecutionId);
      if (inFlight) pending.add(inFlight);
    }

    if (executionIds.length > 0 || pending.size > 0) {
      runLogger.debug(
        `[Lifecycle] terminateSession: sessionId=${sessionId}, activeExecutions=${executionIds.length}, pendingKills=${pending.size}`,
      );
    }

    for (const executionId of executionIds) {
      pending.add(this.kill(executionId, reason));
    }

    if (pending.size === 0) {
      return;
    }

    const drainPromise = Promise.allSettled(pending).then(() => undefined);

    if (timeoutMs <= 0) {
      await drainPromise;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        drainPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            runLogger.warn(
              '[Lifecycle] timed out draining session executions',
              { sessionId, timeoutMs },
            );
            resolve();
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  static isActive(executionId: number): boolean {
    const execution = this.activeExecutions.get(executionId);
    if (!execution) {
      if (executionId >= NON_PROCESS_EXECUTION_ID_START) {
        return false;
      }
      try {
        return process.kill(executionId, 0);
      } catch {
        return false;
      }
    }

    if (execution.kind === 'virtual') {
      return true;
    }

    if (execution.kind === 'external' && execution.isActive) {
      try {
        return execution.isActive();
      } catch {
        return false;
      }
    }

    try {
      return process.kill(executionId, 0);
    } catch {
      return false;
    }
  }

  /**
   * 校验持久化任务记录是否仍对应当前进程内同一会话与同一任务的活跃执行。
   * 与 `isActive(executionId)` 不同，这里同时核对 `(sessionId, taskId)` 归属，
   * 避免常驻 daemon 重启后虚拟 `executionId`（从 2_000_000_000 起自增）跨会话撞号。
   */
  static isTaskExecutionActive(
    executionId: number | undefined,
    owner: { sessionId: string; taskId: string },
  ): boolean {
    const matchesOwner = (execution: ManagedExecutionState): boolean =>
      execution.sessionId === owner.sessionId &&
      execution.taskId === owner.taskId;

    if (executionId !== undefined) {
      const execution = this.activeExecutions.get(executionId);
      if (!execution || !matchesOwner(execution)) {
        return false;
      }
      return this.isActive(executionId);
    }

    for (const [id, execution] of this.activeExecutions.entries()) {
      if (matchesOwner(execution) && this.isActive(id)) {
        return true;
      }
    }
    return false;
  }

  static writeInput(executionId: number, input: string): void {
    const execution = this.activeExecutions.get(executionId);
    if (execution?.kind === 'external') {
      execution.writeInput?.(input);
    }
  }

  /**
   * Mark an execution as notified to suppress a pending notification.
   * Used when backgrounding raced with completion — the tool result already
   * carries the full output, so the `<task-notification>` would be redundant.
   */
  static markNotified(executionId: number): void {
    const execution = this.activeExecutions.get(executionId);
    if (execution) {
      execution.notified = true;
    }
  }
}
