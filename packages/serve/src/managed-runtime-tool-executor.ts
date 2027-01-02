/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ManagedExtensionExecutionUnknownError } from './managed-extension-error.js';
import path from 'node:path';
import type { RetainedFileHistoryStorage } from '@qwen-code/qwen-code-core/services/fileHistoryService.js';
import { constants as fsConstants, promises as fs } from 'node:fs';
import type { ShellRawCaptureSink } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedRuntimeFileHistory } from './managed-runtime-file-history.js';
import type { RawFileHistoryOperation } from './hosted-file-history-protocol.js';
import type {
  DeliverableFileChunkOperation,
  DeliverableFileChunkResult,
} from './managed-runtime-provider-protocol.js';
import { MANAGED_DELIVERABLE_MAX_CHUNK_BYTES } from './managed-runtime-route-definitions.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { WorkspaceContext } from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import type { ManagedAutomationGateExecution } from './managed-automation-gate-tool.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ShellToolInvocation } from '@qwen-code/qwen-code-core/tools/shell.js';
import type { CreatedSessionPr } from '@qwen-code/qwen-code-core/tools/shell-pr-binding.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type {
  ManagedToolMeasurements,
  ManagedFileMeasurement,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-measurements.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import type { LocalShellResultCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-capture.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import { MANAGED_TOOL_RESULT_PROTOCOL } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  MANAGED_SHELL_ENVIRONMENT_FIELD,
  managedShellEnvironmentContext,
  parseManagedShellEnvironment,
  withManagedShellEnvironment,
  type ManagedShellEnvironment,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-environment.js';
import {
  promptIdContext,
  toolCallIdContext,
} from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import {
  registerSessionModel,
  registerSessionProjectDir,
  sessionIdContext,
  sessionModelContext,
  sessionProjectDirContext,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import {
  hasAny,
  hasPendingSession,
  ManagedSessionRegistrationTracker,
  ManagedToolEntryIndex,
} from './managed-runtime-tool-index.js';
import {
  CLOSE_SWEEP_TIMEOUT_MS,
  GROUP_EXIT_EVIDENCE_TIMEOUT_MS,
  type ManagedRuntimeLedger,
  type ProcessLiveness,
  signalProcessGroup,
} from './managed-runtime-ledger.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isShellResultDisplay } from '@qwen-code/qwen-code-core/utils/shell-result.js';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolArtifact,
  ToolResult,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES } from './managed-runtime-attestation-contract.js';
import type { ManagedHookExecutorHandle } from './managed-hook-lazy.js';
import { MANAGED_MCP_TOOL } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import type { ManagedMcpOperationView } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  ManagedMcpError,
  parseManagedMcpControl,
} from './managed-mcp-control.js';
import type { ManagedMcpExecutorHandle } from './managed-mcp-lazy.js';
import {
  MANAGED_CSI_ACK_LIMIT_BYTES,
  ManagedCsiAckRequestError,
  parseManagedCsiAcknowledgement,
  parseManagedCsiAckRequest,
  parseManagedCsiAckResponse,
  parseManagedCsiCaptureIdentity,
  type ManagedCsiAckRequest,
  type ManagedCsiAckResponse,
  type ManagedCsiBoot,
  type ManagedCsiPodIdentity,
} from './managed-csi-envelope.js';
import {
  HookCommandIsolationUnavailableError,
  type HookCommandIsolationUnavailableReason,
  type ChildRunStarter,
  type ManagedChildRunProcess,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { ManagedBackgroundShellRegistry } from './managed-background-shell-registry.js';
import { ManagedMonitorRegistry } from './managed-monitor-registry.js';
import type { ManagedMonitorWatcher } from './managed-monitor-watcher.js';
import {
  WorkerBackgroundCaptureSink,
  WorkerMonitorPolicy,
} from './managed-background-delivery.js';
export { createManagedToolSet } from './managed-runtime-toolset.js';

// Tool name constants keep the worker's initial static closure free of core
// tool implementations and Config; concrete classes load lazily via
// `./managed-runtime-toolset.js` on the first tool invocation.
const ReadFileTool: { readonly Name: string } = { Name: ToolNames.READ_FILE };
const WriteFileTool: { readonly Name: string } = { Name: ToolNames.WRITE_FILE };
const EditTool: { readonly Name: string } = { Name: ToolNames.EDIT };
const GlobTool: { readonly Name: string } = { Name: ToolNames.GLOB };
const GrepTool: { readonly Name: string } = { Name: ToolNames.GREP };
const WebFetchTool: { readonly Name: string } = { Name: ToolNames.WEB_FETCH };
const ShellTool: { readonly Name: string } = { Name: ToolNames.SHELL };
const TodoWriteTool: { readonly Name: string } = { Name: ToolNames.TODO_WRITE };
const RecordArtifactTool: { readonly Name: string } = {
  Name: ToolNames.RECORD_ARTIFACT,
};
const ManagedAutomationGateTool: { readonly Name: string } = {
  Name: 'managed_automation_gate',
};

const debugLogger = createDebugLogger('MANAGED_TOOL_EXECUTOR');

export class ManagedMcpToolUnknownError extends Error {}

const ISOLATION_REFUSAL_CLAUSES: Record<
  HookCommandIsolationUnavailableReason,
  string
> = {
  platform: 'this Runtime does not run Linux with cgroup v2',
  root_missing: 'no delegated cgroup v2 root is configured on this Runtime',
  root_shape:
    'the delegated root on this Runtime is not a cgroup v2 domain directory',
  root_unreadable:
    'the delegated cgroup v2 root on this Runtime is missing or unreadable',
  unit_name_invalid: 'its cgroup unit name is not valid on this Runtime',
  unit_name_taken:
    'a cgroup unit with the same name already exists on this Runtime',
  unit_not_empty:
    'another unit still holds processes under that name on this Runtime',
  membership_unproven:
    'the process never proved its cgroup membership on this Runtime',
};

/** The recorded refusal carries the discriminator; the message names it. */
function isolationRefusal(
  tool: 'Background Shell' | 'Monitor watch',
  cause: HookCommandIsolationUnavailableError,
): { message: string; type?: string } {
  const { reason } = cause;
  if (reason === undefined)
    return {
      message: `${tool} requires a delegated Linux cgroup v2 directory on this Runtime.`,
    };
  return {
    message: `${tool} requires a delegated Linux cgroup v2 directory: ${ISOLATION_REFUSAL_CLAUSES[reason]}.`,
    type: `managed_isolation_${reason}`,
  };
}

export interface ManagedToolReference {
  readonly sessionId: string;
  readonly promptId: string;
  readonly callId: string;
  readonly argsDigest: string;
}

export type ManagedToolExecutionState =
  | 'prepared'
  | 'executing'
  | 'cancel_requested'
  | 'settled'
  | 'acknowledged'
  | 'unknown';

export interface ManagedToolResultPayload {
  readonly executionStatus: 'not_started' | 'success' | 'error' | 'cancelled';
  readonly responseParts: unknown[];
  readonly error?: { readonly message: string; readonly type?: string };
  readonly artifacts?: readonly ToolArtifact[];
  readonly createdPrs?: readonly CreatedSessionPr[];
}

export interface ManagedToolInvocationView {
  readonly state: ManagedToolExecutionState;
  readonly lastSequence: number;
  readonly result?: ManagedToolResultPayload;
}

/** The reference identifies a different call than the recorded invocation. */
const MAX_TOOL_INPUT_NESTING_DEPTH = 512;

function serializeToolInput(input: Record<string, unknown>): string {
  const stack: Array<{ value: unknown; depth: number }> = [
    { value: input, depth: 1 },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > MAX_TOOL_INPUT_NESTING_DEPTH) {
      throw new ManagedToolInvalidError(
        'Managed Runtime tool request is invalid.',
      );
    }
    const { value, depth } = current;
    if (value === null || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (item !== null && typeof item === 'object') {
          stack.push({ value: item, depth: depth + 1 });
        }
      }
    } else {
      for (const child of Object.values(value)) {
        if (child !== null && typeof child === 'object') {
          stack.push({ value: child, depth: depth + 1 });
        }
      }
    }
  }
  try {
    return JSON.stringify(input);
  } catch {
    throw new ManagedToolInvalidError(
      'Managed Runtime tool request is invalid.',
    );
  }
}

export class ManagedToolConflictError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'managed_runtime_identity_conflict'
      | 'managed_runtime_provider_operation_failed'
      | 'managed_runtime_owner_hold_pending'
      | 'managed_runtime_release_timeout'
      | 'managed_tool_result_conflict' = 'managed_runtime_identity_conflict',
  ) {
    super(message);
  }
}

export class ManagedToolInvalidError extends Error {}

/** The checked environment a Shell-family input carries, if it carries one. */
function managedShellEnvironment(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): ManagedShellEnvironment | undefined {
  if (!Object.hasOwn(input, MANAGED_SHELL_ENVIRONMENT_FIELD)) return undefined;
  if (toolName !== ShellTool.Name && toolName !== 'monitor')
    throw new ManagedToolInvalidError(
      'Only Shell tools accept an environment.',
    );
  try {
    return parseManagedShellEnvironment(input[MANAGED_SHELL_ENVIRONMENT_FIELD]);
  } catch (cause) {
    throw new ManagedToolInvalidError(
      cause instanceof Error ? cause.message : String(cause),
    );
  }
}

/** The call's Session has no verified directory to run in. */
export class ManagedToolUnavailableError extends Error {
  readonly code = 'managed_context_unavailable';
}

/** The admitted tools, keyed by name, over one configuration. */
export interface ManagedToolSet {
  readonly extensionAssets?: true;
  readonly runShell?: (
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    capture?: ShellRawCaptureSink,
  ) => Promise<ToolResult>;
  readonly retainedFileHistory?: RetainedFileHistoryStorage;
  readonly fileHistory?: ManagedRuntimeFileHistory;
  /**
   * The session the tools run as. A shell they start sees it as
   * QWEN_CODE_SESSION_ID, with that session's project directory.
   */
  readonly sessionId: string;
  readonly sessionRegistrationKeys?: readonly string[];
  readonly directory?: string;
  /**
   * The mount root the Workspace-wide reads are confined to (the Session
   * directory can be a subdirectory of it). Resolve its realpath before
   * comparing it with a resolved file path.
   */
  readonly workspaceRoot?: string;
  /** Session project dir carried per-call so LRU eviction never drops it mid-flight. */
  readonly projectDir?: string;
  /** Session model binding carried per-call so LRU eviction never drops it mid-flight. */
  readonly sessionModel?: {
    readonly model: string;
    readonly identity?: string;
  };
  readonly tools: ReadonlyMap<string, AnyDeclarativeTool>;
  /**
   * Optional per-tool lazy loader so production workers dynamically import
   * only the invoked tool module instead of loading all nine tools at once.
   */
  readonly resolveTool?: (
    toolName: string,
  ) => Promise<AnyDeclarativeTool | undefined>;
  /**
   * Whether a shell `directory` lies inside the tools' workspace. Calls run
   * without approval, so the executor enforces this boundary itself.
   */
  readonly admitsDirectory: (directory: string) => boolean;
  readonly isActive?: () => boolean;
  /** Re-verify the directory after an async lazy tool load. */
  readonly revalidate?: () => Promise<boolean>;
}

/**
 * The tools a new invocation runs with, or undefined when its Session has no
 * verified directory. It is asked once per invocation, before it is journaled.
 */
export type ManagedToolSetResolver = (
  reference: ManagedToolReference,
  invocation?: {
    readonly toolName: string;
    readonly input: Readonly<Record<string, unknown>>;
  },
) => Promise<ManagedToolSet | undefined>;

import {
  admitsConfinedShell,
  CONFINEMENT_DENIED,
} from './managed-private-root.js';

const ADMITTED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ReadFileTool.Name,
  WriteFileTool.Name,
  EditTool.Name,
  ShellTool.Name,
  GlobTool.Name,
  GrepTool.Name,
  // `todo_write` is declared by `files/3` and `shell/1`. It writes no
  // Workspace file: the task list is the Worker's own bookkeeping.
  TodoWriteTool.Name,
  WebFetchTool.Name,
  // `record_artifact` is opt-in and gated by the Hosted Harness configuration;
  // keeping it registered here lets opted-in Sessions execute it without
  // mutating frozen profile declarations or enabling Worker-side reminders.
  RecordArtifactTool.Name,
  // The managed automation gate probe: the Harness's own execution, never
  // a model's (docs/design/2026-10-22-managed-automation-gate.md).
  ManagedAutomationGateTool.Name,
]);

/** Live background Shells one Session may hold, by the H3 design contract. */
const MANAGED_BACKGROUND_MAX_SHELLS = 8;
/** Live Monitor watches one Session may hold, by the H3 design contract. */
const MANAGED_MONITOR_MAX_WATCHES = 4;
// The bounded capture publishes asynchronously; the pipe feeding it must
// slow down instead of queueing unboundedly. Sixteen MiB covers a store
// writing several seconds slower than the process produces, and resume
// re-arms well before the drain fully empties so a steady producer never
// stalls against the floor.
const MANAGED_BACKGROUND_OUTPUT_PAUSE_BYTES = 16 * 1024 * 1024;
const MANAGED_BACKGROUND_OUTPUT_RESUME_BYTES = 4 * 1024 * 1024;

interface JournalEntry {
  readonly version: 2 | 3;
  readonly reference: ManagedToolReference;
  readonly toolName: string;
  /**
   * Dropped with the result on acknowledgement: the caller that settled the
   * call durably owns the payload from then on, so the journal keeps only the
   * fact that proves a repeat is a repeat.
   */
  input?: Record<string, unknown>;
  inputJson?: string;
  state: ManagedToolExecutionState;
  lastSequence: number;
  result?: ManagedToolResultPayload;
  measurements?: ManagedToolMeasurements;
  readonly measure?: true;
  v3Result?: ToolResultEnvelope;
  readonly v3Capture?: LocalShellCaptureRequest['capture'];
  captureSink?: ManagedShellCaptureSink;
  captureIdentity?: ManagedShellCaptureSink['identity'];
  readonly capturePublisher?: ManagedShellCapturePublisher;
  acknowledgement?: ToolResultAcknowledgement;
  readonly controller: AbortController;
  promise?: Promise<void>;
}

export interface ToolResultAcknowledgement {
  readonly executionCallId: string;
  readonly manifest: ManagedSessionDurableRef | null;
  readonly deliveryStatus: 'committed' | 'blocked';
  readonly historyRevision: number | null;
}

export interface ManagedToolV3View {
  readonly state: ManagedToolExecutionState | 'unknown';
  readonly lastSequence?: number;
  readonly result?: ToolResultEnvelope;
}

export interface ManagedWorkerDrainObservation {
  readonly state: 'DRAINING';
  readonly workState: 'PENDING' | 'QUIESCENT' | 'BLOCKED';
  readonly pendingStarts: number;
  readonly pendingInvocations: number;
  readonly blockers: readonly string[];
}

export type ManagedShellCaptureSink = Pick<
  LocalShellResultCapture,
  keyof LocalShellResultCapture
> & {
  /**
   * Marks the capture's end as a platform-requested stop (#13856 A8): the
   * finalize then carries `stopRequested`, and the record projects
   * `cancelled`/`stop_requested` instead of a bare exit.
   */
  setStopRequested(): void;
};

export interface ManagedShellCapturePublisher {
  readonly hasInstalledPublication?: boolean;
  prepare(request: LocalShellCaptureRequest): Promise<{
    identity: ToolResultExpectedIdentity;
    sink: ManagedShellCaptureSink;
    publisher?: ManagedShellCapturePublisher;
  }>;
  accept?(
    identity: ToolResultExpectedIdentity,
    envelope: ToolResultEnvelope,
  ): Promise<ToolResultAcknowledgement>;
  finish?(
    identity: ToolResultExpectedIdentity,
    result: ToolResultEnvelope,
  ): Promise<void>;
  /** Releases a prepared run that never started, so no terminal will retire it. */
  discardWorkerRun?(executionCallId: string): void | Promise<void>;
  /** Releases retained capture payloads once the execution outcome is confirmed. */
  releaseExecution?(executionCallId: string): void;
  /**
   * Whether this lane's retirement is proven by the publisher itself rather
   * than by an acknowledgement naming the worker's own manifest. The external
   * worker holds no control-plane credential: the Broker is its publication's
   * producer and acknowledges the worker's sequences out of band, so no ACK
   * ever arrives here and requiring one would refuse every close.
   */
  readonly retiresOnDrainProof?: boolean;
}

type PreparedCaptureOwner = {
  committed: boolean;
  inactive: boolean;
  discarded: boolean;
  prepared?: {
    publisher?: ManagedShellCapturePublisher;
    sink: ManagedShellCaptureSink;
  };
};

/**
 * Executes the admitted ordinary tools for one Managed Runtime worker and
 * journals every invocation so `status` and `cancel` can answer by the
 * original reference. Each new invocation runs with the tools that the
 * resolver answers for it. The journal is in-memory by construction: the worker
 * process is the Runtime generation, so a restart is a new generation, never
 * a continuation of this state.
 */
export class ManagedToolExecutor {
  private readonly entries = new Map<string, JournalEntry>();
  private readonly fencedCalls = new Set<string>();
  private readonly entryIndex = new ManagedToolEntryIndex<JournalEntry>();
  private readonly sessionRegistrations =
    new ManagedSessionRegistrationTracker();
  private readonly backgroundRegistry: ManagedBackgroundShellRegistry;
  private readonly monitorRegistry: ManagedMonitorRegistry;
  private monitorWatcher: ManagedMonitorWatcher | undefined;
  private readonly preparedCaptures = new Map<
    string,
    Set<PreparedCaptureOwner>
  >();
  private readonly mcpCalls = new Map<
    string,
    {
      reference: ManagedToolReference;
      input: Record<string, unknown>;
      inputJson: string;
      refusal?: ManagedToolResultPayload;
      pending?: Promise<ManagedToolResultPayload>;
      retryable?: boolean;
    }
  >();
  private readonly pendingLoads = new Map<
    string,
    Array<{
      readonly reference: ManagedToolReference;
      readonly version: 2 | 3;
      cancelled: boolean;
    }>
  >();
  private readonly providerSessions = new Set<string>();
  private readonly closedSessions = new Set<string>();
  private provider?: {
    hasActiveSession(sessionId: string): boolean;
    getDrainInspection(): { pendingInvocations: number; hasActivity: boolean };
    close(): Promise<void>;
  };
  private closing = false;
  private csiClosing: Promise<void> | undefined;
  private retirementId?: string;
  private providerWasUsed = false;
  private extensionLifecycle?: {
    readonly mode: 'linux-cgroup' | 'developer-process-group';
    readonly drain: () => Promise<void>;
  };

  attachExtensionLifecycle(
    value: NonNullable<ManagedToolExecutor['extensionLifecycle']>,
  ): void {
    if (this.extensionLifecycle)
      throw new Error('Extension lifecycle is already attached.');
    this.extensionLifecycle = value;
  }
  private capturePreparationStarted = false;
  private historyControlOutcomeUnknown = false;
  private ledgerIntegrityFailed = false;
  private readonly pendingStarts = new Map<Promise<unknown>, string>();
  private readonly pendingBackgroundStarts = new Map<
    Promise<unknown>,
    string
  >();
  private startFailureObserved = false;
  private readonly fileHistories = new Map<string, ManagedRuntimeFileHistory>();
  private readonly historyControls = new Set<string>();

  // Serialize conflict checks through recording when verification can write.
  private contextInstalls = Promise.resolve();

  serializeContextInstall<T>(install: () => Promise<T>): Promise<T> {
    const result = this.contextInstalls.then(install);
    this.contextInstalls = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  get isAdmissionOpen(): boolean {
    return !this.closing && this.retirementId === undefined;
  }

  get isAdmissionSealed(): boolean {
    return this.retirementId !== undefined;
  }

  sealAdmission(retirementId: string): void {
    if (
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
        retirementId,
      )
    )
      throw new ManagedToolInvalidError('Retirement identity is invalid.');
    if (this.retirementId !== undefined && this.retirementId !== retirementId)
      throw new ManagedToolConflictError('Retirement identity conflicts.');
    this.retirementId = retirementId;
    this.mcp?.sealAdmission();
    this.hooks?.sealAdmission();
  }

  getDrainObservation(retirementId: string): ManagedWorkerDrainObservation {
    if (this.retirementId === undefined || this.retirementId !== retirementId)
      throw new ManagedToolConflictError('Retirement identity conflicts.');
    const blockers = new Set<string>();
    if (this.closing) blockers.add('shutdown_started');
    if (this.capturePreparationStarted)
      blockers.add('capture_preparation_unqualified');
    if (this.capturePublisher?.hasInstalledPublication)
      blockers.add('publication_lifecycle_unqualified');
    if (this.historyControlOutcomeUnknown)
      blockers.add('history_control_outcome_unknown');
    let pendingInvocations = 0;
    for (const entry of this.entries.values()) {
      if (entry.toolName === ShellTool.Name)
        blockers.add('shell_lifecycle_unqualified');
      if (entry.state === 'unknown') blockers.add('execution_outcome_unknown');
      // An acknowledged call is settled and its outcome durably committed by
      // the caller: it holds neither pending work nor a result to check.
      else if (entry.state === 'acknowledged') continue;
      else if (entry.state !== 'settled') pendingInvocations++;
      else if (entry.version === 2 && !entry.result)
        blockers.add('execution_result_missing');
      else if (entry.version === 3) {
        const result = entry.v3Result;
        if (!result) blockers.add('execution_result_missing');
        else if (result.executionStatus !== 'not_started') {
          if (result.capture?.captureStatus !== 'complete')
            blockers.add('capture_incomplete');
          if (
            !entry.capturePublisher?.retiresOnDrainProof &&
            (result.capture?.deliveryStatus !== 'committed' ||
              entry.acknowledgement?.deliveryStatus !== 'committed')
          )
            blockers.add('capture_uncommitted');
        }
      }
    }
    const provider = this.provider?.getDrainInspection();
    if (this.providerWasUsed || provider?.hasActivity)
      blockers.add('provider_lifecycle_unqualified');
    pendingInvocations += provider?.pendingInvocations ?? 0;
    const mcp = this.mcp?.getDrainInspection();
    if (this.mcpCalls.size > 0 || mcp?.hasActivity)
      blockers.add('mcp_lifecycle_unqualified');
    pendingInvocations += mcp?.pendingInvocations ?? 0;
    const hooks = this.hooks?.getDrainInspection();
    if (hooks?.hasActivity) blockers.add('hook_lifecycle_unqualified');
    pendingInvocations += hooks?.pendingInvocations ?? 0;
    const pendingStarts =
      this.pendingStarts.size +
      (mcp?.pendingStarts ?? 0) +
      (hooks?.pendingStarts ?? 0);
    return {
      state: 'DRAINING',
      workState:
        blockers.size > 0
          ? 'BLOCKED'
          : pendingStarts > 0 || pendingInvocations > 0
            ? 'PENDING'
            : 'QUIESCENT',
      pendingStarts,
      pendingInvocations,
      blockers: [...blockers].sort(),
    };
  }

  async csiRetirementInventory(retirementId: string, sessionId: string) {
    this.sealAdmission(retirementId);
    const joined = await Promise.allSettled([
      ...this.pendingStarts.keys(),
      ...[...this.entries.values()].flatMap((entry) =>
        entry.promise ? [entry.promise] : [],
      ),
      ...[...this.fileHistories.values()].map((history) =>
        history.history.drain(),
      ),
    ]);
    const drain = this.getDrainObservation(retirementId);
    const blockers = new Set(drain.blockers);
    if (
      this.startFailureObserved ||
      joined.some((result) => result.status === 'rejected')
    )
      blockers.add('executor_join_failed');
    if (
      this.capturePublisher ||
      this.mcp ||
      this.hooks ||
      this.backgroundSupervisor ||
      this.options.ledger
    )
      blockers.add('configured_secondary_activity');
    if (
      this.backgroundRegistry.hasActivity ||
      this.monitorRegistry.hasActivity ||
      this.mcpCalls.size ||
      this.providerSessions.size ||
      this.closedSessions.size
    )
      blockers.add('secondary_activity_present');
    if (this.historyControls.size) blockers.add('history_control_pending');
    const entries = [...this.entries.values()]
      .sort((a, b) => a.reference.callId.localeCompare(b.reference.callId))
      .map((entry) => {
        if (
          entry.reference.sessionId !== sessionId ||
          entry.version !== 2 ||
          !['read_file', 'write_file', 'edit'].includes(entry.toolName) ||
          entry.state !== 'settled' ||
          !entry.result ||
          entry.input === undefined ||
          entry.inputJson === undefined
        )
          blockers.add('unsupported_file_entry');
        return {
          version: entry.version,
          reference: structuredClone(entry.reference),
          toolName: entry.toolName,
          input: structuredClone(entry.input ?? null),
          inputJson: entry.inputJson ?? null,
          state: entry.state,
          lastSequence: entry.lastSequence,
          result: structuredClone(entry.result ?? null),
          v3Result: structuredClone(entry.v3Result ?? null),
          v3Capture: structuredClone(entry.v3Capture ?? null),
          acknowledgement: structuredClone(entry.acknowledgement ?? null),
          aborted: entry.controller.signal.aborted,
        };
      });
    const histories = [...this.fileHistories.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, history]) => ({
        sessionId: id,
        directory: history.directory,
        state: history.state(),
      }));
    if (histories.some((history) => history.sessionId !== sessionId))
      blockers.add('unrelated_file_history');
    const result = {
      ...drain,
      workState: blockers.size ? ('BLOCKED' as const) : drain.workState,
      blockers: [...blockers].sort(),
      entries,
      histories,
      historyControls: [...this.historyControls].sort(),
      secondary: {
        captureConfigured: this.capturePublisher !== undefined,
        mcpConfigured: this.mcp !== undefined,
        hooksConfigured: this.hooks !== undefined,
        supervisorConfigured: this.backgroundSupervisor !== undefined,
        ledgerConfigured: this.options.ledger !== undefined,
        providerUsed: this.providerWasUsed,
        providerSessions: [...this.providerSessions].sort(),
        closedSessions: [...this.closedSessions].sort(),
        mcpCalls: this.mcpCalls.size,
        backgroundActivity: this.backgroundRegistry.hasActivity,
        monitorActivity: this.monitorRegistry.hasActivity,
      },
    };
    if (
      entries.length > 4096 ||
      Buffer.byteLength(JSON.stringify(result)) > 32 * 1024 * 1024
    )
      throw new ManagedToolUnavailableError(
        'CSI executor inventory exceeds its bound.',
      );
    return result;
  }

  closeCsiFiles(retirementId: string, sessionId: string): Promise<void> {
    this.sealAdmission(retirementId);
    this.csiClosing ??= (async () => {
      const inventory = await this.csiRetirementInventory(
        retirementId,
        sessionId,
      );
      if (inventory.workState !== 'QUIESCENT')
        throw new ManagedToolUnavailableError(
          'Original CSI executor is blocked.',
        );
      this.closing = true;
      await Promise.all([
        ...this.pendingStarts.keys(),
        ...[...this.entries.values()].flatMap((entry) =>
          entry.promise ? [entry.promise] : [],
        ),
        ...[...this.fileHistories.values()].map((history) =>
          history.history.drain(),
        ),
        this.backgroundRegistry.stopAll(5_000),
        this.monitorRegistry.stopAll(5_000),
      ]);
      if (
        this.pendingStarts.size ||
        this.historyControls.size ||
        this.startFailureObserved
      )
        throw new ManagedToolUnavailableError(
          'Original CSI executor did not close.',
        );
      this.sessionRegistrations.releaseAll();
    })();
    return this.csiClosing;
  }

  controlFileHistory(
    ownerSessionId: string,
    sessionId: string,
    operation: RawFileHistoryOperation,
  ): Promise<unknown> {
    if (this.isAdmissionSealed) {
      const history = this.fileHistories.get(sessionId);
      if (operation.action !== 'snapshot')
        return Promise.reject(
          new ManagedToolUnavailableError(
            'Managed Runtime admission is sealed.',
          ),
        );
      if (!history || history.ownerSessionId !== ownerSessionId)
        return Promise.reject(
          new ManagedToolConflictError(
            'File history is not bound to this Workspace.',
          ),
        );
      if (this.hasActiveSession(sessionId))
        return Promise.reject(
          new ManagedToolConflictError(
            'File history requires an idle Runtime Session.',
          ),
        );
      return Promise.resolve(history.state());
    }
    return this.trackStart(sessionId, () =>
      this.controlFileHistoryAdmitted(ownerSessionId, sessionId, operation),
    );
  }

  private async controlFileHistoryAdmitted(
    ownerSessionId: string,
    sessionId: string,
    operation: RawFileHistoryOperation,
  ): Promise<unknown> {
    this.assertLegacySession(sessionId);
    if (
      this.closing ||
      this.hasActiveToolSession(sessionId, true) ||
      this.entryIndex.hasUnknown(sessionId)
    )
      throw new ManagedToolConflictError(
        'File history requires an idle Runtime Session.',
      );
    // Turns with Hooks or MCP servers share one Runtime Session, so a
    // background run must not keep a later Turn from binding file history
    // (#23127). Only an undo rewrites files that such work may still use. The
    // code tells the Harness that no file was touched.
    if (
      operation.action === 'rewind' &&
      (this.hooks?.hasHolds(sessionId) === true ||
        this.hasBackgroundHolds(sessionId))
    )
      throw new ManagedToolConflictError(
        'File history undo requires an idle Runtime Session.',
        'managed_runtime_owner_hold_pending',
      );
    this.historyControls.add(sessionId);
    this.mcp?.setFileHistoryActive(sessionId, true);
    let mutationStarted = false;
    try {
      const tools = await this.resolveTools({
        sessionId,
        promptId: sessionId,
        callId: 'history',
        argsDigest: '',
      });
      if (
        !this.isAdmissionOpen ||
        !tools?.directory ||
        tools.isActive?.() === false
      )
        throw new ManagedToolUnavailableError(
          'File history Workspace is unavailable.',
        );
      const existingHistory = this.fileHistories.get(sessionId);
      let history = tools.fileHistory ?? existingHistory;
      if (tools.retainedFileHistory && !tools.fileHistory)
        throw new ManagedToolConflictError(
          'Retained file history requires its original composition.',
        );
      if (
        tools.fileHistory &&
        (tools.fileHistory.ownerSessionId !== ownerSessionId ||
          tools.fileHistory.directory !== tools.directory ||
          (existingHistory && existingHistory !== tools.fileHistory))
      )
        throw new ManagedToolConflictError('File history binding conflicts.');
      if (operation.action === 'bind') {
        if (!history) {
          const { ManagedRuntimeFileHistory } = await import(
            './managed-runtime-file-history.js'
          );
          history = new ManagedRuntimeFileHistory(
            ownerSessionId,
            tools.directory,
            operation.state,
            tools.retainedFileHistory,
          );
          await history.ready();
          if (!this.isAdmissionOpen)
            throw new ManagedToolUnavailableError(
              'Managed Runtime admission is sealed.',
            );
          this.fileHistories.set(sessionId, history);
        } else if (
          history.ownerSessionId !== ownerSessionId ||
          history.directory !== tools.directory ||
          !isDeepStrictEqual(
            history.state(),
            operation.state ?? { ownerSessionId, snapshots: [], files: {} },
          )
        ) {
          throw new ManagedToolConflictError('File history binding conflicts.');
        }
      }
      if (
        !history ||
        history.ownerSessionId !== ownerSessionId ||
        history.directory !== tools.directory
      )
        throw new ManagedToolConflictError(
          'File history is not bound to this Workspace.',
        );
      this.fileHistories.set(sessionId, history);
      if (operation.action === 'prepare') {
        mutationStarted = true;
        await history.prepare(operation.promptId, operation.paths);
      }
      if (operation.action === 'rewind') {
        mutationStarted = true;
        const result = await history.rewind(operation.promptId);
        if (result.filesFailed.length > 0)
          this.historyControlOutcomeUnknown = true;
        return result;
      }
      await history.ready();
      return history.state();
    } catch (error) {
      if (mutationStarted) this.historyControlOutcomeUnknown = true;
      throw error;
    } finally {
      this.historyControls.delete(sessionId);
      this.mcp?.setFileHistoryActive(sessionId, false);
    }
  }

  async resolveSessionDirectory(
    sessionId: string,
  ): Promise<string | undefined> {
    if (!this.isAdmissionOpen || this.closedSessions.has(sessionId)) {
      return undefined;
    }
    const context = await this.options.directoryForSession?.(sessionId);
    return this.isAdmissionOpen &&
      !this.closedSessions.has(sessionId) &&
      context?.isActive?.()
      ? context.directory
      : undefined;
  }

  async admitsProjectSkillPath(
    sessionId: string,
    realPath: string,
    directory: string,
  ): Promise<boolean> {
    return (
      this.isAdmissionOpen &&
      !this.closedSessions.has(sessionId) &&
      !(await this.ownsAnotherSessionDir?.(sessionId, realPath, directory))
    );
  }

  /**
   * Reads a single bounded chunk of a regular file inside the Session's
   * Workspace directory for streaming deliverable uploads to the Session Store.
   * Intentionally rejects symlinked ancestor directories and targets
   * (`O_NOFOLLOW` on POSIX; pre-open `lstat` on platforms without `O_NOFOLLOW`,
   * stricter than the write path) and never blocks on special files.
   */
  async readDeliverableFileChunk(
    sessionId: string,
    request: DeliverableFileChunkOperation,
  ): Promise<DeliverableFileChunkResult> {
    if (this.closedSessions.has(sessionId)) {
      throw new ManagedToolUnavailableError(
        'Deliverable file access is unavailable.',
      );
    }
    const sessionDir = this.options.directoryForSession
      ? await this.options.directoryForSession(sessionId)
      : await this.resolveTools({
          sessionId,
          promptId: sessionId,
          callId: 'deliverable-file-chunk',
          argsDigest: '',
        });
    if (
      !this.isAdmissionOpen ||
      !sessionDir?.directory ||
      sessionDir.isActive?.() === false
    ) {
      throw new ManagedToolUnavailableError(
        'Deliverable file access is unavailable.',
      );
    }
    let boundary: string;
    try {
      boundary = await fs.realpath(sessionDir.directory);
    } catch {
      throw new ManagedToolUnavailableError(
        'Deliverable file access is unavailable.',
      );
    }
    const normalized = request.path.trim().replaceAll('\\', '/');
    if (
      !normalized ||
      normalized.startsWith('/') ||
      normalized.includes('\0') ||
      /^[A-Za-z]:/u.test(normalized)
    ) {
      return { status: 'outside_workspace' };
    }
    const segments = normalized.split('/');
    if (
      segments.some((part) => {
        const lower = part.toLowerCase();
        return (
          !part ||
          part === '.' ||
          part === '..' ||
          lower === '.git' ||
          lower === '.qwen-child-workspaces' ||
          lower.startsWith('.qwen-managed-')
        );
      })
    ) {
      return { status: 'outside_workspace' };
    }
    // Walk every ancestor directory without following symlinks outside the
    // Session boundary or into a sibling Session's directory.
    let current = boundary;
    for (let i = 0; i < segments.length - 1; i++) {
      current = path.join(current, segments[i]!);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { status: 'not_found' };
        }
        return { status: 'outside_workspace' };
      }
      if (!stat.isDirectory()) {
        return stat.isSymbolicLink()
          ? { status: 'outside_workspace' }
          : { status: 'not_regular_file' };
      }
      let resolvedDir: string;
      try {
        resolvedDir = await fs.realpath(current);
      } catch {
        return { status: 'outside_workspace' };
      }
      const samePath =
        process.platform === 'darwin' || process.platform === 'win32'
          ? resolvedDir.toLowerCase() === current.toLowerCase()
          : resolvedDir === current;
      if (
        !samePath ||
        escapesSession(path.relative(boundary, resolvedDir)) ||
        (await this.ownsAnotherSessionDir?.(sessionId, resolvedDir, boundary))
      ) {
        return { status: 'outside_workspace' };
      }
    }
    const target = path.join(current, segments.at(-1)!);
    if (!fsConstants.O_NOFOLLOW) {
      let targetStat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        targetStat = await fs.lstat(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { status: 'not_found' };
        }
        return { status: 'outside_workspace' };
      }
      if (targetStat.isSymbolicLink()) {
        return { status: 'outside_workspace' };
      }
      if (!targetStat.isFile()) {
        return { status: 'not_regular_file' };
      }
    }
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      const flags =
        fsConstants.O_RDONLY |
        (fsConstants.O_NOFOLLOW ?? 0) |
        (fsConstants.O_NONBLOCK ?? 0);
      handle = await fs.open(target, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return { status: 'not_found' };
      if (code === 'ELOOP') return { status: 'outside_workspace' };
      return { status: 'not_regular_file' };
    }
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) {
        return { status: 'not_regular_file' };
      }
      const workspacePath = segments.join('/');
      if (before.size > BigInt(request.maxTotalBytes)) {
        return {
          status: 'oversized',
          workspacePath,
          sizeBytes:
            before.size > BigInt(Number.MAX_SAFE_INTEGER)
              ? Number.MAX_SAFE_INTEGER
              : Number(before.size),
        };
      }
      const fingerprint = [
        before.dev,
        before.ino,
        before.size,
        before.mtimeNs,
        before.ctimeNs,
      ].join(':');
      if (
        request.expectedFingerprint !== undefined &&
        request.expectedFingerprint !== fingerprint
      ) {
        return { status: 'changed' };
      }
      const totalSize = Number(before.size);
      if (request.offset > totalSize) {
        return { status: 'changed' };
      }
      const remaining = totalSize - request.offset;
      const toRead = Math.min(
        remaining,
        request.maxBytes,
        MANAGED_DELIVERABLE_MAX_CHUNK_BYTES,
      );
      const buffer = Buffer.alloc(toRead);
      let bytesRead = 0;
      while (bytesRead < toRead) {
        const chunk = await handle.read(
          buffer,
          bytesRead,
          toRead - bytesRead,
          request.offset + bytesRead,
        );
        if (chunk.bytesRead === 0) break;
        bytesRead += chunk.bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      const afterFingerprint = [
        after.dev,
        after.ino,
        after.size,
        after.mtimeNs,
        after.ctimeNs,
      ].join(':');
      if (afterFingerprint !== fingerprint || bytesRead !== toRead) {
        return { status: 'changed' };
      }
      const { getSpecificMimeType } = await import(
        '@qwen-code/qwen-code-core/utils/fileUtils.js'
      );
      const mimeType =
        getSpecificMimeType(target) ??
        (target.toLowerCase().endsWith('.ipynb')
          ? 'application/x-ipynb+json'
          : undefined);
      return {
        status: 'ok',
        workspacePath,
        sizeBytes: totalSize,
        offset: request.offset,
        bytesBase64: buffer.subarray(0, bytesRead).toString('base64'),
        eof: request.offset + bytesRead >= totalSize,
        fingerprint,
        ...(mimeType ? { mimeType } : {}),
      };
    } finally {
      await handle.close();
    }
  }

  constructor(
    private readonly toolsFor: ManagedToolSetResolver,
    private readonly capturePublisher?: ManagedShellCapturePublisher,
    private readonly mcp?: ManagedMcpExecutorHandle,
    private readonly hooks?: ManagedHookExecutorHandle,
    /**
     * True when a realpath lands inside ANOTHER installed Session's
     * directory. The file-tool boundary is the Session directory for that
     * case (a sibling Session's files are never this Session's business);
     * anywhere else inside the mount — a linked dependency's real location
     * — keeps the pre-containment behavior of reading through the symlink.
     * `ownDirectory` is the caller's canonical Session directory: a sibling
     * bound exactly at the mount root delimits no private area and never
     * vets, while a caller bound there holds none either, so its targets —
     * however spelled — are judged against every non-root sibling.
     */
    private readonly ownsAnotherSessionDir?: (
      sessionId: string,
      realPath: string | readonly string[],
      ownDirectory: string,
    ) => Promise<boolean>,
    private readonly backgroundSupervisor?: ChildRunStarter,
    backgroundRegistry?: ManagedBackgroundShellRegistry,
    monitorRegistry?: ManagedMonitorRegistry,
    private readonly options: {
      /** The worker's own ledger, when its launcher requires physical stop proof. */
      readonly ledger?: ManagedRuntimeLedger;
      readonly groupEvidenceTimeoutMs?: number;
      readonly sshForegroundOnly?: boolean;
      readonly confinedShell?: (
        directory: string,
        command: string,
        signal: AbortSignal,
      ) => Promise<ManagedToolResultPayload | undefined>;
      readonly directoryForSession?: (
        sessionId: string,
      ) => Promise<
        | { readonly directory: string; readonly isActive?: () => boolean }
        | null
        | undefined
      >;
      readonly siblingSessionDirsFor?: (
        sessionId: string,
        ownDirectory: string,
      ) => Promise<readonly string[] | undefined>;
      readonly onClose?: () => void;
    } = {},
  ) {
    this.backgroundRegistry =
      backgroundRegistry ?? new ManagedBackgroundShellRegistry();
    this.monitorRegistry = monitorRegistry ?? new ManagedMonitorRegistry();
  }

  static forWorkspace(
    workspaceCwd: string,
    runtimeInstanceId: string,
    options?: {
      readonly ledger?: ManagedRuntimeLedger;
      readonly groupEvidenceTimeoutMs?: number;
    },
  ) {
    // Boot v1 snapshots its workspace containment at startup while deferring
    // core tool module loading until the first tool invocation.
    const workspaceContext = new WorkspaceContext(path.resolve(workspaceCwd), [
      workspaceCwd,
    ]);
    const projectDir = new Storage(
      path.resolve(workspaceCwd),
      Storage.getRuntimeBaseDir(),
    ).getProjectDir();
    registerSessionModel(
      runtimeInstanceId,
      'managed-runtime-worker',
      'managed-runtime-worker',
    );
    registerSessionProjectDir(runtimeInstanceId, projectDir);
    let toolsPromise: Promise<ManagedToolSet> | undefined;
    const executor = new ManagedToolExecutor(
      () => {
        if (!toolsPromise) {
          toolsPromise = import('./managed-worker-tool-config.js').then(
            (mod) => {
              const tools = mod.createLazyManagedToolSet(
                workspaceCwd,
                runtimeInstanceId,
                workspaceCwd,
                workspaceContext,
              );
              executor.sessionRegistrations.addExecutorKeys(
                tools.sessionRegistrationKeys,
              );
              return tools;
            },
            (error) => {
              toolsPromise = undefined;
              throw error;
            },
          );
        }
        return toolsPromise;
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      options,
    );
    executor.sessionRegistrations.addExecutorKeys([runtimeInstanceId]);
    return executor;
  }

  /**
   * Refuses every later execute of a call this process never saw. Returns
   * false for a call it knows, whose own state is the answer.
   */
  fence(callId: string): boolean {
    if (this.entries.has(callId) || this.mcpCalls.has(callId)) return false;
    this.fencedCalls.add(callId);
    return true;
  }

  private assertNotFenced(callId: string): void {
    if (this.fencedCalls.has(callId))
      throw new ManagedToolUnavailableError(
        'Managed Runtime call was given up after a worker restart.',
      );
  }

  private registerEntry(callId: string, entry: JournalEntry): void {
    this.assertNotFenced(callId);
    if (this.mcpCalls.has(callId)) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    this.entries.set(callId, entry);
    this.entryIndex.register(entry);
  }

  private retainPreparedCapture(executionCallId: string): PreparedCaptureOwner {
    const owner: PreparedCaptureOwner = {
      committed: false,
      inactive: false,
      discarded: false,
    };
    const owners = this.preparedCaptures.get(executionCallId) ?? new Set();
    owners.add(owner);
    this.preparedCaptures.set(executionCallId, owners);
    return owner;
  }

  private recordPreparedCapture(
    owner: PreparedCaptureOwner,
    prepared: {
      publisher?: ManagedShellCapturePublisher;
      sink: ManagedShellCaptureSink;
    },
  ): void {
    owner.prepared ??= {
      publisher: prepared.publisher ?? this.capturePublisher,
      sink: prepared.sink,
    };
  }

  private commitPreparedCapture(
    executionCallId: string,
    owner: PreparedCaptureOwner,
  ): void {
    owner.committed = true;
    owner.inactive = true;
    void this.cleanupPreparedCaptures(executionCallId).catch(() => undefined);
  }

  private async releasePreparedCapture(
    executionCallId: string,
    owner: PreparedCaptureOwner,
  ): Promise<void> {
    if (owner.inactive) return;
    owner.inactive = true;
    await this.cleanupPreparedCaptures(executionCallId);
  }

  private async cleanupPreparedCaptures(
    executionCallId: string,
  ): Promise<void> {
    const owners = this.preparedCaptures.get(executionCallId);
    if (!owners) return;
    if ([...owners].some((owner) => !owner.inactive)) return;
    this.preparedCaptures.delete(executionCallId);
    const discardedPublishers = new Set<
      ManagedShellCapturePublisher | undefined
    >();
    await Promise.all(
      [...owners].map(async (owner) => {
        const prepared = owner.prepared;
        if (!prepared || owner.discarded) return;
        owner.discarded = true;
        if (this.captureEntryMatches(executionCallId, prepared)) return;
        const publisher = prepared.publisher ?? this.capturePublisher;
        if (discardedPublishers.has(publisher)) return;
        discardedPublishers.add(publisher);
        await publisher?.discardWorkerRun?.(executionCallId);
        publisher?.releaseExecution?.(executionCallId);
      }),
    );
  }

  private captureEntryMatches(
    executionCallId: string,
    prepared: {
      publisher?: ManagedShellCapturePublisher;
      sink: ManagedShellCaptureSink;
    },
  ): boolean {
    for (const existing of this.entries.values()) {
      if (existing.version !== 3) continue;
      if (existing.captureSink === prepared.sink) return true;
      if (
        existing.capturePublisher ===
          (prepared.publisher ?? this.capturePublisher) &&
        existing.captureIdentity !== undefined &&
        isDeepStrictEqual(existing.captureIdentity, prepared.sink.identity)
      )
        return true;
      if (
        existing.capturePublisher ===
          (prepared.publisher ?? this.capturePublisher) &&
        existing.captureSink !== undefined &&
        existing.v3Capture?.executionCallId === executionCallId
      )
        return true;
    }
    return false;
  }

  private transitionEntryState(
    entry: JournalEntry,
    nextState: ManagedToolExecutionState,
  ): void {
    this.entryIndex.transition(entry, nextState, (settled) => {
      if (settled.captureSink) {
        settled.captureIdentity = settled.captureSink.identity;
        settled.captureSink = undefined;
      }
      const sid = settled.reference.sessionId;
      if (this.sessionRegistrations.hasPendingRelease(sid))
        this.releaseSessionRegistrations(sid);
    });
  }

  releaseSessionRegistrations(sessionId: string): void {
    this.tryReleaseRegistrations(sessionId, true);
  }

  private tryReleaseRegistrations(sessionId: string, defer: boolean): void {
    this.sessionRegistrations.releaseOrDefer(
      sessionId,
      this.hasActiveSession(sessionId) ||
        hasPendingSession(this.pendingStarts, sessionId),
      defer,
    );
  }

  private shouldReleaseRegistrations(sessionId: string): boolean {
    return (
      this.closing ||
      this.closedSessions.has(sessionId) ||
      this.sessionRegistrations.hasPendingRelease(sessionId)
    );
  }

  private resolveTools(
    reference: ManagedToolReference,
    invocation?: Parameters<ManagedToolExecutor['toolsFor']>[1],
  ): Promise<ManagedToolSet | undefined> {
    return this.sessionRegistrations.trackResolve(
      reference.sessionId,
      () =>
        invocation
          ? this.toolsFor(reference, invocation)
          : this.toolsFor(reference),
      (inactive) => {
        const defer = this.shouldReleaseRegistrations(reference.sessionId);
        if (defer || inactive)
          this.tryReleaseRegistrations(reference.sessionId, defer);
      },
    );
  }

  get isConfined(): boolean {
    return this.options.confinedShell !== undefined;
  }

  hasTool(toolName: string): boolean {
    if (this.isConfined) return toolName === ShellTool.Name;
    return (
      ADMITTED_TOOL_NAMES.has(toolName) ||
      (toolName === MANAGED_MCP_TOOL && this.mcp !== undefined)
    );
  }

  attachProvider(provider: NonNullable<ManagedToolExecutor['provider']>): void {
    this.provider = provider;
  }

  claimProviderSession(sessionId: string): void {
    if (
      !this.isAdmissionOpen ||
      this.historyControls.has(sessionId) ||
      this.fileHistories.has(sessionId) ||
      this.closedSessions.has(sessionId) ||
      this.entryIndex.hasAnyEntryOrMcpSession(sessionId)
    ) {
      throw new ManagedToolConflictError('Managed Runtime Session conflicts.');
    }
    this.providerWasUsed = true;
    this.providerSessions.add(sessionId);
  }

  unclaimProviderSession(sessionId: string): void {
    this.providerSessions.delete(sessionId);
  }

  isSessionAdmissionClosed(sessionId: string): boolean {
    return this.closedSessions.has(sessionId);
  }

  closeConfinedSessionAdmission(sessionId: string): boolean {
    this.closedSessions.add(sessionId);
    const idle =
      !hasPendingSession(this.pendingStarts, sessionId) &&
      this.entryIndex.isSessionSettled(sessionId);
    if (idle) this.releaseSessionRegistrations(sessionId);
    return idle;
  }

  closeSessionAdmission(sessionId: string): void {
    if (this.hasActiveSession(sessionId)) {
      // The dedicated code names the one condition a Hook release may absorb
      // as a fence — this Session still owns unfinished work of any kind;
      // both class defaults stay catch-alls other refusals share.
      throw new ManagedToolConflictError(
        'Managed Runtime Session still owns unfinished work.',
        'managed_runtime_owner_hold_pending',
      );
    }
    this.closedSessions.add(sessionId);
    if (this.retirementId === undefined) this.fileHistories.delete(sessionId);
    this.releaseSessionRegistrations(sessionId);
  }

  private runMcpToolCall(record: {
    reference: ManagedToolReference;
    input: Record<string, unknown>;
    refusal?: ManagedToolResultPayload;
    pending?: Promise<ManagedToolResultPayload>;
    retryable?: boolean;
  }): Promise<ManagedToolResultPayload> {
    if (record.pending) return record.pending;
    const pending = (async () => {
      try {
        const result = await this.mcp!.invokeTool(
          record.reference.sessionId,
          record.input,
        );
        record.retryable = false;
        if (result.state !== 'settled') {
          throw new ManagedMcpToolUnknownError(
            'Managed MCP execution outcome is unknown.',
          );
        }
        return mcpPayload(result);
      } catch (error) {
        if (error instanceof ManagedMcpError) {
          const refusal: ManagedToolResultPayload = {
            executionStatus: 'not_started',
            responseParts: [],
            error: { type: error.code, message: error.code },
          };
          record.refusal = refusal;
          return refusal;
        }
        if (!(error instanceof ManagedMcpToolUnknownError)) {
          record.retryable = true;
        }
        throw error;
      }
    })();
    record.pending = pending;
    void pending.then(
      () => {
        if (record.pending === pending) record.pending = undefined;
      },
      () => {
        if (record.pending === pending) record.pending = undefined;
      },
    );
    return pending;
  }

  private assertLegacySession(sessionId: string): void {
    if (
      this.historyControls.has(sessionId) ||
      this.providerSessions.has(sessionId) ||
      this.closedSessions.has(sessionId)
    ) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
  }

  execute(
    reference: ManagedToolReference,
    toolName: string,
    input: Record<string, unknown>,
    measure?: true,
  ): Promise<ManagedToolResultPayload> {
    return this.trackStart(reference.sessionId, () =>
      this.executeAdmitted(reference, toolName, input, measure),
    );
  }

  private async executeAdmitted(
    reference: ManagedToolReference,
    toolName: string,
    input: Record<string, unknown>,
    measure?: true,
  ): Promise<ManagedToolResultPayload> {
    if (
      this.options.sshForegroundOnly &&
      toolName === ShellTool.Name &&
      (input['is_background'] === true || input['is_monitor'] === true)
    ) {
      throw new ManagedToolConflictError(
        'SSH Runtime admits foreground Shell only.',
      );
    }
    this.assertLegacySession(reference.sessionId);
    if (this.closing) {
      throw new ManagedToolUnavailableError(
        'Managed Runtime worker is closing.',
      );
    }
    if (toolName === MANAGED_MCP_TOOL && this.mcp) {
      const existing = this.mcpCalls.get(reference.callId);
      const inputJson = serializeToolInput(input);
      if (
        this.entries.has(reference.callId) ||
        (existing &&
          (!sameReference(existing.reference, reference) ||
            existing.inputJson !== inputJson))
      )
        throw new ManagedToolConflictError(
          'Managed MCP invocation identity conflicts.',
        );
      if (existing) {
        if (existing.refusal) return existing.refusal;
        if (existing.pending) return existing.pending;
        const status = this.mcp.toolStatus(reference.sessionId, existing.input);
        if (status.state === 'settled') return mcpPayload(status);
        if (status.state === 'running' || existing.retryable) {
          return this.runMcpToolCall(existing);
        }
        throw new ManagedMcpToolUnknownError(
          'Managed MCP execution outcome is unknown.',
        );
      }
      this.assertAdmissionOpen();
      const pendingLoad = this.beginPendingLoad(reference, 2);
      let tools: ManagedToolSet | undefined;
      try {
        tools =
          input['managedExtension'] === undefined
            ? await this.resolveTools(reference)
            : await this.resolveTools(reference, { toolName, input });
      } finally {
        this.endPendingLoad(reference.callId, pendingLoad);
      }
      this.assertLegacySession(reference.sessionId);
      if (!this.isAdmissionOpen || !tools || tools.isActive?.() === false)
        throw new ManagedToolUnavailableError(
          'Managed MCP Session is unavailable.',
        );
      if (this.mcpCalls.has(reference.callId))
        return this.execute(reference, toolName, input, measure);
      if (this.entries.has(reference.callId))
        throw new ManagedToolConflictError(
          'Managed Runtime protocol conflicts.',
        );
      const control = parseManagedMcpControl(input);
      if (
        control.kind !== 'mcp-invoke' ||
        control.request.kind !== 'tool_call' ||
        control.operationId !== reference.callId
      )
        throw new ManagedToolInvalidError('Managed MCP tool input is invalid.');
      this.assertNotFenced(reference.callId);
      if (pendingLoad.cancelled) {
        const refusal: ManagedToolResultPayload = {
          executionStatus: 'cancelled',
          responseParts: [],
        };
        this.mcpCalls.set(reference.callId, {
          reference,
          input: structuredClone(input),
          inputJson,
          refusal,
        });
        this.entryIndex.recordMcpSession(reference.sessionId);
        return refusal;
      }
      const record = {
        reference,
        input: structuredClone(input),
        inputJson,
      };
      this.mcpCalls.set(reference.callId, record);
      this.entryIndex.recordMcpSession(reference.sessionId);
      return this.runMcpToolCall(record);
    }
    if (this.mcpCalls.has(reference.callId))
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    const inputJson = serializeToolInput(input);
    managedShellEnvironment(toolName, input);
    const existing = this.entries.get(reference.callId);
    if (existing) {
      if (existing.version !== 2 || existing.measure !== measure) {
        throw new ManagedToolConflictError(
          'Managed Runtime protocol conflicts.',
        );
      }
      return join(existing, reference, toolName, inputJson);
    }
    if (
      this.isConfined &&
      (measure || toolName !== ShellTool.Name || !admitsConfinedShell(input))
    )
      return {
        executionStatus: 'not_started',
        responseParts: [],
        error: {
          type: CONFINEMENT_DENIED,
          message: 'Only confined foreground Shell is admitted.',
        },
      };
    this.assertAdmissionOpen();
    const pendingLoad = this.beginPendingLoad(reference, 2);
    let tool: AnyDeclarativeTool | undefined;
    let tools: ManagedToolSet | undefined;
    try {
      tools =
        input['managedExtension'] === undefined
          ? await this.resolveTools(reference)
          : await this.resolveTools(reference, { toolName, input });
      this.assertLegacySession(reference.sessionId);
      // A concurrent execute of the same call may have journaled it meanwhile.
      const joined = this.entries.get(reference.callId);
      if (joined) {
        if (joined.version !== 2 || joined.measure !== measure) {
          throw new ManagedToolConflictError(
            'Managed Runtime protocol conflicts.',
          );
        }
        return join(joined, reference, toolName, inputJson);
      }
      if (!this.isAdmissionOpen) {
        throw new ManagedToolUnavailableError(
          'Managed Runtime worker is closing.',
        );
      }
      if (tools === undefined || tools.isActive?.() === false) {
        throw new ManagedToolUnavailableError(
          'Managed context directory is unavailable.',
        );
      }
      if (pendingLoad.cancelled) {
        return this.settleCancelledV2(
          reference,
          toolName,
          input,
          inputJson,
          measure,
        );
      }
      const materialized = tools.tools.get(toolName);
      tool =
        materialized ??
        (tools.resolveTool ? await tools.resolveTool(toolName) : undefined);
      if (tools.resolveTool) {
        if (this.mcpCalls.has(reference.callId)) {
          throw new ManagedToolConflictError(
            'Managed Runtime protocol conflicts.',
          );
        }
        this.assertLegacySession(reference.sessionId);
        const raced = this.entries.get(reference.callId);
        if (raced) {
          if (raced.version !== 2 || raced.measure !== measure) {
            throw new ManagedToolConflictError(
              'Managed Runtime protocol conflicts.',
            );
          }
          return join(raced, reference, toolName, inputJson);
        }
        if (!this.isAdmissionOpen) {
          throw new ManagedToolUnavailableError(
            'Managed Runtime worker is closing.',
          );
        }
        if (materialized === undefined) await this.assertToolSetActive(tools);
        const racedAfterRevalidate = this.entries.get(reference.callId);
        if (racedAfterRevalidate) {
          if (
            racedAfterRevalidate.version !== 2 ||
            racedAfterRevalidate.measure !== measure
          ) {
            throw new ManagedToolConflictError(
              'Managed Runtime protocol conflicts.',
            );
          }
          return join(racedAfterRevalidate, reference, toolName, inputJson);
        }
        if (pendingLoad.cancelled) {
          return this.settleCancelledV2(
            reference,
            toolName,
            input,
            inputJson,
            measure,
          );
        }
        this.assertLegacySession(reference.sessionId);
        if (!this.isAdmissionOpen) {
          throw new ManagedToolUnavailableError(
            'Managed Runtime worker is closing.',
          );
        }
      }
    } finally {
      this.endPendingLoad(reference.callId, pendingLoad);
    }
    if (!tools) {
      throw new ManagedToolUnavailableError(
        'Managed context directory is unavailable.',
      );
    }
    if (!tool && !this.isConfined) {
      throw new ManagedToolConflictError(
        `Managed Runtime does not admit tool ${toolName}.`,
      );
    }
    if (toolName === ShellTool.Name && tool) {
      let isBackground = false;
      try {
        const params = structuredClone(input);
        // Admission must see the same normalized parameters as build().
        isBackground =
          tool.validateToolParams(params) === null &&
          params['is_background'] === true;
      } catch {
        // Let run() journal parameter failures through its normal error path.
      }
      if (isBackground) {
        throw new ManagedToolConflictError(
          'Managed Runtime does not admit background shell execution.',
        );
      }
    }
    const entry: JournalEntry = {
      version: 2,
      measure,
      reference,
      toolName,
      input,
      inputJson,
      state: 'prepared',
      lastSequence: 0,
      controller: new AbortController(),
    };
    this.registerEntry(reference.callId, entry);
    entry.promise = this.options.confinedShell
      ? this.runConfinedShell(
          entry,
          tools.directory!,
          this.options.confinedShell,
        )
      : this.run(entry, tool!, tools, tools.directory);
    return join(entry, reference, toolName, inputJson);
  }

  private async runConfinedShell(
    entry: JournalEntry,
    directory: string,
    launch: NonNullable<ManagedToolExecutor['options']['confinedShell']>,
  ): Promise<void> {
    this.transitionEntryState(entry, 'executing');
    entry.lastSequence++;
    try {
      const result = await launch(
        directory,
        entry.input!['command'] as string,
        AbortSignal.any([
          entry.controller.signal,
          AbortSignal.timeout(Number(entry.input!['timeout'] ?? 120_000)),
        ]),
      );
      if (result) entry.result = result;
    } finally {
      this.transitionEntryState(entry, entry.result ? 'settled' : 'unknown');
      entry.lastSequence++;
    }
  }

  executeV3(
    request: LocalShellCaptureRequest & {
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly measure?: true;
    },
  ): Promise<ManagedToolV3View> {
    const backgroundStart =
      request.toolName === 'monitor' ||
      request.input['is_background'] === true ||
      request.input['is_monitor'] === true;
    return this.trackStart(
      request.reference.sessionId,
      () => this.executeV3Admitted(request),
      backgroundStart,
    );
  }

  private async executeV3Admitted(
    request: LocalShellCaptureRequest & {
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly measure?: true;
    },
  ): Promise<ManagedToolV3View> {
    if (this.closing) {
      throw new ManagedToolUnavailableError(
        'Managed Runtime worker is closing.',
      );
    }
    const { reference, capture, toolName, input } = request;
    if (
      this.options.sshForegroundOnly &&
      (toolName !== ShellTool.Name ||
        input['is_background'] === true ||
        input['is_monitor'] === true ||
        capture.background === true ||
        capture.monitoring === true)
    ) {
      throw new ManagedToolConflictError(
        'SSH Runtime admits foreground Shell capture only.',
      );
    }
    this.assertLegacySession(reference.sessionId);
    const inputJson = serializeToolInput(input);
    const environment = managedShellEnvironment(toolName, input);
    let inputDigest: string;
    try {
      inputDigest = managedToolDigest(input);
    } catch {
      throw new ManagedToolInvalidError(
        'Managed Runtime tool request is invalid.',
      );
    }
    if (reference.argsDigest.replace(/^sha256:/, '') !== inputDigest) {
      throw new ManagedToolConflictError(
        'Managed Runtime invocation digest conflicts.',
      );
    }
    const existing = this.entries.get(reference.callId);
    if (existing) {
      if (
        existing.version !== 3 ||
        existing.measure !== request.measure ||
        !sameReference(existing.reference, reference) ||
        existing.toolName !== toolName ||
        !sameCapture(existing.v3Capture, capture)
      ) {
        throw new ManagedToolConflictError(
          'Managed Runtime invocation identity conflicts.',
        );
      }
      if (!existing.capturePublisher?.finish) await existing.promise;
      return v3View(existing);
    }
    this.assertAdmissionOpen();
    if (
      !this.capturePublisher ||
      (toolName !== ShellTool.Name && toolName !== 'monitor')
    ) {
      throw new ManagedToolUnavailableError(
        'Tool v3 capture is not available.',
      );
    }
    const pendingLoad = this.beginPendingLoad(reference, 3);
    let tools: ManagedToolSet | undefined;
    let tool: AnyDeclarativeTool | undefined;
    let prepared:
      | Awaited<ReturnType<ManagedShellCapturePublisher['prepare']>>
      | undefined;
    try {
      tools =
        input['managedExtension'] === undefined
          ? await this.resolveTools(reference)
          : await this.resolveTools(reference, { toolName, input });
      this.assertLegacySession(reference.sessionId);
      const joined = this.entries.get(reference.callId);
      if (joined) return this.executeV3(request);
      if (!this.isAdmissionOpen || !tools || tools.isActive?.() === false) {
        throw new ManagedToolUnavailableError(
          'Managed context directory is unavailable.',
        );
      }
      const resolvedTools = tools;
      if (pendingLoad.cancelled) {
        return this.settleCancelledV3(
          reference,
          toolName,
          input,
          inputJson,
          capture,
          request.measure,
          this.capturePublisher,
          true,
        );
      }
      if (this.mcpCalls.has(reference.callId))
        throw new ManagedToolConflictError(
          'Managed Runtime protocol conflicts.',
        );
      // The native Monitor wire shape names its own tool: it needs no Shell
      // tool instance — the monitor admission owns its validation.
      const normalized = structuredClone(input);
      delete normalized[MANAGED_SHELL_ENVIRONMENT_FIELD];
      if (toolName === 'monitor') {
        return runWithManagedToolContext(
          tools.sessionId,
          reference.promptId,
          reference.callId,
          () => this.executeV3Monitor(request, resolvedTools, normalized),
          tools.projectDir,
          tools.sessionModel,
          environment,
        );
      }
      delete normalized['managedExtension'];
      if (
        input['managedExtension'] !== undefined &&
        (normalized['is_background'] === true ||
          normalized['is_monitor'] === true)
      )
        throw new ManagedToolConflictError(
          'Extension Shell requires a foreground invocation.',
        );
      // The background and monitor families reject long waits' shell-side
      // policies such as the foreground sleep guard — they exist exactly so
      // that a wait is durable rather than blocked. Validate with their own
      // admission instead of the foreground Shell tool's parameters.
      if (normalized['is_background'] === true) {
        return runWithManagedToolContext(
          tools.sessionId,
          reference.promptId,
          reference.callId,
          () => this.executeV3Background(request, resolvedTools, normalized),
          tools.projectDir,
          tools.sessionModel,
          environment,
        );
      }
      if (normalized['is_monitor'] === true) {
        return runWithManagedToolContext(
          tools.sessionId,
          reference.promptId,
          reference.callId,
          () => this.executeV3Monitor(request, resolvedTools, normalized),
          tools.projectDir,
          tools.sessionModel,
          environment,
        );
      }
      const materialized = tools.tools.get(toolName);
      tool =
        materialized ??
        (tools.resolveTool ? await tools.resolveTool(toolName) : undefined);
      if (tools.resolveTool) {
        if (this.mcpCalls.has(reference.callId)) {
          throw new ManagedToolConflictError(
            'Managed Runtime protocol conflicts.',
          );
        }
        if (this.entries.has(reference.callId)) return this.executeV3(request);
        this.assertLegacySession(reference.sessionId);
        if (!this.isAdmissionOpen) {
          throw new ManagedToolUnavailableError(
            'Managed Runtime worker is no longer active.',
          );
        }
        if (materialized === undefined) await this.assertToolSetActive(tools);
        if (pendingLoad.cancelled) {
          if (this.entries.has(reference.callId))
            return this.executeV3(request);
          return this.settleCancelledV3(
            reference,
            toolName,
            input,
            inputJson,
            capture,
            request.measure,
            this.capturePublisher,
            true,
          );
        }
        this.assertLegacySession(reference.sessionId);
        if (!this.isAdmissionOpen) {
          throw new ManagedToolUnavailableError(
            'Managed Runtime worker is no longer active.',
          );
        }
      }
      if (!tool)
        throw new ManagedToolUnavailableError(
          'Foreground Shell is unavailable.',
        );
      this.capturePreparationStarted = true;
      const preparedOwner = this.retainPreparedCapture(capture.executionCallId);
      try {
        prepared = await this.capturePublisher.prepare({ reference, capture });
      } catch (cause) {
        await this.releasePreparedCapture(
          capture.executionCallId,
          preparedOwner,
        ).catch(() => undefined);
        throw new ManagedToolUnavailableError(
          cause instanceof Error ? cause.message : String(cause),
        );
      }
      this.recordPreparedCapture(preparedOwner, prepared);
      let committed = false;
      let released = false;
      const discardPrepared = () => {
        if (released) return Promise.resolve();
        released = true;
        return this.releasePreparedCapture(
          capture.executionCallId,
          preparedOwner,
        );
      };
      try {
        if (this.entries.has(reference.callId)) {
          return this.executeV3(request);
        }
        this.assertLegacySession(reference.sessionId);
        if (!this.isAdmissionOpen) {
          throw new ManagedToolUnavailableError(
            'Managed Runtime worker is no longer active.',
          );
        }
        await this.assertToolSetActive(tools);
        if (!this.isAdmissionOpen) {
          throw new ManagedToolUnavailableError(
            'Managed Runtime worker is no longer active.',
          );
        }
        this.assertLegacySession(reference.sessionId);
        if (this.entries.has(reference.callId)) {
          return this.executeV3(request);
        }
        if (pendingLoad.cancelled) {
          if (this.entries.has(reference.callId))
            return this.executeV3(request);
          const view = await this.settleCancelledV3(
            reference,
            toolName,
            input,
            inputJson,
            capture,
            request.measure,
            prepared.publisher ?? this.capturePublisher,
          );
          released = true;
          await this.releasePreparedCapture(
            capture.executionCallId,
            preparedOwner,
          );
          return view;
        }
        const entry: JournalEntry = {
          version: 3,
          measure: request.measure,
          reference,
          toolName,
          input,
          inputJson,
          v3Capture: capture,
          captureSink: prepared.sink,
          captureIdentity: prepared.sink.identity,
          capturePublisher: prepared.publisher ?? this.capturePublisher,
          state: 'prepared',
          lastSequence: 0,
          controller: new AbortController(),
        };
        this.registerEntry(reference.callId, entry);
        committed = true;
        this.commitPreparedCapture(capture.executionCallId, preparedOwner);
        entry.promise = this.run(entry, tool, tools);
        if (!entry.capturePublisher?.finish) await entry.promise;
        return v3View(entry);
      } finally {
        if (!committed && !released) {
          void discardPrepared().catch(() => undefined);
        }
      }
    } finally {
      this.endPendingLoad(reference.callId, pendingLoad);
    }
  }

  /**
   * H3 background Shell (v3): admission shares the foreground parameter and
   * directory gates, the supervised process starts under its named cgroup
   * unit, and the call settles with the durable handle while the registry
   * keeps the Runtime hold. A refusal before any effect settles as an
   * ordinary error result; it is never a transport error.
   */
  private async executeV3Background(
    request: LocalShellCaptureRequest & {
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly measure?: true;
    },
    tools: ManagedToolSet,
    normalized: Record<string, unknown>,
  ): Promise<ManagedToolV3View> {
    const { reference, capture, input } = request;
    // The dispatch journal leads every effect: a repeat of this callId joins
    // it exactly like the foreground path, before any process exists.
    if (this.entries.has(reference.callId)) return this.executeV3(request);
    const entry: JournalEntry = {
      version: 3,
      measure: request.measure,
      reference,
      toolName: request.toolName,
      input,
      inputJson: JSON.stringify(input),
      v3Capture: capture,
      state: 'prepared',
      lastSequence: 0,
      controller: new AbortController(),
    };
    this.registerEntry(reference.callId, entry);
    let executionDurationMs: number | null = null;
    const settle = (result: ToolResultEnvelope): ManagedToolV3View => {
      if (entry.state !== 'prepared') return v3View(entry);
      if (entry.measure)
        entry.measurements = {
          protocol: 'managed-tool-measurements/1',
          executionDurationMs,
          executionOutcome: result.executionStatus,
          file: null,
        };
      entry.v3Result = result;
      this.transitionEntryState(entry, 'settled');
      entry.lastSequence = 1;
      return v3View(entry);
    };
    if (!this.backgroundSupervisor) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message:
            'Background Shell requires a delegated Linux cgroup v2 root on this Runtime.',
          type: 'managed_isolation_root_missing',
        },
      });
    }
    let directory: string;
    const requestedDirectory = normalized['directory'];
    if (typeof requestedDirectory === 'string' && requestedDirectory !== '') {
      if (!tools.admitsDirectory(requestedDirectory)) {
        return settle({
          executionStatus: 'not_started',
          responseParts: [],
          capture: null,
          error: {
            message: `Directory '${requestedDirectory}' is not within any of the registered workspace directories.`,
          },
        });
      }
      directory = requestedDirectory;
    } else if (tools.directory !== undefined) {
      directory = tools.directory;
    } else {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime Session has no workspace directory.',
        },
      });
    }
    const command = normalized['command'];
    if (typeof command !== 'string' || !command.trim()) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: { message: 'Hosted Shell requires a nonempty command.' },
      });
    }
    if (
      this.backgroundRegistry.countBySession(reference.sessionId) >=
      MANAGED_BACKGROUND_MAX_SHELLS
    ) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: `Session already runs ${MANAGED_BACKGROUND_MAX_SHELLS} background Shells.`,
        },
      });
    }
    let prepared: Awaited<ReturnType<ManagedShellCapturePublisher['prepare']>>;
    try {
      prepared = await this.capturePublisher!.prepare({
        reference,
        capture: { ...capture, background: true },
      });
    } catch (cause) {
      // A refusal before any effect settles as an ordinary result, never a
      // transport error: parking the entry here would hold the Session's
      // Runtime forever and wedge its close.
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: `Background Shell capture could not be prepared: ${cause instanceof Error ? cause.message : String(cause)}`,
        },
      });
    }
    if (
      this.closing ||
      tools.isActive?.() === false ||
      (tools.revalidate && !(await tools.revalidate()))
    ) {
      (prepared.publisher ?? this.capturePublisher)?.discardWorkerRun?.(
        capture.executionCallId,
      );
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime worker is no longer active.',
        },
      });
    }
    if (entry.state !== 'prepared') {
      (prepared.publisher ?? this.capturePublisher)?.discardWorkerRun?.(
        capture.executionCallId,
      );
      return v3View(entry);
    }
    const sink = prepared.sink;
    const publisher = prepared.publisher ?? this.capturePublisher!;
    const unitName = `qwen-bg-${reference.callId.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
    const [{ getShellConfiguration }, resolvedEnv] = await Promise.all([
      import('@qwen-code/qwen-code-core/utils/shell-utils.js'),
      backgroundEnv(
        tools.sessionId,
        reference.promptId,
        reference.callId,
        tools.projectDir,
        tools.sessionModel,
      ),
    ]);
    // Dynamic imports yield to the event loop; re-check liveness right before
    // spawning so a close() or session deactivation during module load cannot
    // orphan a background process after stopAll() has already run.
    if (
      this.closing ||
      tools.isActive?.() === false ||
      (tools.revalidate && !(await tools.revalidate())) ||
      entry.state !== 'prepared'
    ) {
      publisher.discardWorkerRun?.(capture.executionCallId);
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime worker is no longer active.',
        },
      });
    }
    const shellConfig = getShellConfiguration();
    let process: ManagedChildRunProcess | undefined;
    let bufferedBytes = 0;
    let paused = false;
    const applyPause = (next: boolean) => {
      paused = next;
      const child = process?.child;
      if (!child) return;
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        if (next) {
          if (!stream.isPaused()) stream.pause();
        } else if (stream.isPaused()) {
          stream.resume();
        }
      }
    };
    const launchStarted = entry.measure ? performance.now() : undefined;
    try {
      process = await this.backgroundSupervisor.start({
        unitName,
        executable: shellConfig.executable,
        args: [...shellConfig.argsPrefix, command],
        env: resolvedEnv,
        cwd: directory,
        onOutput: (stream, chunk) => {
          bufferedBytes += chunk.byteLength;
          // flushStdio resumes the paused pipes when the launcher exits;
          // re-assert the pause behind every delivered chunk so a writer
          // that outlives its launcher never balloons the queue (R5 G5).
          if (paused) applyPause(true);
          const written = sink.write(stream, chunk);
          void written.then(
            () => {
              bufferedBytes -= chunk.byteLength;
              if (
                paused &&
                bufferedBytes <= MANAGED_BACKGROUND_OUTPUT_RESUME_BYTES
              )
                applyPause(false);
            },
            () => {
              bufferedBytes -= chunk.byteLength;
              if (
                paused &&
                bufferedBytes <= MANAGED_BACKGROUND_OUTPUT_RESUME_BYTES
              )
                applyPause(false);
            },
          );
          if (!paused && bufferedBytes >= MANAGED_BACKGROUND_OUTPUT_PAUSE_BYTES)
            applyPause(true);
        },
      });
      executionDurationMs = Math.max(
        0,
        Math.floor(
          launchStarted === undefined ? 0 : performance.now() - launchStarted,
        ),
      );
    } catch (cause) {
      executionDurationMs = Math.max(
        0,
        Math.floor(
          launchStarted === undefined ? 0 : performance.now() - launchStarted,
        ),
      );
      publisher.discardWorkerRun?.(capture.executionCallId);
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error:
          cause instanceof HookCommandIsolationUnavailableError
            ? isolationRefusal('Background Shell', cause)
            : {
                message: `Background Shell could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
              },
      });
    }
    let refused = false;
    if (
      entry.state !== 'prepared' ||
      this.closing ||
      tools.isActive?.() === false
    ) {
      const stopped = (await process.terminate(0).catch(() => null)) !== null;
      if (stopped) {
        publisher.discardWorkerRun?.(capture.executionCallId);
        if (entry.state !== 'prepared') return v3View(entry);
        return settle({
          executionStatus: 'not_started',
          responseParts: [],
          capture: null,
          error: {
            message: 'Managed Runtime worker is no longer active.',
          },
        });
      }
      refused = true;
    }
    sink.setStarted(process.child.pid ?? 0);
    if (paused) applyPause(true);
    this.backgroundRegistry.register({
      unitName,
      sessionId: reference.sessionId,
      process,
      sink,
      publisher,
      identity: prepared.identity,
    });
    if (refused) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime worker is no longer active.',
        },
      });
    }
    return settle({
      executionStatus: 'success',
      responseParts: [
        {
          text: `Background shell started under unit ${unitName}. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.`,
        },
      ],
      // The handle owns no capture: the live output streams through the
      // child_run record's output manifest instead, and the exit facts
      // settle there, with the same physical evidence.
      capture: {
        captureStatus: 'detached',
        captureReason: null,
        manifest: null,
        previewTruncated: false,
        deliveryStatus: 'pending',
      },
    });
  }

  /**
   * H3 Monitor watch (v3): the mirror of the background Shell admission —
   * journaled first, the supervised watch spawns under its own cgroup
   * unit inside the Session's four-watch quota, its stdout rides the same
   * bounded capture family, and the call settles with its durable handle
   * while the registry keeps the Runtime hold. Refusals before any effect
   * settle as ordinary error results, never as transport errors.
   */
  private async executeV3Monitor(
    request: LocalShellCaptureRequest & {
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly measure?: true;
    },
    tools: ManagedToolSet,
    normalized: Record<string, unknown>,
  ): Promise<ManagedToolV3View> {
    const { reference, capture, input } = request;
    if (this.entries.has(reference.callId)) return this.executeV3(request);
    const entry: JournalEntry = {
      version: 3,
      measure: request.measure,
      reference,
      toolName: request.toolName,
      input,
      inputJson: JSON.stringify(input),
      v3Capture: capture,
      state: 'prepared',
      lastSequence: 0,
      controller: new AbortController(),
    };
    this.registerEntry(reference.callId, entry);
    let executionDurationMs: number | null = null;
    const settle = (result: ToolResultEnvelope): ManagedToolV3View => {
      if (entry.state !== 'prepared') return v3View(entry);
      if (entry.measure)
        entry.measurements = {
          protocol: 'managed-tool-measurements/1',
          executionDurationMs,
          executionOutcome: result.executionStatus,
          file: null,
        };
      entry.v3Result = result;
      this.transitionEntryState(entry, 'settled');
      entry.lastSequence = 1;
      return v3View(entry);
    };
    if (this.backgroundSupervisor === undefined) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message:
            'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
          type: 'managed_isolation_root_missing',
        },
      });
    }
    const command = normalized['command'];
    if (typeof command !== 'string' || !command.trim()) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: { message: 'Monitor watch requires a nonempty command.' },
      });
    }
    if (this.capturePublisher === undefined) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: { message: 'Monitor watch capture is unavailable.' },
      });
    }
    if (
      this.monitorRegistry.countBySession(reference.sessionId) >=
      MANAGED_MONITOR_MAX_WATCHES
    ) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: `Session already runs ${MANAGED_MONITOR_MAX_WATCHES} Monitor watches.`,
        },
      });
    }
    // Directory admission before any side effect: a refused watch is a
    // plain not_started answer, never an attached capture abandoned by the
    // refusal.
    let directory = tools.directory;
    if (
      typeof normalized['directory'] === 'string' &&
      normalized['directory'] !== ''
    ) {
      if (!tools.admitsDirectory(normalized['directory'])) {
        return settle({
          executionStatus: 'not_started',
          responseParts: [],
          capture: null,
          error: {
            message: `Directory '${normalized['directory']}' is not within any of the registered workspace directories.`,
          },
        });
      }
      directory = normalized['directory'];
    }
    let prepared: Awaited<ReturnType<ManagedShellCapturePublisher['prepare']>>;
    try {
      prepared = await this.capturePublisher.prepare({
        reference,
        capture: { ...capture, background: true, monitoring: true },
      });
    } catch (cause) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: `Monitor watch capture could not be prepared: ${cause instanceof Error ? cause.message : String(cause)}`,
        },
      });
    }
    if (
      this.closing ||
      tools.isActive?.() === false ||
      (tools.revalidate && !(await tools.revalidate()))
    ) {
      // The composite capturePublisher does not forward discardWorkerRun;
      // prepared.publisher is the registry that owns the prepared run.
      (prepared.publisher ?? this.capturePublisher)?.discardWorkerRun?.(
        capture.executionCallId,
      );
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime worker is no longer active.',
        },
      });
    }
    if (entry.state !== 'prepared') {
      (prepared.publisher ?? this.capturePublisher)?.discardWorkerRun?.(
        capture.executionCallId,
      );
      return v3View(entry);
    }
    const sink = prepared.sink;
    const publisher = prepared.publisher ?? this.capturePublisher;
    if (!this.monitorWatcher) {
      const { ManagedMonitorWatcher } = await import(
        './managed-monitor-watcher.js'
      );
      this.monitorWatcher ??= new ManagedMonitorWatcher(
        this.backgroundSupervisor,
      );
    }
    if (
      this.closing ||
      tools.isActive?.() === false ||
      (tools.revalidate && !(await tools.revalidate())) ||
      entry.state !== 'prepared'
    ) {
      publisher?.discardWorkerRun?.(capture.executionCallId);
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime worker is no longer active.',
        },
      });
    }
    const monitorWatcher = this.monitorWatcher;
    const unitName = `qwen-mon-${reference.callId.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
    // Phase 3b: when the worker owns the capture, it also owns the Monitor
    // policy (line split, debounce, idle timeout, maxEvents). The sink routes
    // stdout to the policy itself; a quota or idle stop terminates the unit,
    // whose exit then settles the record through the terminal delivery entry.
    if (sink instanceof WorkerBackgroundCaptureSink) {
      const description =
        typeof normalized['description'] === 'string' &&
        normalized['description'].trim()
          ? normalized['description']
          : typeof normalized['command'] === 'string'
            ? normalized['command']
            : capture.executionCallId;
      sink.attachMonitorPolicy(
        new WorkerMonitorPolicy(
          sink.run,
          {
            monitorId: capture.executionCallId,
            executionCallId: capture.executionCallId,
            description,
            maxEvents: Math.min(
              Math.max((normalized['max_events'] as number) ?? 1_000, 1),
              10_000,
            ),
            idleTimeoutMs: Math.min(
              Math.max((normalized['idle_timeout_ms'] as number) ?? 300_000, 1),
              600_000,
            ),
            debounceMs: 1_000,
            startSequence: 0,
          },
          async () => {
            const receipt = await this.monitorRegistry.terminate(
              unitName,
              5_000,
            );
            return receipt?.evidence != null;
          },
        ),
      );
    }
    let watchHandle: Awaited<ReturnType<ManagedMonitorWatcher['start']>>;
    let bufferedBytes = 0;
    let paused = false;
    const applyPause = (next: boolean) => {
      paused = next;
      const child = watchHandle?.process?.child;
      if (!child) return;
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        if (next) {
          if (!stream.isPaused()) stream.pause();
        } else if (stream.isPaused()) {
          stream.resume();
        }
      }
    };
    const acceptChunk = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      bufferedBytes += chunk.byteLength;
      // The launcher-exit flushStdio resumes the paused pipe; re-assert
      // the pause behind every delivered chunk, like the Shell path.
      if (paused) applyPause(true);
      const written = sink.write(stream, chunk);
      const release = () => {
        bufferedBytes -= chunk.byteLength;
        if (paused && bufferedBytes <= MANAGED_BACKGROUND_OUTPUT_RESUME_BYTES)
          applyPause(false);
      };
      void written.then(release, release);
      if (!paused && bufferedBytes >= MANAGED_BACKGROUND_OUTPUT_PAUSE_BYTES)
        applyPause(true);
    };
    const launchStarted = entry.measure ? performance.now() : undefined;
    try {
      watchHandle = await monitorWatcher.start(
        { command },
        (_observationLine) => {
          // Observations ride the remote executor and the hosted fan-out;
          // the durable capture below never goes through a line.
        },
        () => undefined,
        { unitName, cwd: directory, onChunk: acceptChunk },
      );
      executionDurationMs = Math.max(
        0,
        Math.floor(
          launchStarted === undefined ? 0 : performance.now() - launchStarted,
        ),
      );
    } catch (cause) {
      executionDurationMs = Math.max(
        0,
        Math.floor(
          launchStarted === undefined ? 0 : performance.now() - launchStarted,
        ),
      );
      publisher.discardWorkerRun?.(capture.executionCallId);
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error:
          cause instanceof HookCommandIsolationUnavailableError
            ? isolationRefusal('Monitor watch', cause)
            : {
                message: `Monitor watch could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
              },
      });
    }
    let refused = false;
    if (
      entry.state !== 'prepared' ||
      this.closing ||
      tools.isActive?.() === false
    ) {
      const stopped = await watchHandle.terminate().catch(() => false);
      if (stopped) {
        publisher?.discardWorkerRun?.(capture.executionCallId);
        if (entry.state !== 'prepared') return v3View(entry);
        return settle({
          executionStatus: 'not_started',
          responseParts: [],
          capture: null,
          error: {
            message: 'Managed Runtime worker is no longer active.',
          },
        });
      }
      refused = true;
    }
    const watchProcess = watchHandle.process;
    if (watchProcess === undefined) {
      publisher.discardWorkerRun?.(capture.executionCallId);
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: { message: 'Monitor watch reported no supervised unit.' },
      });
    }
    sink.setStarted(watchProcess.child.pid ?? 0);
    if (paused) applyPause(true);
    this.monitorRegistry.register({
      unitName,
      sessionId: reference.sessionId,
      process: watchProcess,
      sink,
      publisher,
      identity: prepared.identity,
    });
    if (refused) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime worker is no longer active.',
        },
      });
    }
    return settle({
      executionStatus: 'success',
      responseParts: [
        {
          text: `Monitor watch started under unit ${unitName}. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.`,
        },
      ],
      capture: {
        captureStatus: 'detached',
        captureReason: null,
        manifest: null,
        previewTruncated: false,
        deliveryStatus: 'pending',
      },
    });
  }

  statusV3(reference: ManagedToolReference): ManagedToolV3View {
    const entry = this.entries.get(reference.callId);
    if (!entry) return { state: 'unknown' };
    if (entry.version !== 3 || !sameReference(entry.reference, reference)) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    return v3View(entry);
  }

  measurements(
    reference: ManagedToolReference,
  ): ManagedToolMeasurements | null {
    const entry = this.entries.get(reference.callId);
    if (!entry || !sameReference(entry.reference, reference)) return null;
    return entry.measurements ? structuredClone(entry.measurements) : null;
  }

  cancelV3(reference: ManagedToolReference): ManagedToolV3View {
    const entry = this.entries.get(reference.callId);
    if (!entry) {
      this.cancelPendingLoad(reference, 3);
      return { state: 'unknown' };
    }
    if (entry.version !== 3 || !sameReference(entry.reference, reference)) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (entry.state === 'prepared') {
      entry.v3Result = {
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
      };
      this.transitionEntryState(entry, 'settled');
      entry.lastSequence++;
    } else if (entry.state === 'executing') {
      this.transitionEntryState(entry, 'cancel_requested');
      entry.lastSequence++;
      entry.controller.abort();
    }
    return v3View(entry);
  }

  acknowledgeV3(
    reference: ManagedToolReference,
    receipt: ToolResultAcknowledgement,
  ): ManagedToolV3View {
    const entry = this.entries.get(reference.callId);
    if (!entry) return { state: 'unknown' };
    if (entry.version !== 3 || !sameReference(entry.reference, reference)) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (!entry.v3Result || entry.state !== 'settled') {
      throw new ManagedToolConflictError(
        'Tool result has not settled.',
        'managed_tool_result_conflict',
      );
    }
    const actual = entry.v3Result.capture;
    if (receipt.executionCallId !== entry.v3Capture?.executionCallId) {
      throw new ManagedToolConflictError(
        'Tool result receipt conflicts.',
        'managed_tool_result_conflict',
      );
    }
    // A result that owns no managed capture (a background start handle)
    // acknowledges exactly with a null manifest.
    if (
      actual === null
        ? receipt.manifest !== null
        : JSON.stringify(receipt.manifest) !== JSON.stringify(actual.manifest)
    ) {
      throw new ManagedToolConflictError(
        'Tool result receipt conflicts.',
        'managed_tool_result_conflict',
      );
    }
    if (
      actual !== null &&
      receipt.deliveryStatus === 'committed' &&
      (actual.captureStatus !== 'complete' ||
        !Number.isSafeInteger(receipt.historyRevision) ||
        (receipt.historyRevision ?? 0) < 1)
    ) {
      throw new ManagedToolConflictError(
        'Tool result receipt conflicts.',
        'managed_tool_result_conflict',
      );
    }
    if (
      receipt.deliveryStatus === 'blocked' &&
      receipt.historyRevision !== null
    ) {
      throw new ManagedToolConflictError(
        'Tool result receipt conflicts.',
        'managed_tool_result_conflict',
      );
    }
    if (
      entry.acknowledgement &&
      JSON.stringify(entry.acknowledgement) !== JSON.stringify(receipt)
    ) {
      throw new ManagedToolConflictError(
        'Tool result was acknowledged differently.',
        'managed_tool_result_conflict',
      );
    }
    entry.acknowledgement = receipt;
    entry.input = undefined;
    entry.inputJson = undefined;
    entry.measurements = undefined;
    entry.captureSink = undefined;
    entry.promise = undefined;
    entry.capturePublisher?.releaseExecution?.(entry.v3Capture.executionCallId);
    entry.v3Result = {
      ...entry.v3Result,
      responseParts: [],
      capture:
        actual === null
          ? null
          : {
              captureStatus: actual.captureStatus,
              captureReason: actual.captureReason,
              manifest: actual.manifest,
              previewTruncated: actual.previewTruncated,
              deliveryStatus: receipt.deliveryStatus,
            },
    };
    return v3View(entry);
  }

  acknowledgeOriginalCsi(
    request: ManagedCsiAckRequest,
    boot: ManagedCsiBoot,
    pod: ManagedCsiPodIdentity,
  ): { response: ManagedCsiAckResponse; json: string } {
    const parsed = parseManagedCsiAckRequest(request, boot, pod);
    const entry = this.entries.get(parsed.reference.callId);
    const captureIdentity =
      entry?.captureIdentity ?? entry?.captureSink?.identity;
    if (
      this.retirementId !== parsed.retirementId ||
      !entry ||
      entry.version !== 3 ||
      !sameReference(entry.reference, parsed.reference) ||
      entry.state !== 'settled' ||
      !entry.v3Result ||
      !['success', 'error', 'cancelled'].includes(
        entry.v3Result.executionStatus,
      ) ||
      entry.v3Result.capture?.captureStatus !== 'complete' ||
      entry.v3Result.capture.deliveryStatus === 'blocked' ||
      !entry.v3Capture ||
      captureIdentity === undefined
    )
      throw new ManagedCsiAckRequestError(409);
    try {
      const identity = parseManagedCsiCaptureIdentity(captureIdentity);
      if (
        identity.tenantId !== boot.context.tenantId ||
        identity.tenantId !== entry.v3Capture.tenantId ||
        identity.sessionId !== entry.v3Capture.sessionId ||
        identity.turnId !== entry.v3Capture.turnId ||
        identity.executionCallId !== entry.v3Capture.executionCallId ||
        identity.bindingGeneration !== entry.v3Capture.bindingGeneration ||
        identity.callId !== entry.reference.callId ||
        identity.invocationDigest !== entry.reference.argsDigest
      )
        throw new Error();
      const actual = parseManagedCsiAcknowledgement({
        executionCallId: entry.v3Capture.executionCallId,
        manifest: entry.v3Result.capture.manifest,
        deliveryStatus: 'committed',
        historyRevision: parsed.acknowledgement.historyRevision,
      });
      if (
        !isDeepStrictEqual(actual, parsed.acknowledgement) ||
        (entry.acknowledgement &&
          !isDeepStrictEqual(
            parseManagedCsiAcknowledgement(entry.acknowledgement),
            parsed.acknowledgement,
          ))
      )
        throw new Error();
      const response = parseManagedCsiAckResponse(
        { ...parsed, state: 'ACKNOWLEDGED', captureIdentity: identity },
        boot,
        pod,
      );
      const json = JSON.stringify(response);
      if (Buffer.byteLength(json, 'utf8') > MANAGED_CSI_ACK_LIMIT_BYTES)
        throw new Error();
      if (entry.acknowledgement) {
        if (entry.v3Result.capture.deliveryStatus !== 'committed')
          throw new Error();
      } else {
        // Generic v3 retains its original order-sensitive first ACK contract.
        this.acknowledgeV3(entry.reference, {
          ...parsed.acknowledgement,
          manifest: entry.v3Result.capture.manifest,
        });
      }
      return { response, json };
    } catch {
      throw new ManagedCsiAckRequestError(409);
    }
  }

  /** Read-only lookup; never creates or advances an invocation. */
  isSessionConfigurationIdle(sessionId: string): boolean {
    return (
      !this.closing &&
      !this.retirementId &&
      this.pendingStarts.size === 0 &&
      !this.historyControls.has(sessionId) &&
      this.hooks?.hasHolds(sessionId) !== true &&
      this.mcp?.hasPendingWork(sessionId) !== true &&
      this.provider?.hasActiveSession(sessionId) !== true &&
      !this.backgroundRegistry.hasHolds(sessionId) &&
      !this.monitorRegistry.hasHolds(sessionId) &&
      this.entryIndex.isSessionSettled(sessionId)
    );
  }

  hasActiveSession(sessionId: string): boolean {
    return (
      hasPendingSession(this.pendingBackgroundStarts, sessionId) ||
      this.hooks?.hasHolds(sessionId) === true ||
      this.hasActiveToolSession(sessionId)
    );
  }

  private hasActiveToolSession(
    sessionId: string,
    fileHistory = false,
  ): boolean {
    if (this.historyControls.has(sessionId)) return true;
    return (
      (fileHistory
        ? this.mcp?.hasPendingWork(sessionId)
        : this.mcp?.hasHolds(sessionId)) === true ||
      this.provider?.hasActiveSession(sessionId) === true ||
      (!fileHistory && this.hasBackgroundHolds(sessionId)) ||
      this.entryIndex.hasInFlight(sessionId)
    );
  }

  private hasBackgroundHolds(sessionId: string): boolean {
    return (
      this.backgroundRegistry.hasHolds(sessionId) ||
      this.monitorRegistry.hasHolds(sessionId)
    );
  }

  /** Read-only lookup; never creates or advances an invocation. */
  status(reference: ManagedToolReference): ManagedToolInvocationView | null {
    const mcp = this.mcpCalls.get(reference.callId);
    if (mcp && this.mcp) {
      if (!sameReference(mcp.reference, reference)) return null;
      if (mcp.refusal)
        return { state: 'settled', lastSequence: 1, result: mcp.refusal };
      return mcpView(this.mcp.toolStatus(reference.sessionId, mcp.input));
    }
    const entry = this.entries.get(reference.callId);
    if (entry && entry.version !== 2) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (!entry || !sameReference(entry.reference, reference)) {
      return null;
    }
    return view(entry);
  }

  cancel(reference: ManagedToolReference): ManagedToolInvocationView | null {
    const mcp = this.mcpCalls.get(reference.callId);
    if (mcp && this.mcp) {
      if (!sameReference(mcp.reference, reference)) return null;
      if (mcp.refusal)
        return { state: 'settled', lastSequence: 1, result: mcp.refusal };
      this.mcp.cancelTool(reference.sessionId, mcp.input);
      return mcpView(this.mcp.toolStatus(reference.sessionId, mcp.input));
    }
    const entry = this.entries.get(reference.callId);
    if (entry && entry.version !== 2) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (!entry || !sameReference(entry.reference, reference)) {
      this.cancelPendingLoad(reference, 2);
      return null;
    }
    if (entry.state === 'prepared') {
      // Never started; settle as cancelled without touching the tool.
      entry.result = {
        executionStatus: 'cancelled',
        responseParts: [],
      };
      this.transitionEntryState(entry, 'settled');
      entry.lastSequence += 1;
      return view(entry);
    }
    if (entry.state === 'executing') {
      this.transitionEntryState(entry, 'cancel_requested');
      entry.lastSequence += 1;
      entry.controller.abort();
    }
    return view(entry);
  }

  /**
   * The caller committed the call's outcome in its own durable store: drop
   * the payload this journal holds for it. Only a settled call may be
   * forgotten — an in-flight one's payload is not the caller's yet — and an
   * acknowledged call stays acknowledged. Afterwards `execute` of the same
   * reference no longer matches the entry, so a repeat is refused as an
   * identity conflict.
   */
  acknowledge(
    reference: ManagedToolReference,
  ): ManagedToolInvocationView | null {
    const entry = this.entries.get(reference.callId);
    if (entry && entry.version !== 2) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (!entry || !sameReference(entry.reference, reference)) {
      return null;
    }
    if (entry.state !== 'settled') {
      if (entry.state === 'acknowledged') return view(entry);
      throw new ManagedToolConflictError(
        'Managed Runtime tool call has not settled.',
      );
    }
    entry.input = undefined;
    entry.inputJson = undefined;
    entry.result = undefined;
    entry.measurements = undefined;
    entry.promise = undefined;
    this.transitionEntryState(entry, 'acknowledged');
    entry.lastSequence += 1;
    return view(entry);
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.contextInstalls;
    await Promise.all([this.mcp?.close(), this.hooks?.close()]);
    const inFlightPromises: Array<Promise<unknown>> = [];
    for (const entry of this.entryIndex.activeEntries) {
      if (entry.state === 'executing' || entry.state === 'cancel_requested')
        entry.controller.abort();
      if (entry.promise) inFlightPromises.push(entry.promise);
    }
    await Promise.allSettled([
      ...this.pendingStarts.keys(),
      ...inFlightPromises,
      this.provider?.close(),
    ]);
    await Promise.allSettled([
      this.backgroundRegistry.stopAll(5_000),
      this.monitorRegistry.stopAll(5_000),
    ]);
    this.sessionRegistrations.releaseAll();
    if (this.options.ledger) {
      // Leave nothing behind: what a call's own cancellation did not stop,
      // SIGKILL does, and only a proven-empty ledger is deleted. An unproven
      // group keeps the ledger truth on disk for the host's sweep to judge —
      // and a bookkeeping filesystem failure keeps it too, contained, never
      // a reason to make the shutdown itself reject.
      try {
        const remaining = await this.options.ledger.killOutstanding();
        if (remaining.length === 0) {
          this.options.ledger.complete();
        } else {
          debugLogger.warn(
            `Managed Runtime worker could not prove ${
              remaining.length
            } Shell process group(s) stopped: ${remaining
              .map((group) => group.pgid)
              .join(', ')}`,
          );
        }
      } catch (error) {
        debugLogger.warn(
          `Managed Runtime worker could not sweep its ledger on close: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    this.options.onClose?.();
  }

  async retireSsh(retirementId: string): Promise<void> {
    this.sealAdmission(retirementId);
    await this.contextInstalls;
    const ledger = this.options.ledger;
    if (
      !ledger ||
      ledger.hasIntegrityFailure ||
      this.ledgerIntegrityFailed ||
      this.historyControlOutcomeUnknown
    )
      throw new ManagedToolUnavailableError(
        'Runtime ledger integrity is unverified.',
      );
    if (
      this.pendingStarts.size > 0 ||
      this.historyControls.size > 0 ||
      this.providerWasUsed ||
      (!this.extensionLifecycle &&
        (this.mcpCalls.size > 0 ||
          this.mcp?.getDrainInspection().hasActivity ||
          this.hooks?.getDrainInspection().hasActivity)) ||
      (this.extensionLifecycle &&
        (this.mcp?.hasUnsettledExtensionOperations() ||
          this.hooks?.hasUnsettledExtensionOperations())) ||
      hasAny(this.entries.values(), (entry) =>
        entry.version === 3
          ? entry.state !== 'settled' ||
            (!(
              isDetachedStart(entry.v3Result)
                ? this.capturePublisher
                : entry.capturePublisher
            )?.retiresOnDrainProof &&
              entry.acknowledgement?.deliveryStatus !==
                expectedV3AckDeliveryStatus(entry.v3Result))
          : entry.state !== 'acknowledged',
      )
    ) {
      throw new ManagedToolUnavailableError(
        'Original Runtime work is not settled and acknowledged.',
      );
    }
    await Promise.all([
      this.mcp?.close(),
      this.hooks?.close(),
      this.provider?.close(),
      this.backgroundRegistry.stopAll(5_000),
      this.monitorRegistry.stopAll(5_000),
    ]);
    await this.extensionLifecycle?.drain();
    const remaining = await ledger.killOutstanding();
    if (
      ledger.hasIntegrityFailure ||
      this.ledgerIntegrityFailed ||
      remaining.length > 0 ||
      this.backgroundRegistry.size > 0 ||
      this.monitorRegistry.size > 0 ||
      !ledger.complete()
    )
      throw new ManagedToolUnavailableError(
        'Original Shell process groups are not proven stopped.',
      );
    this.closing = true;
    this.sessionRegistrations.releaseAll();
  }

  /**
   * Ordered close of one Session's background Shells and Monitor watches,
   * bounded per drain. The activation release gate calls this before
   * refusing, so a close that can prove its stops never wedges on holds
   * that ended.
   */
  async stopBackgroundSession(sessionId: string): Promise<void> {
    await Promise.allSettled(
      [...this.pendingBackgroundStarts.entries()]
        .filter(([, id]) => id === sessionId)
        .map(([pending]) => pending),
    );
    await Promise.all([
      this.backgroundRegistry.stopSession(sessionId, 5_000),
      this.monitorRegistry.stopSession(sessionId, 5_000),
    ]);
  }

  private beginPendingLoad(
    reference: ManagedToolReference,
    version: 2 | 3,
  ): {
    readonly reference: ManagedToolReference;
    readonly version: 2 | 3;
    cancelled: boolean;
  } {
    const load = {
      reference: { ...reference },
      version,
      cancelled: false,
    };
    const list = this.pendingLoads.get(reference.callId) ?? [];
    list.push(load);
    this.pendingLoads.set(reference.callId, list);
    return load;
  }

  private endPendingLoad(
    callId: string,
    load: {
      readonly reference: ManagedToolReference;
      readonly version: 2 | 3;
      cancelled: boolean;
    },
  ): void {
    const list = this.pendingLoads.get(callId);
    if (!list) return;
    const index = list.indexOf(load);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) this.pendingLoads.delete(callId);
  }

  private cancelPendingLoad(
    reference: ManagedToolReference,
    version: 2 | 3,
  ): void {
    const list = this.pendingLoads.get(reference.callId);
    if (!list) return;
    for (const load of list) {
      if (
        load.version === version &&
        sameReference(load.reference, reference)
      ) {
        load.cancelled = true;
      }
    }
  }

  private async assertToolSetActive(tools: ManagedToolSet): Promise<void> {
    if (tools.isActive?.() === false) {
      throw new ManagedToolUnavailableError(
        'Managed context directory is unavailable.',
      );
    }
    if (tools.revalidate && !(await tools.revalidate())) {
      throw new ManagedToolUnavailableError(
        'Managed context directory is unavailable.',
      );
    }
  }

  private settleCancelledV2(
    reference: ManagedToolReference,
    toolName: string,
    input: Record<string, unknown>,
    inputJson: string,
    measure?: true,
  ): Promise<ManagedToolResultPayload> {
    const existing = this.entries.get(reference.callId);
    if (existing) {
      if (existing.version !== 2 || existing.measure !== measure) {
        throw new ManagedToolConflictError(
          'Managed Runtime protocol conflicts.',
        );
      }
      return join(existing, reference, toolName, inputJson);
    }
    const entry: JournalEntry = {
      version: 2,
      measure,
      reference,
      toolName,
      input,
      inputJson,
      state: 'prepared',
      lastSequence: 0,
      controller: new AbortController(),
    };
    this.registerEntry(reference.callId, entry);
    entry.result = { executionStatus: 'cancelled', responseParts: [] };
    entry.promise = Promise.resolve();
    this.transitionEntryState(entry, 'settled');
    entry.lastSequence += 1;
    return join(entry, reference, toolName, inputJson);
  }

  private async settleCancelledV3(
    reference: ManagedToolReference,
    toolName: string,
    input: Record<string, unknown>,
    inputJson: string,
    capture: LocalShellCaptureRequest['capture'],
    measure?: true,
    capturePublisher?: ManagedShellCapturePublisher,
    releaseCapture = false,
  ): Promise<ManagedToolV3View> {
    const existing = this.entries.get(reference.callId);
    if (existing) {
      if (
        existing.version !== 3 ||
        existing.measure !== measure ||
        !sameReference(existing.reference, reference) ||
        existing.toolName !== toolName ||
        !sameCapture(existing.v3Capture, capture)
      ) {
        throw new ManagedToolConflictError(
          'Managed Runtime invocation identity conflicts.',
        );
      }
      if (!existing.capturePublisher?.finish) await existing.promise;
      return v3View(existing);
    }
    const entry: JournalEntry = {
      version: 3,
      measure,
      reference,
      toolName,
      input,
      inputJson,
      v3Capture: capture,
      capturePublisher,
      state: 'prepared',
      lastSequence: 0,
      controller: new AbortController(),
    };
    this.registerEntry(reference.callId, entry);
    entry.v3Result = {
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
    };
    entry.promise = Promise.resolve();
    this.transitionEntryState(entry, 'settled');
    entry.lastSequence += 1;
    if (releaseCapture) {
      const publisher = capturePublisher ?? this.capturePublisher;
      await publisher?.discardWorkerRun?.(capture.executionCallId);
      publisher?.releaseExecution?.(capture.executionCallId);
    }
    return v3View(entry);
  }

  private trackStart<T>(
    sessionId: string,
    action: () => Promise<T>,
    backgroundStart = false,
  ): Promise<T> {
    if (this.closing) {
      return Promise.reject(
        new ManagedToolUnavailableError('Managed Runtime worker is closing.'),
      );
    }
    const pending = action();
    this.pendingStarts.set(pending, sessionId);
    if (backgroundStart) this.pendingBackgroundStarts.set(pending, sessionId);
    const done = (failed: boolean) => {
      if (failed) this.startFailureObserved = true;
      this.pendingStarts.delete(pending);
      this.pendingBackgroundStarts.delete(pending);
      if (this.shouldReleaseRegistrations(sessionId))
        this.releaseSessionRegistrations(sessionId);
    };
    void pending.then(
      () => done(false),
      () => done(true),
    );
    return pending;
  }

  private assertAdmissionOpen(): void {
    if (!this.isAdmissionOpen)
      throw new ManagedToolUnavailableError(
        'Managed Runtime admission is sealed.',
      );
  }

  private static isCancelRequested(entry: JournalEntry): boolean {
    // Read across a method boundary: cancel() can move the entry to
    // cancel_requested while this invocation is parked in the tool.
    return entry.state === 'cancel_requested';
  }

  private async run(
    entry: JournalEntry,
    tool: AnyDeclarativeTool,
    tools: ManagedToolSet,
    directory?: string,
  ): Promise<void> {
    const { sessionId } = tools;
    const promptId = entry.reference.promptId;
    const toolCallId = entry.reference.callId;
    this.transitionEntryState(entry, 'executing');
    entry.lastSequence += 1;
    let payload: ManagedToolResultPayload;
    /** The Shell's process-group leader, when this call is one with a ledger. */
    let shellPgid: number | undefined;
    let invocationStarted = false;
    let executionStartedAt: number | undefined;
    let executionDurationMs: number | null = null;
    let fileMeasurement: ManagedFileMeasurement | null = null;
    let nativeFileSucceeded = false;
    let physicalOutcome:
      | ManagedToolMeasurements['executionOutcome']
      | undefined;
    try {
      // Runs start only from a fresh journal entry, which still carries its
      // input; only an acknowledged entry loses it, and nothing runs that.
      const params = structuredClone(entry.input!);
      delete params['managedExtension'];
      const environment = managedShellEnvironment(entry.toolName, params);
      delete params[MANAGED_SHELL_ENVIRONMENT_FIELD];
      let fileInvocation: AnyToolInvocation | undefined;
      if (
        directory &&
        entry.toolName === RecordArtifactTool.Name &&
        typeof params['workspacePath'] === 'string' &&
        params['workspacePath'].trim().length > 0
      ) {
        const candidatePath = path.resolve(
          directory,
          params['workspacePath'].trim(),
        );
        const realTarget = await realpathDeepestExisting(candidatePath);
        const realDirectory = await realpathDeepestExisting(directory);
        if (
          escapesSession(path.relative(realDirectory, realTarget)) ||
          (await this.ownsAnotherSessionDir?.(
            entry.reference.sessionId,
            realTarget,
            realDirectory,
          ))
        ) {
          throw new Error(
            'Recorded artifact path must stay within the Session working directory.',
          );
        }
      }
      let resolvedFileRoot: string | undefined;
      let resolvedFileTarget: string | undefined;
      if (
        directory &&
        entry.toolName !== ShellTool.Name &&
        // Glob declares no `file_path`, so a stray one — schema confusion with
        // the file tools that share the turn, or a hook that stamps the key on
        // every call it sees — must not refuse the search: the tool never reads
        // it, and glob's own pattern/output containment below covers every path
        // it does consume.
        entry.toolName !== GlobTool.Name &&
        entry.toolName !== GrepTool.Name &&
        typeof params['file_path'] === 'string'
      ) {
        // Only a relative input needs resolving, and `path.resolve` hands an
        // absolute one back unchanged — so the containment below judges every
        // spelling a producer can send, not just the Harness's normalized one.
        params['file_path'] = path.resolve(
          directory,
          params['file_path'].trim(),
        );
        // Validation unescapes file_path. Check and record the path this
        // invocation consumes without applying that normalization twice.
        // Validation mutates `params` before it can fail, and the tool's own
        // text quotes the resolved host path — so a build failure is held
        // until the boundary below has answered: an out-of-boundary target
        // must get the sanitized refusal, not the tool's diagnosis of it.
        let buildError: unknown;
        try {
          fileInvocation = runWithManagedToolContext(
            sessionId,
            promptId,
            toolCallId,
            () => tool.build(params),
            tools.projectDir,
            tools.sessionModel,
          );
        } catch (error) {
          buildError = error;
        }
        // The glob admission makes an in-context symlink enumerable, so the
        // lexical resolve is no longer sufficient: realpath the result and
        // refuse anything that lands outside the boundary. A create's leaf
        // does not exist yet, so resolve the deepest ancestor that does —
        // a genuinely absent path stays lexical and keeps the tool's own
        // not-found answer rather than a traversal accusation.
        // Retained storage owns no-follow admission through the original
        // root descriptor; ambient realpaths cannot authenticate that root.
        const realTarget = tools.retainedFileHistory
          ? (params['file_path'] as string)
          : await realpathDeepestExisting(params['file_path'] as string);
        const realDirectory = tools.retainedFileHistory
          ? directory
          : await realpathDeepestExisting(directory);
        resolvedFileRoot = realDirectory;
        resolvedFileTarget = realTarget;
        const relative = path.relative(realDirectory, realTarget);
        let outOfBoundary = false;
        if (
          relative === '..' ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          // The boundary is the Session directory only when the target lands
          // in ANOTHER installed Session's directory; anywhere else inside
          // the mount — a linked dependency's real location — stays
          // reachable, the behavior /1 Sessions had before containment.
          const workspaceRoot = tools.workspaceRoot;
          outOfBoundary =
            tools.retainedFileHistory !== undefined ||
            workspaceRoot === undefined ||
            escapesSession(
              path.relative(
                await realpathDeepestExisting(workspaceRoot),
                realTarget,
              ),
            );
        }
        outOfBoundary ||= Boolean(
          await this.ownsAnotherSessionDir?.(
            entry.reference.sessionId,
            realTarget,
            realDirectory,
          ),
        );
        if (outOfBoundary) {
          // A non-escaping target is judged too: a Session bound at the
          // mount root holds no private directory, so even a target spelled
          // inside it can belong to a sibling. The callback answers false
          // for any other caller's own-directory target before consulting a
          // single binding.
          throw new Error(
            `Path '${entry.input!['file_path'] as string}' is not within the Session working directory.`,
          );
        }
        if (buildError !== undefined) throw buildError;
      }
      if (entry.toolName === GlobTool.Name) {
        // Glob's own validation admits external paths, so the executor pins
        // the search to the Session's installed context: the workspace-wide
        // includeDirectories would otherwise reach sibling Sessions' files.
        const root = tools.directory;
        if (root === undefined)
          throw new ManagedToolUnavailableError(
            'Managed context directory is unavailable.',
          );
        // `pattern` is a second search root, and glob searches every brace
        // alternative: the same check as the harness refuses absolute/`..`
        // shapes and patterns too large to search before anything expands
        // them. The walk is contained regardless (`containmentRoot`).
        const pattern =
          typeof params['pattern'] === 'string' ? params['pattern'] : '';
        const { checkHostedGlobPattern, HOSTED_GLOB_TOO_COMPLEX } =
          await import('./hosted-glob-pattern.js');
        const check = checkHostedGlobPattern(pattern);
        if (check === 'too-complex') throw new Error(HOSTED_GLOB_TOO_COMPLEX);
        if (check === 'escapes') {
          throw new Error(
            'Glob pattern must stay within the Session working directory.',
          );
        }
        // Validation unescapes `path`, and `unescapePath` is not idempotent
        // for a real name that contains a backslash — so build first and
        // certify the spelling the walk consumes, exactly as the file arm
        // above does. Re-normalizing here instead would judge one string and
        // search another. A build failure is held for the same reason the
        // file arm holds one.
        let globBuildError: unknown;
        try {
          fileInvocation = runWithManagedToolContext(
            sessionId,
            promptId,
            toolCallId,
            () => tool.build(params),
            tools.projectDir,
            tools.sessionModel,
          );
        } catch (error) {
          globBuildError = error;
        }
        const requested =
          typeof params['path'] === 'string' ? params['path'].trim() : '';
        const resolved =
          requested === '' || requested === '.'
            ? root
            : path.resolve(root, requested);
        // Containment compares realpaths: a lexical compare cannot see a
        // symlink inside the Session context that leaves it.
        const realRoot = await realpathDeepestExisting(root);
        const realResolved = await realpathDeepestExisting(resolved);
        // The ownership arm belongs on the input as well as the output. A
        // Session bound at the mount root holds the whole mount as its
        // containment root, so the escape test alone admits a search over a
        // sibling's private estate and answers, per pattern, whether that
        // sibling holds a match — while the same caller's `read_file` of the
        // path is refused.
        if (
          escapesSession(path.relative(realRoot, realResolved)) ||
          (await this.ownsAnotherSessionDir?.(
            entry.reference.sessionId,
            realResolved,
            realRoot,
          ))
        ) {
          throw new Error(
            `Path '${requested}' is not within the Session working directory.`,
          );
        }
        if (globBuildError !== undefined) throw globBuildError;
        params['path'] = resolved;
      }
      let grepGuard:
        | {
            verify: (result: ToolResult) => Promise<ToolResult>;
          }
        | undefined;
      if (entry.toolName === GrepTool.Name) {
        if (tools.directory === undefined)
          throw new ManagedToolUnavailableError(
            'Managed context directory is unavailable.',
          );
        const { prepareManagedGrep } = await import(
          './managed-runtime-grep-guard.js'
        );
        const prepared = await prepareManagedGrep(
          tool,
          params,
          {
            signal: entry.controller.signal,
            sessionId: entry.reference.sessionId,
            root: tools.directory,
            ownsAnotherSessionDir: this.ownsAnotherSessionDir,
            siblingSessionDirsFor: this.options.siblingSessionDirsFor,
            realpathDeepestExisting,
            relativizeText: relativizeGlobText,
          },
          (action) =>
            runWithManagedToolContext(
              sessionId,
              promptId,
              toolCallId,
              action,
              tools.projectDir,
              tools.sessionModel,
            ),
        );
        if (!prepared)
          throw new ManagedToolUnavailableError(
            'Managed context directory is unavailable.',
          );
        fileInvocation = prepared.invocation;
        grepGuard = prepared;
      }
      if (
        entry.toolName === ShellTool.Name &&
        typeof params['directory'] === 'string' &&
        params['directory'] !== '' &&
        !tools.admitsDirectory(params['directory'])
      ) {
        throw new Error(
          `Directory '${params['directory']}' is not within any of the registered workspace directories.`,
        );
      }
      const createdPrs: CreatedSessionPr[] = [];
      const invoke = async () => {
        try {
          this.assertAdmissionOpen();
          return await runWithManagedToolContext(
            sessionId,
            promptId,
            toolCallId,
            () => {
              const invocation = fileInvocation ?? tool.build(params);
              invocationStarted = true;
              if (entry.measure) executionStartedAt = performance.now();
              if (entry.toolName === ShellTool.Name && tools.runShell)
                return tools.runShell(
                  params,
                  entry.controller.signal,
                  entry.captureSink,
                );
              const ledger = this.options.ledger;
              if (
                [ShellTool.Name, ManagedAutomationGateTool.Name].includes(
                  entry.toolName,
                )
              )
                ledger?.beginStart(entry.reference.callId);
              const trackGroup = (pid: number) => {
                if (!ledger) return;
                // Before any settle step of this call can run, the group is
                // durable for the host's sweeps: the pid leads the group.
                shellPgid = pid;
                try {
                  ledger.addGroup({
                    pgid: pid,
                    callId: entry.reference.callId,
                    startedAt: Date.now(),
                  });
                } catch (error) {
                  this.ledgerIntegrityFailed = true;
                  // A group that could not get into the ledger must not
                  // outlive the failure: stop it first, then let the call
                  // fail loudly instead of settling an outcome nothing
                  // recorded.
                  signalProcessGroup(pid, 'SIGKILL');
                  void ledger.waitForGroupExit(pid, CLOSE_SWEEP_TIMEOUT_MS);
                  throw error;
                }
              };
              if (entry.toolName === ShellTool.Name) {
                // The runtime receives the effective input after Hosted hooks.
                // Keep its command receipt while that protocol carries one input.
                return (invocation as ShellToolInvocation).execute(
                  entry.controller.signal,
                  undefined,
                  undefined,
                  ledger || entry.captureSink ? trackGroup : undefined,
                  undefined,
                  undefined,
                  entry.captureSink,
                  {
                    legacyCommandEcho: true,
                    onSessionPrCreated: (pr) => {
                      if (
                        createdPrs.length < 10 &&
                        !createdPrs.some((item) => item.url === pr.url)
                      ) {
                        createdPrs.push(pr);
                      }
                    },
                  },
                );
              }
              // A gate probe's command is a Shell's too: the same group
              // tracking stops what it leaves behind.
              if (entry.toolName === ManagedAutomationGateTool.Name && ledger) {
                return (
                  invocation as unknown as ManagedAutomationGateExecution
                ).execute(
                  entry.controller.signal,
                  undefined,
                  undefined,
                  trackGroup,
                );
              }
              return invocation.execute(entry.controller.signal);
            },
            tools.projectDir,
            tools.sessionModel,
            environment,
          );
        } finally {
          this.options.ledger?.endStart(entry.reference.callId);
          if (executionStartedAt !== undefined)
            executionDurationMs = Math.max(
              0,
              Math.floor(performance.now() - executionStartedAt),
            );
        }
      };
      const registeredHistory =
        tools.extensionAssets === true &&
        [ReadFileTool.Name, GlobTool.Name, GrepTool.Name].includes(
          entry.toolName,
        )
          ? undefined
          : this.fileHistories.get(entry.reference.sessionId);
      const history = tools.fileHistory ?? registeredHistory;
      const mutating = [WriteFileTool.Name, EditTool.Name].includes(
        entry.toolName,
      );
      if (
        (history &&
          (history.directory !== tools.directory ||
            (tools.fileHistory &&
              history.ownerSessionId !== entry.reference.sessionId) ||
            (registeredHistory && registeredHistory !== history))) ||
        (mutating && tools.retainedFileHistory && !tools.fileHistory)
      )
        throw new ManagedToolConflictError('File history binding conflicts.');
      let result: ToolResult;
      if (history && mutating) {
        let outcome: { result: ToolResult } | { error: unknown };
        let invoked = false;
        try {
          const file = path
            .relative(history.directory, params['file_path'] as string)
            .split(path.sep)
            .join('/');
          outcome = await history.execute(file, async () => {
            invoked = true;
            try {
              return { result: await invoke() };
            } catch (error) {
              return { error };
            }
          });
        } catch (error) {
          if (!invoked) throw error;
          // A post-execution history failure cannot prove the file outcome.
          this.transitionEntryState(entry, 'unknown');
          entry.lastSequence++;
          return;
        }
        if ('error' in outcome) throw outcome.error;
        result = outcome.result;
      } else {
        result = await invoke();
      }
      physicalOutcome = ManagedToolExecutor.isCancelRequested(entry)
        ? 'cancelled'
        : result.error
          ? 'error'
          : 'success';
      if (
        entry.toolName === ShellTool.Name &&
        isShellResultDisplay(result.returnDisplay)
      ) {
        const outcome = result.returnDisplay.outcome;
        physicalOutcome =
          outcome === 'completed'
            ? 'success'
            : outcome === 'cancelled'
              ? 'cancelled'
              : 'error';
      }
      nativeFileSucceeded =
        !result.error &&
        [ReadFileTool.Name, WriteFileTool.Name, EditTool.Name].includes(
          entry.toolName,
        );
      if (entry.measure && nativeFileSucceeded) {
        if (entry.toolName === ReadFileTool.Name)
          fileMeasurement = {
            operation: 'read',
            status: 'measured',
            modelLinesAdded: null,
            modelLinesRemoved: null,
            appliedLinesAdded: null,
            appliedLinesRemoved: null,
          };
        if ([WriteFileTool.Name, EditTool.Name].includes(entry.toolName)) {
          const display = result.returnDisplay;
          const diff =
            display &&
            typeof display === 'object' &&
            'originalContent' in display &&
            'newContent' in display &&
            'diffStat' in display
              ? display
              : undefined;
          const applied =
            diff &&
            !diff.originalContentTruncated &&
            !diff.newContentTruncated &&
            typeof diff.newContent === 'string' &&
            (typeof diff.originalContent === 'string' ||
              diff.originalContent === null)
              ? (
                  await import('@qwen-code/qwen-code-core/tools/diffOptions.js')
                ).getDiffStat(
                  '',
                  diff.originalContent ?? '',
                  diff.newContent,
                  diff.newContent,
                )
              : undefined;
          fileMeasurement = {
            operation: entry.toolName === EditTool.Name ? 'edit' : 'write',
            status: applied
              ? applied.model_added_lines === 0 &&
                applied.model_removed_lines === 0
                ? 'unchanged'
                : 'measured'
              : 'unmeasured',
            modelLinesAdded: diff?.diffStat?.model_added_lines ?? null,
            modelLinesRemoved: diff?.diffStat?.model_removed_lines ?? null,
            appliedLinesAdded: applied?.model_added_lines ?? null,
            appliedLinesRemoved: applied?.model_removed_lines ?? null,
          };
        }
      }
      if (entry.toolName === GlobTool.Name) {
        const root = tools.directory;
        if (root === undefined)
          throw new ManagedToolUnavailableError(
            'Managed context directory is unavailable.',
          );
        // Contain the OUTPUT, over glob's full collected set — not the
        // display slice: the header's count certifies every collected hit,
        // and a Session's own recent files systematically fill the slice,
        // so containing only `resultFilePaths` would certify a count drawn
        // from outside the boundary. Each hit is judged by its lexical path
        // plus its parent's realpath: realpathing the hit itself would
        // punish an ordinary outward symlink that is merely listed, while
        // the parent arm still refuses a file reached *through* a
        // symlinked directory.
        const resultPaths =
          (result as { collectedFilePaths?: unknown }).collectedFilePaths ??
          (result as { resultFilePaths?: unknown }).resultFilePaths;
        if (Array.isArray(resultPaths)) {
          const realRoot = await realpathDeepestExisting(root);
          const dirRealpaths = new Map<string, string>();
          const effectivePaths: string[] = [];
          for (const hit of resultPaths) {
            if (typeof hit !== 'string') continue;
            const parentDir = path.dirname(hit);
            const realParent =
              dirRealpaths.get(parentDir) ??
              (await realpathDeepestExisting(parentDir));
            dirRealpaths.set(parentDir, realParent);
            const effective = path.join(realParent, path.basename(hit));
            if (escapesSession(path.relative(realRoot, effective)))
              throw new Error(
                'Glob results must stay within the Session working directory.',
              );
            effectivePaths.push(effective);
          }
          if (
            effectivePaths.length > 0 &&
            (await this.ownsAnotherSessionDir?.(
              entry.reference.sessionId,
              effectivePaths,
              realRoot,
            ))
          ) {
            // The sibling-ownership arm carries the same message: it names
            // no hit, and a root-bound caller's effective boundary excludes
            // sibling estates even though they sit inside its own root.
            throw new Error(
              'Glob results must stay within the Session working directory.',
            );
          }
        }
        result = relativizeGlobResult(result, root);
      }
      if (grepGuard) result = await grepGuard.verify(result);
      // #15076: core turns a `todo_write` filesystem failure into a
      // success-shaped result whose text embeds the absolute runtime path,
      // which sits outside the Workspace the glob rewrite anchors on. Scrub
      // the runtime root itself before the result is durably committed.
      if (entry.toolName === TodoWriteTool.Name) {
        result = relativizeRuntimeResult(result);
      }
      if (entry.toolName === RecordArtifactTool.Name && directory) {
        const realRoot = await realpathDeepestExisting(directory);
        if (Array.isArray(result.artifacts) && result.artifacts.length > 0) {
          const resolvedArtifacts: string[] = [];
          for (const artifact of result.artifacts) {
            if (artifact.storage === 'workspace' && artifact.workspacePath) {
              const resolvedArtifact = await realpathDeepestExisting(
                path.resolve(directory, artifact.workspacePath),
              );
              if (escapesSession(path.relative(realRoot, resolvedArtifact)))
                throw new Error(
                  'Recorded artifact path must stay within the Session working directory.',
                );
              resolvedArtifacts.push(resolvedArtifact);
            }
          }
          if (
            resolvedArtifacts.length > 0 &&
            (await this.ownsAnotherSessionDir?.(
              entry.reference.sessionId,
              resolvedArtifacts,
              realRoot,
            ))
          )
            throw new Error(
              'Recorded artifact path must stay within the Session working directory.',
            );
        }
        result = relativizeGlobResult(
          relativizeGlobResult(result, realRoot),
          directory,
        );
      }
      if (
        (entry.toolName === WriteFileTool.Name ||
          entry.toolName === EditTool.Name) &&
        !result.error &&
        !ManagedToolExecutor.isCancelRequested(entry) &&
        !tools.retainedFileHistory &&
        directory &&
        typeof params['file_path'] === 'string' &&
        (!result.artifacts || result.artifacts.length === 0)
      ) {
        const { buildWorkspaceArtifactCandidateForDir } = await import(
          '@qwen-code/qwen-code-core/tools/artifact/workspace-auto-record.js'
        );
        const candidate = buildWorkspaceArtifactCandidateForDir(
          resolvedFileRoot ?? directory,
          resolvedFileTarget ?? params['file_path'],
          {
            skipRealpath: true,
            recordAsArtifact:
              typeof params['record_as_artifact'] === 'boolean'
                ? params['record_as_artifact']
                : undefined,
          },
        );
        if (candidate) {
          result = { ...result, artifacts: [candidate] };
        }
      }
      const basePayload = toPayload(
        result,
        ManagedToolExecutor.isCancelRequested(entry),
      );
      payload =
        basePayload.executionStatus === 'success' && createdPrs.length > 0
          ? { ...basePayload, createdPrs }
          : basePayload;
    } catch (error) {
      if (error instanceof ManagedExtensionExecutionUnknownError) {
        this.transitionEntryState(entry, 'unknown');
        entry.lastSequence++;
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      payload = {
        executionStatus:
          !invocationStarted &&
          this.isAdmissionSealed &&
          error instanceof ManagedToolUnavailableError
            ? 'not_started'
            : ManagedToolExecutor.isCancelRequested(entry)
              ? 'cancelled'
              : 'error',
        responseParts: [],
        error: {
          // A refused or failed glob reaches the model and the durable record
          // the same way its results do, so it is rewritten the same way. A
          // `todo_write` that throws carries the same runtime-root text.
          message:
            (entry.toolName === GlobTool.Name ||
              entry.toolName === GrepTool.Name ||
              entry.toolName === RecordArtifactTool.Name) &&
            tools.directory !== undefined
              ? relativizeGlobText(
                  relativizeGlobText(
                    message,
                    await realpathDeepestExisting(tools.directory).catch(
                      () => tools.directory!,
                    ),
                  ),
                  tools.directory,
                )
              : entry.toolName === TodoWriteTool.Name
                ? relativizeRuntimeText(message)
                : message,
        },
      };
    }
    if (entry.measure)
      entry.measurements = {
        protocol: 'managed-tool-measurements/1',
        executionDurationMs,
        executionOutcome: nativeFileSucceeded
          ? 'success'
          : !invocationStarted
            ? 'not_started'
            : (physicalOutcome ?? payload.executionStatus),
        file: fileMeasurement,
      };
    if (
      shellPgid !== undefined &&
      (entry.controller.signal.aborted || this.options.sshForegroundOnly) &&
      this.options.ledger
    ) {
      // SSH foreground completion also owns children left in this group by
      // an exited leader. Prove this call's group gone before settlement can
      // release Workspace ownership; failure keeps the outcome unknown.
      let state: ProcessLiveness = 'denied';
      try {
        const budget =
          this.options.groupEvidenceTimeoutMs ?? GROUP_EXIT_EVIDENCE_TIMEOUT_MS;
        state = this.options.sshForegroundOnly
          ? await this.options.ledger.stopGroup(shellPgid, budget)
          : await this.options.ledger.waitForGroupExit(shellPgid, budget);
      } catch (error) {
        debugLogger.warn(
          `Managed Runtime group-exit evidence failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (
        state !== 'gone' ||
        (this.options.sshForegroundOnly &&
          (this.options.ledger.hasIntegrityFailure ||
            this.ledgerIntegrityFailed))
      ) {
        if (this.options.sshForegroundOnly) this.ledgerIntegrityFailed = true;
        this.transitionEntryState(entry, 'unknown');
        entry.lastSequence++;
        return;
      }
    }
    if (entry.version === 3) {
      try {
        const finalized = await entry.captureSink!.finalize(
          payload.executionStatus,
          payload.responseParts,
          payload.error,
        );
        entry.v3Result =
          payload.createdPrs && payload.createdPrs.length > 0
            ? { ...finalized, createdPrs: payload.createdPrs }
            : finalized;
        if (
          Buffer.byteLength(
            JSON.stringify({
              protocolVersion: 3,
              toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
              state: 'settled',
              lastSequence: entry.lastSequence + 1,
              result: entry.v3Result,
            }),
          ) > MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES
        ) {
          entry.v3Result = {
            ...entry.v3Result,
            responseParts: [],
            error: { message: 'Managed Runtime tool preview exceeds 1 MiB.' },
          };
        }
        if (entry.v3Result.capture) {
          if (entry.capturePublisher!.finish) {
            await entry.capturePublisher!.finish(
              entry.captureSink!.identity,
              entry.v3Result,
            );
          } else if (entry.capturePublisher!.accept) {
            const receipt = await entry.capturePublisher!.accept(
              entry.captureSink!.identity,
              entry.v3Result,
            );
            entry.v3Result = {
              ...entry.v3Result,
              capture: {
                ...entry.v3Result.capture,
                deliveryStatus: receipt.deliveryStatus,
              },
            };
            entry.acknowledgement = {
              executionCallId: receipt.executionCallId,
              manifest: receipt.manifest,
              deliveryStatus: receipt.deliveryStatus,
              historyRevision: receipt.historyRevision,
            };
          }
        } else if (entry.v3Result.executionStatus === 'not_started') {
          await entry.capturePublisher!.discardWorkerRun?.(
            entry.v3Capture!.executionCallId,
          );
        }
      } catch {
        this.transitionEntryState(entry, 'unknown');
        entry.lastSequence++;
        return;
      }
      this.transitionEntryState(entry, 'settled');
      entry.lastSequence++;
      return;
    }
    entry.result = payload;
    this.transitionEntryState(entry, 'settled');
    entry.lastSequence += 1;
    // Status is the largest envelope because it also carries the sequence.
    if (
      Buffer.byteLength(
        JSON.stringify({ protocolVersion: 2, ...view(entry) }),
      ) > MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES
    ) {
      entry.result = {
        executionStatus:
          payload.executionStatus === 'cancelled' ? 'cancelled' : 'error',
        responseParts: [],
        error: { message: 'Managed Runtime tool result exceeds 1 MiB.' },
      };
    }
  }
}

function runWithManagedToolContext<T>(
  sessionId: string,
  promptId: string,
  toolCallId: string,
  action: () => T,
  projectDir?: string,
  sessionModel?: { readonly model: string; readonly identity?: string },
  environment?: ManagedShellEnvironment,
): T {
  // Keep `tools.sessionId` as `QWEN_CODE_SESSION_ID` so project-dir lookup
  // (`registerSessionProjectDir`) stays aligned with the Worker's tool set.
  // Also bind `projectDir` in ALS when available so LRU eviction of the cached
  // session registration during an in-flight call (e.g. awaiting capture
  // prepare) cannot cause a shell subprocess to fall back to the process-global
  // `QWEN_CODE_PROJECT_DIR` slot.
  // Always bind `reference.promptId` (`ma_turn.prompt_id`, which Runtime Broker
  // also enforces equal to `capture.turnId`) so foreground/background shells
  // and monitor watches observe the exact same turn/prompt identifier.
  const run = () =>
    sessionIdContext.run(sessionId, () =>
      promptIdContext.run(promptId, () =>
        toolCallIdContext.run(toolCallId, action),
      ),
    );
  const withEnvironment = environment
    ? () => managedShellEnvironmentContext.run(environment, run)
    : run;
  const withModel = sessionModel
    ? () => sessionModelContext.run(sessionModel, withEnvironment)
    : withEnvironment;
  return projectDir
    ? sessionProjectDirContext.run(projectDir, withModel)
    : withModel();
}

async function backgroundEnv(
  sessionId: string,
  promptId: string,
  toolCallId: string,
  projectDir?: string,
  sessionModel?: { readonly model: string; readonly identity?: string },
): Promise<NodeJS.ProcessEnv> {
  const { getShellContextEnvVars } = await import(
    '@qwen-code/qwen-code-core/services/shellContextEnv.js'
  );
  const env: NodeJS.ProcessEnv = {
    // The session/turn/call context every managed command in this Runtime
    // receives, resolved for this call: the worker serves many concurrent
    // calls across sessions, no ambient context runs on the v3 path, and the
    // process-global slot only ever reflects the first session created here.
    ...runWithManagedToolContext(
      sessionId,
      promptId,
      toolCallId,
      getShellContextEnvVars,
      projectDir,
      sessionModel,
    ),
  };
  for (const key of [
    'PATH',
    'HOME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'USER',
    'SHELL',
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return withManagedShellEnvironment(env);
}

function mcpView(view: ManagedMcpOperationView): ManagedToolInvocationView {
  return {
    state:
      view.state === 'running'
        ? 'executing'
        : view.state === 'outcome_unknown'
          ? 'unknown'
          : 'settled',
    lastSequence: view.state === 'running' ? 1 : 2,
    ...(view.state === 'settled' ? { result: mcpPayload(view) } : {}),
  };
}

function mcpPayload(view: ManagedMcpOperationView): ManagedToolResultPayload {
  const response = view.response;
  return {
    executionStatus: view.error
      ? ['managed_mcp_remote_error', 'managed_mcp_output_limit'].includes(
          view.error.code,
        )
        ? 'error'
        : 'not_started'
      : response?.['isError'] === true
        ? 'error'
        : 'success',
    responseParts: response ? [{ text: JSON.stringify(response) }] : [],
    ...(view.error
      ? { error: { type: view.error.code, message: view.error.code } }
      : {}),
  };
}

function v3View(entry: JournalEntry): ManagedToolV3View {
  return {
    state: entry.state,
    lastSequence: entry.lastSequence,
    ...(entry.state === 'settled' ? { result: entry.v3Result } : {}),
  };
}

async function join(
  entry: JournalEntry,
  reference: ManagedToolReference,
  toolName: string,
  inputJson: string,
): Promise<ManagedToolResultPayload> {
  if (!sameInvocation(entry, reference, toolName, inputJson)) {
    throw new ManagedToolConflictError(
      'Managed Runtime invocation identity conflicts.',
    );
  }
  await entry.promise;
  if (entry.state === 'unknown')
    throw new ManagedMcpToolUnknownError(
      'Managed Runtime tool outcome is unknown.',
    );
  return entry.result!;
}

function view(entry: JournalEntry): ManagedToolInvocationView {
  return {
    state: entry.state,
    lastSequence: entry.lastSequence,
    ...(entry.state === 'settled' ? { result: entry.result } : {}),
  };
}

function sameReference(
  left: ManagedToolReference,
  right: ManagedToolReference,
): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.promptId === right.promptId &&
    left.callId === right.callId &&
    left.argsDigest === right.argsDigest
  );
}

function sameCapture(
  left: LocalShellCaptureRequest['capture'] | undefined,
  right: LocalShellCaptureRequest['capture'],
): boolean {
  return (
    left?.tenantId === right.tenantId &&
    left.sessionId === right.sessionId &&
    left.turnId === right.turnId &&
    left.executionCallId === right.executionCallId &&
    left.bindingGeneration === right.bindingGeneration &&
    left.capturePolicy === right.capturePolicy
  );
}

function sameInvocation(
  entry: JournalEntry,
  reference: ManagedToolReference,
  toolName: string,
  inputJson: string,
): boolean {
  // An acknowledged entry holds no encoded input, so it matches nothing: a
  // repeat of its reference is a conflict, as the design refuses re-dispatch.
  return (
    entry.inputJson !== undefined &&
    sameReference(entry.reference, reference) &&
    entry.toolName === toolName &&
    entry.inputJson === inputJson
  );
}

/**
 * Glob results list absolute paths, but a Hosted model must not see the
 * Runtime host's physical layout: every path under the Session's installed
 * context becomes Workspace-relative, and the root itself becomes ".".
 */
export function relativizeGlobText(text: string, directory: string): string {
  return relativizeRootedText(text, path.resolve(directory));
}

/**
 * #15076: strip the Worker's runtime root, which sits outside the Workspace.
 * Core reports a `todo_write` filesystem failure inside a success-shaped
 * result, so the Workspace-rooted glob rewrite cannot reach that path.
 */
export function relativizeRuntimeText(text: string): string {
  return relativizeRootedText(text, path.resolve(Storage.getRuntimeBaseDir()));
}

/** The runtime root rides both of `todo_write`'s model-facing channels. */
function relativizeRuntimeResult(result: ToolResult): ToolResult {
  const next: ToolResult = { ...result };
  if (typeof next.llmContent === 'string') {
    next.llmContent = relativizeRuntimeText(next.llmContent);
  }
  if (typeof next.error?.message === 'string') {
    next.error = {
      ...next.error,
      message: relativizeRuntimeText(next.error.message),
    };
  }
  return next;
}

/** Strip an absolute root from model-facing text, at path-token boundaries. */
function relativizeRootedText(text: string, root: string): string {
  // A Session installed at the filesystem root is its own boundary: every
  // absolute path legitimately starts with it, so there is nothing to strip
  // and a one-character prefix would only eat separators (the echoed pattern
  // included).
  if (root === path.sep) return text;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  const escape = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // ponytail: strip the root only where it begins a path token. An unanchored
  // split/join also ate the separators of a nested directory whose name
  // repeats the root, fusing two real paths into one that does not exist.
  const tokenPrefix = new RegExp(`(?<![\\w./\\\\-])${escape(prefix)}`, 'g');
  // The bare-root rewrite needs the same leading boundary: without it a hit
  // whose text merely ends with the root string is truncated mid-token.
  const bareRoot = new RegExp(
    `(?<![\\w./\\-])${escape(root)}(?![/\\w.-])`,
    'g',
  );
  return text.replace(tokenPrefix, '').replace(bareRoot, '.');
}

/** Both of glob's model-facing channels carry paths, so both are rewritten. */
function relativizeGlobResult(
  result: ToolResult,
  directory: string,
): ToolResult {
  const next: ToolResult = { ...result };
  if (typeof next.llmContent === 'string') {
    next.llmContent = relativizeGlobText(next.llmContent, directory);
  }
  if (typeof next.error?.message === 'string') {
    next.error = {
      ...next.error,
      message: relativizeGlobText(next.error.message, directory),
    };
  }
  return next;
}

/** The relative-shape test every containment check shares. */
function escapesSession(relative: string): boolean {
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

/**
 * A create's leaf does not exist yet, so a bare realpath cannot see a symlink
 * mid-path (`peek/pwned.txt` through `peek -> ../web`): resolve the deepest
 * ancestor that does exist and re-attach the lexical tail below it. A dangling
 * link is resolved to its intended target before any tail is re-attached. A path
 * with no symlink in its ancestry keeps its lexical value, so the tool keeps
 * its own not-found answer rather than being accused as traversal; any
 * non-ENOENT failure to resolve is not something containment may assume away.
 */
export async function realpathDeepestExisting(
  candidate: string,
): Promise<string> {
  let resolved = candidate;
  const tail: string[] = [];
  try {
    for (;;) {
      try {
        return path.join(await realpath(resolved), ...tail);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
      // A dangling link exists even though realpath cannot resolve its leaf.
      try {
        if ((await lstat(resolved)).isSymbolicLink()) {
          resolved = path.resolve(
            await realpath(path.dirname(resolved)),
            await readlink(resolved),
          );
          continue;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
      const parent = path.dirname(resolved);
      if (parent === resolved) return path.join(resolved, ...tail);
      tail.unshift(path.basename(resolved));
      resolved = parent;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    throw new Error(`Path could not be resolved (${code ?? 'unknown error'}).`);
  }
}

const MANAGED_TOOL_RESULT_MAX_ARTIFACTS = 20;
const MANAGED_TOOL_RESULT_MAX_METADATA_KEYS = 64;

function sanitizeManagedToolArtifactMetadata(
  raw: ToolArtifact['metadata'],
): ToolArtifact['metadata'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;
  const bounded: Record<string, string | number | boolean | null> = {};
  let count = 0;
  for (const [key, value] of entries) {
    if (count >= MANAGED_TOOL_RESULT_MAX_METADATA_KEYS) break;
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      !(typeof value === 'number' && Number.isFinite(value))
    ) {
      continue;
    }
    bounded[key] = value;
    count++;
  }
  return count > 0 ? bounded : undefined;
}

function isOptionalArtifactString(
  record: Record<string, unknown>,
  key: string,
): boolean {
  return record[key] === undefined || typeof record[key] === 'string';
}

function isToolArtifactLike(value: unknown): value is ToolArtifact {
  if (typeof value !== 'object' || value === null) return false;
  const artifact = value as Record<string, unknown>;
  if (
    typeof artifact['title'] !== 'string' ||
    !isOptionalArtifactString(artifact, 'kind') ||
    !isOptionalArtifactString(artifact, 'storage') ||
    !isOptionalArtifactString(artifact, 'description') ||
    !isOptionalArtifactString(artifact, 'workspacePath') ||
    !isOptionalArtifactString(artifact, 'managedId') ||
    !isOptionalArtifactString(artifact, 'url') ||
    !isOptionalArtifactString(artifact, 'mimeType')
  ) {
    return false;
  }
  if (
    artifact['sizeBytes'] !== undefined &&
    (typeof artifact['sizeBytes'] !== 'number' ||
      !Number.isSafeInteger(artifact['sizeBytes']) ||
      artifact['sizeBytes'] < 0)
  ) {
    return false;
  }
  const metadata = artifact['metadata'];
  if (metadata !== undefined) {
    if (
      typeof metadata !== 'object' ||
      metadata === null ||
      Array.isArray(metadata)
    ) {
      return false;
    }
    if (
      !Object.values(metadata).every(
        (item) =>
          item === null ||
          typeof item === 'string' ||
          typeof item === 'boolean' ||
          (typeof item === 'number' && Number.isFinite(item)),
      )
    ) {
      return false;
    }
  }
  return true;
}

function sanitizeManagedToolArtifacts(
  raw: readonly ToolArtifact[] | undefined,
): ToolArtifact[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const result: ToolArtifact[] = [];
  for (const item of raw) {
    if (result.length >= MANAGED_TOOL_RESULT_MAX_ARTIFACTS) break;
    if (!isToolArtifactLike(item) || !item.title.trim()) continue;
    const metadata = sanitizeManagedToolArtifactMetadata(item.metadata);
    const sanitized: ToolArtifact = {
      title: item.title,
      ...(item.kind !== undefined ? { kind: item.kind } : {}),
      ...(item.storage !== undefined ? { storage: item.storage } : {}),
      ...(item.description !== undefined
        ? { description: item.description }
        : {}),
      ...(item.workspacePath !== undefined
        ? { workspacePath: item.workspacePath }
        : {}),
      ...(item.managedId !== undefined ? { managedId: item.managedId } : {}),
      ...(item.url !== undefined ? { url: item.url } : {}),
      ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
      ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(typeof item.updateOnly === 'boolean'
        ? { updateOnly: item.updateOnly }
        : {}),
    };
    result.push(sanitized);
  }
  return result.length > 0 ? result : undefined;
}

function expectedV3AckDeliveryStatus(
  result: ToolResultEnvelope | undefined,
): ToolResultAcknowledgement['deliveryStatus'] {
  return isDetachedStart(result) ? 'blocked' : 'committed';
}

/**
 * Detached launch handles (background Shell and Monitor watch) own no
 * capture publication of their own and are acknowledged with `blocked`
 * (#23170). Every other v3 call still requires `committed`.
 */
function isDetachedStart(result: ToolResultEnvelope | undefined): boolean {
  return (
    result?.executionStatus === 'success' &&
    result.capture?.captureStatus === 'detached' &&
    result.capture.manifest === null
  );
}

function toPayload(
  result: ToolResult,
  cancelRequested: boolean,
): ManagedToolResultPayload {
  const content = result.llmContent;
  const responseParts =
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : Array.isArray(content)
        ? content
        : [];
  const toolError = result.error;
  // A cancel the Runtime honored ends the invocation, whether the tool
  // surfaces the abort as an error or as a polite early result.
  if (cancelRequested) {
    return {
      executionStatus: 'cancelled',
      responseParts,
      ...(toolError
        ? {
            error: {
              message: toolError.message,
              ...(toolError.type ? { type: toolError.type } : {}),
            },
          }
        : {}),
    };
  }
  if (toolError) {
    return {
      executionStatus: 'error',
      responseParts,
      error: {
        message: toolError.message,
        ...(toolError.type ? { type: toolError.type } : {}),
      },
    };
  }
  const artifacts = sanitizeManagedToolArtifacts(result.artifacts);
  return {
    executionStatus: 'success',
    responseParts,
    ...(artifacts ? { artifacts } : {}),
  };
}
