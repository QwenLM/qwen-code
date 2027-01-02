/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PRIVATE_ROOT_CAPABILITY_DIGEST } from './managed-private-root.js';
import type { StagedDeliveries } from './hosted-staged-delivery-reader.js';
import { workerLabels } from './hosted-worker-environment.js';
import { parseManagedDeliveryEntry } from '@qwen-code/qwen-code-core/managed-runtime/managed-delivery-entry.js';
import {
  parseManagedRuntimeProviderResult,
  type DeliverableFileChunkOperation,
  type DeliverableFileChunkResult,
} from './managed-runtime-provider-protocol.js';
import type {
  RawFileHistoryOperation,
  HostedFileHistoryState,
} from './hosted-file-history-protocol.js';
import { createHash, randomUUID } from 'node:crypto';
import { getInternalTracePropagationHeaders } from '@qwen-code/qwen-code-core/telemetry/trace-context.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { ManagedSessionKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type {
  ToolResultCapture,
  ToolResultEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import { parseToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { LocalShellReceipt } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-session.js';
import type { ManagedToolResultPayload } from './managed-runtime-tool-executor.js';
import {
  parseManagedToolMeasurements,
  type ManagedToolMeasurements,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-measurements.js';
import { resolveManagedRuntimeBrokerBaseUrl } from './managed-runtime-broker-url.js';
import {
  WORKSPACE_CAPABILITY_DIGEST,
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  isMeasuredWorkspaceCapability,
} from './managed-workspace-activation.js';
import type {
  ManagedMcpControl,
  ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  parseHostedMcpServers,
  type HostedMcpServerPin,
} from './hosted-mcp-definitions.js';

export interface HostedPublishedMcpServer extends HostedMcpServerPin {
  readonly transport: 'stdio' | 'streamable-http' | 'sse';
}

import type {
  ManagedHookControl,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type {
  ManagedMonitorControl,
  ManagedMonitorOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-monitor-protocol.js';
import type { ManagedExtensionRuntimeControl } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import type { ManagedRuntimeSkillControl } from './managed-runtime-skill-source.js';
import {
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import type { ManagedSessionLifecycleAuthority } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';

export interface HostedWorkspaceBrokerOptions {
  baseUrl: string;
  token: string;
  requireTls?: boolean;
  lifecycleAuthority?: () => ManagedSessionLifecycleAuthority | undefined;
  /** Stops for the daemon's owed mount handbacks (#13800). */
  mountHandbacks?: Set<() => void>;
}

const BROKER_REQUEST_TIMEOUT_MS = 30_000;
/**
 * How long a Turn repeats a request that the Broker refuses over a held claim.
 * A lost Broker keeps its claim for `EmbeddedRuntimeBroker.LEASE` = 30 s, the
 * next recovery may take four times as long, and the last attempt needs its own
 * 30 s. The grants of the Turn's Hooks and tools outlive all of it.
 */
export const BROKER_CLAIM_WAIT_MS = 180_000;
const RETRY_DELAY_MS = 250;
const MAX_REPEAT_RETRY_DELAY_MS = 4_000;
/**
 * A retry is only worth issuing if the remaining budget covers a whole
 * contention attempt. The broker's own guard answers inside
 * `JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS = 5`, so a request admitted
 * with less than that left aborts on its own timeout before the broker can
 * return the contended 503 — turning a settled refusal into an unrelated
 * `TimeoutError` and an uncertain start.
 */
const CONTENTION_ATTEMPT_MARGIN_MS = 5_000;

function waitContentionRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hosted Workspace Broker response.');
  return value as Record<string, unknown>;
}

export class HostedWorkspaceBrokerRejection extends Error {
  constructor(
    readonly status: number,
    readonly code: unknown,
    readonly details?: Record<string, unknown>,
    readonly reason?: string,
  ) {
    super(`Runtime Broker returned HTTP ${status} (${String(code)}).`);
  }
}

/**
 * Whether the Broker refused a request over a held tenant guard or another
 * recovery of the Runtime binding. It checks both before it forwards the
 * request to the Worker, so a request refused this way started nothing.
 */
export function isBrokerContention(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    cause.status === 503 &&
    (cause.code === 'tenant_guard_contended' ||
      cause.code === 'runtime_reconcile_in_progress')
  );
}

/**
 * Whether the provider confirmed that the Runtime of this request is gone for
 * good, so that nothing of it runs any more. Without the confirmation the same
 * code only means that the Worker is lost, and it may still run.
 */
export function isRuntimeTerminated(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    cause.code === 'runtime_broker_runtime_lost' &&
    cause.details?.['terminated'] === true
  );
}

export class HostedWorkspaceBrokerTransportError extends Error {
  constructor(cause: TypeError | DOMException) {
    super(`Runtime Broker execution poll failed: ${cause.message}`, { cause });
  }
}

export function isBrokerTransportFailure(
  cause: unknown,
): cause is TypeError | DOMException {
  return (
    cause instanceof TypeError ||
    (cause instanceof DOMException && cause.name === 'TimeoutError')
  );
}

/**
 * Whether a request ended without an answer about the Worker: the connection
 * broke, no reply came in time, a proxy replied instead of the Broker, or the
 * Broker or its call to the Worker failed. The request may still have reached
 * the Worker, so only one that is safe to repeat may be sent again.
 */
export function isBrokerOutage(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerTransportError ||
    isBrokerTransportFailure(cause) ||
    cause instanceof SyntaxError ||
    (cause instanceof HostedWorkspaceBrokerRejection &&
      cause.status >= 500 &&
      !isBrokerContention(cause))
  );
}

/**
 * Until when a caller that waits `claimWaitMs` asks for a running tool again
 * after it got no answer. The last read needs its own 30 s, so a caller with
 * the plain request budget never asks again.
 */
const outageEnd = (answeredAt: number, claimWaitMs: number): number =>
  answeredAt + claimWaitMs - BROKER_REQUEST_TIMEOUT_MS;

export function isHostedFileHistoryRefusal(
  cause: unknown,
): cause is HostedWorkspaceBrokerRejection {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    ((cause.status === 409 &&
      cause.code === 'managed_runtime_provider_operation_failed') ||
      (cause.status === 400 &&
        cause.code === 'runtime_control_operation_invalid'))
  );
}

/** An External worker that restarted in place knows nothing of the Session and
 * refuses a file history request before it touches a file: without the context,
 * or, once that is installed again, without the binding. */
export function isRestartedWorkerRefusal(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    cause.status === 409 &&
    (cause.code === 'managed_context_unavailable' ||
      cause.code === 'managed_runtime_identity_conflict')
  );
}

/** No connection to the External worker opened, so it received nothing. */
export const RUNTIME_UNREACHABLE = 'managed_runtime_unreachable';

/** The execution states the Broker can report: the four live states it
 * answers for a record it tracks, `unknown` for a still-reconcilable
 * outcome gap, and `abandoned` for a record it fenced terminally (see
 * isTerminalUnknownRejection). The hosted recovery wire vocabulary is the
 * closed subset without `unknown` (see HostedRuntimeRecoveryExecutionState):
 * a new state here must be folded deliberately, or the client-side
 * validator rejects the whole report. */
export type HostedBrokerExecutionState =
  | 'prepared'
  | 'executing'
  | 'cancel_requested'
  | 'settled'
  | 'abandoned'
  | 'unknown';

/** Whether a reported execution state accounts for the outcome: a batch may
 * settle without a live writer only once every record reached `settled` or
 * `abandoned`. The live states (`prepared`, `executing`, `cancel_requested`)
 * and the still-reconcilable `unknown` gap are never accounted; a read that
 * returned nothing is the caller's own concern. Every site that answers "is
 * this outcome established" must go through this predicate so the set stays
 * in sync. */
export function isExecutionOutcomeAccounted(
  state: HostedBrokerExecutionState,
): state is 'settled' | 'abandoned' {
  return state === 'settled' || state === 'abandoned';
}

/** The Broker fences a record ABANDONED on loss evidence alone and marks the
 * terminal answer with details.terminal; the record proves no stop, it only
 * proves the outcome can never be observed again. */
export function isTerminalUnknownRejection(
  cause: unknown,
): cause is HostedWorkspaceBrokerRejection {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    cause.status === 409 &&
    cause.code === 'runtime_broker_execution_unknown' &&
    cause.details?.['terminal'] === true
  );
}

/**
 * The release-mount handback sweeps nothing (unlike the drain release), so it
 * refuses while any work is still live or unproven — background processes
 * included. Those refusals are the handback's "keep it attached, retry once it
 * settles" fence (R14-2): an owner closing non-terminally names them as
 * recovery-required instead of letting a raw rejection escape as a generic
 * close failure. The codes are the documented release-mount refusals
 * (docs/design/workspace-execution-mount-recovery-block-release.md). The 503
 * reconciliation answer joins them (R15-2): a Broker that restarted beside the
 * Harness holds no resident Session Context, so it proves nothing was handed
 * back — name it recovery-required (attached/retryable), exactly as the close's
 * held-Runtime drain already tolerates it, never read it as a successful handback.
 * The 409 admission_closed joins them (R15-2): a close, archive or delete racing
 * the handback owns the mount release through its own drain, so the detach backs
 * off attached/retryable instead of escaping as a generic close failure.
 */
export function fencedMountHandback(
  cause: unknown,
): cause is HostedWorkspaceBrokerRejection {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    ((cause.status === 409 &&
      (cause.code === 'runtime_session_busy' ||
        cause.code === 'runtime_session_conflict' ||
        cause.code === 'workspace_writer_unproven' ||
        cause.code === 'runtime_admission_closed')) ||
      (cause.status === 503 &&
        cause.code === 'runtime_reconciliation_required'))
  );
}

/** A recovery read asked the original Runtime once and still could not prove
 * whether the command committed. The caller reports the execution as unknown
 * and re-checks later; it must never dispatch the command again. */
export class HostedWorkspaceBrokerExecutionUnresolved extends Error {
  constructor() {
    super('Runtime execution outcome remains unknown after reconciliation.');
  }
}

export class HostedWorkspaceBroker {
  /** Runs before every request: the Session first sends the commits it holds. */
  beforeRequest?: () => Promise<void>;
  private extensionBinding?: { runtimeBindingId: string; generation: string };
  private readonly baseUrl: URL;
  private leaseAcquired = false;
  private capability?: string;
  private workspaceIsolated = false;
  private dispatchRuntime?: {
    initialBindingId: string;
    initialGeneration: string;
  };
  private readonly measuredResults = new Map<
    string,
    { measurements: ManagedToolMeasurements | null; resultDigest: string }
  >();

  releaseToolMeasurements(id: string): void {
    this.measuredResults.delete(id);
  }

  toolMeasurements(id: string) {
    return this.measuredResults.get(id);
  }

  private readToolResult(id: string, value: unknown): Record<string, unknown> {
    const result = object(value);
    const { diagnostics, ...base } = result;
    if (diagnostics !== undefined) {
      const metadata = object(diagnostics);
      if (
        metadata['protocolVersion'] !== 4 ||
        ![2, 3].includes(metadata['executionProtocol'] as number) ||
        Object.keys(metadata).sort().join(',') !==
          'executionProtocol,measurements,protocolVersion,resultDigest' ||
        typeof metadata['resultDigest'] !== 'string' ||
        !/^[0-9a-f]{64}$/.test(metadata['resultDigest'])
      )
        throw new Error('Invalid measured tool result.');
      this.measuredResults.set(id, {
        measurements:
          metadata['measurements'] === null
            ? null
            : parseManagedToolMeasurements(metadata['measurements']),
        resultDigest: metadata['resultDigest'],
      });
    }
    return base;
  }
  private capabilityResolution?: Promise<void>;
  provisionerKind?: string;
  mcpParkable = false;
  /** The external Worker declared that it supervises background work. */
  backgroundWork = false;
  private readonly identity: {
    harnessSessionId: string;
    runtimeSessionId: string;
  };
  runtime?: {
    bindingId: string;
    generation: string;
    workspaceGeneration: string;
  };

  get sharedLocalRuntime(): boolean {
    return this.workspaceIsolated && this.provisionerKind === 'local-process';
  }

  get externalPackageProcessRuntime(): boolean {
    return (
      this.workspaceIsolated &&
      this.provisionerKind === 'external-workspace' &&
      this.capability === MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST
    );
  }

  get runtimeSessionId(): string {
    return this.identity.runtimeSessionId;
  }

  get harnessSessionId(): string {
    return this.identity.harnessSessionId;
  }

  get acquired(): boolean {
    return this.leaseAcquired;
  }

  get capabilityDigest(): string {
    if (this.capability === undefined)
      throw new Error('Runtime capability is unavailable before resolution.');
    return this.capability;
  }

  constructor(
    private readonly options: HostedWorkspaceBrokerOptions,
    private readonly key: ManagedSessionKey,
    runtimeSessionId: string,
  ) {
    this.baseUrl = resolveManagedRuntimeBrokerBaseUrl(
      options.baseUrl,
      options.requireTls,
    );
    this.identity = { harnessSessionId: key.sessionId, runtimeSessionId };
  }

  async fileHistory(
    operation: Exclude<RawFileHistoryOperation, { action: 'rewind' }>,
  ): Promise<HostedFileHistoryState>;
  async fileHistory(
    operation: Extract<RawFileHistoryOperation, { action: 'rewind' }>,
  ): Promise<{
    state: HostedFileHistoryState;
    filesChanged: string[];
    filesFailed: string[];
    conflict: boolean;
  }>;
  async fileHistory(operation: RawFileHistoryOperation): Promise<
    | HostedFileHistoryState
    | {
        state: HostedFileHistoryState;
        filesChanged: string[];
        filesFailed: string[];
        conflict: boolean;
      }
  >;
  async fileHistory(operation: RawFileHistoryOperation): Promise<unknown> {
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    return parseManagedRuntimeProviderResult(operation, response['result'], {
      ...this.identity,
      turnKind: 'bootstrap',
    });
  }

  /** Reads one bounded chunk of a Workspace deliverable file outside the execution ledger. */
  async readDeliverableFileChunk(
    input: Omit<DeliverableFileChunkOperation, 'kind'>,
    signal?: AbortSignal,
  ): Promise<DeliverableFileChunkResult> {
    const operation: DeliverableFileChunkOperation = {
      kind: 'deliverable-file-chunk',
      ...input,
    };
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
      false,
      undefined,
      signal,
      signal,
    );
    return parseManagedRuntimeProviderResult(operation, response['result'], {
      ...this.identity,
      turnKind: 'bootstrap',
    }) as DeliverableFileChunkResult;
  }

  /** The binding the latest warm selected; each warm replaces it. */
  warmedRuntime?: { initialBindingId: string; initialGeneration: string };

  workerEnvironment?: ReturnType<typeof workerLabels>;

  async warm(): Promise<void> {
    this.warmedRuntime = undefined;
    this.workerEnvironment = undefined;
    const response = await this.harnessRequest('/runtimes:warm', {});
    if (response['runtime'] === undefined) return;
    this.readRuntime(response);
    this.workerEnvironment = workerLabels(response['workerEnvironment']);
    this.warmedRuntime = {
      initialBindingId: this.runtime!.bindingId,
      initialGeneration: this.runtime!.generation,
    };
  }

  async recordChildDispatch(promptId: string): Promise<void> {
    const runtime = this.runtime;
    if (!runtime) throw new Error('Missing child dispatch Runtime.');
    const response = await this.harnessRequest(
      '/runtimes:confirm-child-dispatch',
      {
        childPromptId: promptId,
        expectedBindingId: runtime.bindingId,
        expectedGeneration: runtime.generation,
      },
    );
    if (
      response['childPromptId'] !== promptId ||
      response['bindingId'] !== runtime.bindingId ||
      response['generation'] !== runtime.generation
    )
      throw new Error('The child dispatch Runtime was not recorded.');
    this.dispatchRuntime = {
      initialBindingId: runtime.bindingId,
      initialGeneration: runtime.generation,
    };
  }

  async resolveCapabilities(): Promise<void> {
    if (this.capability !== undefined) return;
    await (this.capabilityResolution ??= this.harnessRequest(
      '/runtimes:capabilities',
      {},
    )
      .then((response) => this.readRuntime(response))
      .catch((cause: unknown) => {
        this.capabilityResolution = undefined;
        throw cause;
      }));
  }

  /** With a `turnSignal`, the read is repeated while the Broker is out. */
  async readWorkspaceContext(turnSignal?: AbortSignal): Promise<{
    cwdRelative: string;
    contextRevision: string;
    projectRelative?: string;
  } | null> {
    const response = await (turnSignal
      ? this.repeatRequest(
          '/runtimes:capabilities',
          {},
          turnSignal,
          true,
          isBrokerOutage,
        )
      : this.harnessRequest('/runtimes:capabilities', {}));
    this.readRuntime(response);
    if (response['workspaceContext'] == null) return null;
    const context = object(response['workspaceContext']);
    const cwd = context['cwdRelative'];
    const revision = context['contextRevision'];
    const project = context['projectRelative'];
    if (
      !isRelativeDirectory(cwd) ||
      (project !== undefined && !isRelativeDirectory(project)) ||
      typeof revision !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(revision)
    )
      throw new Error('Invalid saved Workspace context.');
    return {
      cwdRelative: cwd,
      contextRevision: revision,
      ...(project === undefined ? {} : { projectRelative: project }),
    };
  }

  async mcpDefinitions(
    originalOwner = false,
  ): Promise<readonly HostedPublishedMcpServer[]> {
    const response = await this.harnessRequest(
      `/harness-sessions/${encodeURIComponent(this.key.sessionId)}/mcp-definitions`,
      originalOwner ? { runtimeSessionId: this.runtimeSessionId } : {},
    );
    const servers = response['servers'];
    if (!Array.isArray(servers) || servers.length > 128)
      throw new Error('Invalid published MCP definitions.');
    const identities = new Set<string>();
    return servers.map((value: unknown) => {
      const server = object(value);
      const { transport, ...pin } = server;
      const [parsed] = parseHostedMcpServers([pin]);
      const identity = `${parsed.serverId}\0${parsed.serverRevision}`;
      if (
        !['stdio', 'streamable-http', 'sse'].includes(String(transport)) ||
        identities.has(identity)
      )
        throw new Error('Invalid published MCP definition.');
      identities.add(identity);
      return {
        ...parsed,
        transport: transport as HostedPublishedMcpServer['transport'],
      };
    });
  }

  async authorizeLifecycle(): Promise<void> {
    if (this.options.lifecycleAuthority?.())
      await this.request('/runtimes:authorize-lifecycle', {});
  }

  // The latest acquire's mount claim, recorded before the request leaves
  // so that a reply lost after the grant still names it: only that claim
  // may hand the mount back, and any later acquire supersedes it (#13800).
  private claim?: string;

  mountClaim(): string | undefined {
    return this.claim;
  }

  async acquire(
    expected?:
      | { runtimeBindingId: string; generation: string }
      | { initialBindingId: string; initialGeneration: string },
  ): Promise<void> {
    // A child must run on the generation it acknowledged, even when a later
    // warm selected another.
    if (!expected || 'initialBindingId' in expected)
      expected = this.dispatchRuntime ?? expected;
    this.claim = randomUUID();
    const response = await this.request('/tool-sessions:acquire', {
      turnKind: 'bootstrap',
      mountClaimId: this.claim,
      ...(expected && 'initialBindingId' in expected
        ? {
            expectedBindingId: expected.initialBindingId,
            expectedGeneration: expected.initialGeneration,
          }
        : expected
          ? {
              recoveryBindingId: expected.runtimeBindingId,
              recoveryGeneration: expected.generation,
            }
          : {}),
    });
    if (response['acquired'] !== true)
      throw new Error('Runtime did not acquire the Session.');
    this.readRuntime(response);
    this.mcpParkable = response['mcpParkable'] === true;
    this.backgroundWork = response['backgroundWork'] === true;
    this.leaseAcquired = true;
  }

  private readRuntime(response: Record<string, unknown>): void {
    const scope = object(response['scope']);
    if (
      scope['tenantId'] !== this.key.tenantId ||
      scope['workspaceId'] !== this.key.workspaceId ||
      (scope['capabilityDigest'] !== WORKSPACE_CAPABILITY_DIGEST &&
        scope['capabilityDigest'] !== MEASURED_WORKSPACE_CAPABILITY_DIGEST &&
        scope['capabilityDigest'] !==
          MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST &&
        scope['capabilityDigest'] !==
          MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST &&
        scope['capabilityDigest'] !==
          MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST &&
        !(
          (scope['capabilityDigest'] === PRIVATE_ROOT_CAPABILITY_DIGEST ||
            scope['capabilityDigest'] === EXTERNAL_SHELL_CAPABILITY_DIGEST) &&
          scope['isolationClass'] === 'session'
        ) &&
        !(
          scope['capabilityDigest'] === RESIDENT_WORKSPACE_CAPABILITY_DIGEST &&
          scope['isolationClass'] === 'workspace'
        )) ||
      (this.capability !== undefined &&
        this.capability !== scope['capabilityDigest'])
    )
      throw new Error(
        'Hosted Workspace Broker scope does not match the saved Session.',
      );
    this.capability = scope['capabilityDigest'] as string;
    const runtime = response['runtime'];
    if (runtime !== undefined) {
      const binding = object(runtime);
      const generation = String(binding['generation']);
      const workspaceGeneration = String(scope['workspaceGeneration']);
      if (
        typeof binding['bindingId'] !== 'string' ||
        !/^[1-9][0-9]{0,18}$/u.test(generation) ||
        !/^[1-9][0-9]{0,18}$/u.test(workspaceGeneration)
      )
        throw new Error('Runtime Broker binding is invalid.');
      if (
        this.runtime?.bindingId !== binding['bindingId'] ||
        this.runtime.generation !== generation ||
        this.runtime.workspaceGeneration !== workspaceGeneration
      )
        this.workerEnvironment = undefined;
      this.runtime = {
        bindingId: binding['bindingId'],
        generation,
        workspaceGeneration,
      };
      if (
        binding['provisionerKind'] !== undefined &&
        (typeof binding['provisionerKind'] !== 'string' ||
          binding['provisionerKind'].length === 0)
      )
        throw new Error('Runtime Broker provider is invalid.');
      this.provisionerKind = binding['provisionerKind'] as string | undefined;
      this.workspaceIsolated = scope['isolationClass'] === 'workspace';
    }
  }

  /** Phase 3b: set by the latest registerPublisher when the worker signals
   * it owns the background capture and Monitor policy. */
  observationOwned = false;
  observedRuns: Readonly<Record<string, number>> = {};

  async registerPublisher(
    publisher: {
      url: string;
      token: string;
    },
    writerGeneration?: number,
  ): Promise<string> {
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}:publisher`,
      {
        publisher,
        ...(writerGeneration !== undefined ? { writerGeneration } : {}),
      },
    );
    const generation = response['bindingGeneration'];
    if (
      response['installed'] !== true ||
      typeof generation !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(generation) ||
      BigInt(generation) > 2n ** 63n - 1n
    ) {
      throw new Error('Runtime did not install the original Shell publisher.');
    }
    this.observationOwned = response['observation'] === true;
    const rawRuns = response['observedRuns'];
    if (rawRuns && typeof rawRuns === 'object' && !Array.isArray(rawRuns)) {
      const parsed: Record<string, number> = {};
      for (const [id, seq] of Object.entries(
        rawRuns as Record<string, unknown>,
      )) {
        const value = Number(seq);
        if (Number.isSafeInteger(value) && value >= 0) {
          parsed[id] = value;
        }
      }
      this.observedRuns = parsed;
    } else {
      this.observedRuns = {};
    }
    return generation;
  }

  async detachPublisher(
    writerGeneration: number,
    appliedThrough?: Readonly<Record<string, number>>,
  ): Promise<void> {
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/publisher/detach`,
      {
        writerGeneration,
        ...(appliedThrough ? { appliedThrough } : {}),
      },
    );
    if (response['detached'] !== true) {
      throw new Error('Runtime did not detach the Shell publisher.');
    }
  }

  async listStagedDeliveries(writer: {
    readonly writerId: string;
    readonly writerGeneration: number;
  }): Promise<StagedDeliveries> {
    const response = await this.request(
      `/harness-sessions/${encodeURIComponent(this.key.sessionId)}/staged-deliveries/list`,
      {
        writerId: writer.writerId,
        writerGeneration: writer.writerGeneration,
      },
      true,
      16 * 1024 * 1024,
    );
    const entries = response['entries'];
    // An older Broker never gives a background run up.
    const givenUp = response['givenUp'] ?? [];
    if (
      !Array.isArray(entries) ||
      !Array.isArray(givenUp) ||
      !givenUp.every((id) => typeof id === 'string')
    ) {
      throw new Error('Runtime Broker staged deliveries response is invalid.');
    }
    return { entries: entries.map(parseManagedDeliveryEntry), givenUp };
  }

  async acknowledgeStagedDeliveries(
    writer: {
      readonly writerId: string;
      readonly writerGeneration: number;
    },
    executionCallId: string,
    throughSeq: number,
  ): Promise<void> {
    const response = await this.harnessRequest(
      `/harness-sessions/${encodeURIComponent(this.key.sessionId)}/staged-deliveries/acknowledge`,
      {
        writerId: writer.writerId,
        writerGeneration: writer.writerGeneration,
        executionCallId,
        throughSeq,
      },
    );
    if (response['acknowledged'] !== true) {
      throw new Error('Runtime Broker did not acknowledge staged deliveries.');
    }
  }

  /** An aborted `turnSignal` ends the repeats of the reservation. */
  async prepare(
    callId: string,
    digest: string,
    inputDigest?: string,
    turnId = this.identity.runtimeSessionId,
    turnSignal?: AbortSignal,
  ): Promise<string> {
    const reservation = {
      idempotencyKey: `${this.identity.runtimeSessionId}:${callId}`,
      turnId,
      toolCallId: callId,
      requestDigest: digest,
      reference: {
        sessionId: this.identity.runtimeSessionId,
        promptId: turnId,
        callId,
        argsDigest: digest,
        ...(isMeasuredWorkspaceCapability(this.capability ?? '')
          ? { resultProtocol: 4 }
          : {}),
        ...(inputDigest ? { runtimeProtocol: 3, inputDigest } : {}),
      },
    };
    const response = await this.repeatRequest(
      '/executions:prepare',
      reservation,
      turnSignal,
    );
    const id = response['executionCallId'];
    if (
      typeof id !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(id) ||
      object(response['status'])['state'] !== 'prepared'
    )
      throw new Error(
        'Hosted Workspace Broker did not reserve a fresh execution.',
      );
    return id;
  }

  /**
   * A reservation that may already be settled: the managed automation gate
   * derives its call id from the occurrence, so a retried fire prepares the
   * same key again. The Broker answers a terminal record under that key
   * with the identical reference as that record, and this reads its settled
   * result back instead of refusing the non-fresh state as `prepare` does.
   */
  async prepareReplayable(
    callId: string,
    digest: string,
  ): Promise<{
    executionCallId: string;
    settled?: ManagedToolResultPayload;
  }> {
    const reservation = {
      idempotencyKey: `${this.identity.runtimeSessionId}:${callId}`,
      turnId: this.identity.runtimeSessionId,
      toolCallId: callId,
      requestDigest: digest,
      reference: {
        sessionId: this.identity.runtimeSessionId,
        promptId: this.identity.runtimeSessionId,
        callId,
        argsDigest: digest,
      },
    };
    let response: Record<string, unknown>;
    try {
      response = await this.request('/executions:prepare', reservation);
    } catch (cause) {
      if (
        !(cause instanceof TypeError) &&
        !(cause instanceof DOMException && cause.name === 'TimeoutError')
      )
        throw cause;
      response = await this.request('/executions:prepare', reservation);
    }
    const id = response['executionCallId'];
    if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(id))
      throw new Error('Hosted Workspace Broker did not name the execution.');
    const status = object(response['status']);
    if (status['state'] === 'prepared') return { executionCallId: id };
    if (status['state'] === 'settled') {
      return {
        executionCallId: id,
        settled: settledResult({
          ...status,
          result: this.readToolResult(id, status['result']),
        }),
      };
    }
    throw new Error(
      'Hosted Workspace Broker answered a reservation that is neither fresh nor settled.',
    );
  }

  async prepareV3(
    callId: string,
    argsDigest: string,
    requestDigest: string,
    publicationId: string,
    turnId: string,
    turnSignal: AbortSignal,
  ): Promise<{
    executionCallId: string;
    runtimeBindingId: string;
    bindingGeneration: string;
  }> {
    const response = await this.repeatRequest(
      '/executions:prepare',
      {
        idempotencyKey: `${this.identity.runtimeSessionId}:${callId}`,
        // One pair, two axes, same as the publisher registration: the
        // logical turn id on the checkpoint axis (the reserve's reference
        // and the persisted execution must both carry it, or the
        // publication store's `execution.turnId == reference.promptId`
        // refuses), the mapped Runtime Session on the execution axis.
        turnId,
        toolCallId: callId,
        requestDigest,
        toolProtocol: 'v3',
        publicationId,
        reference: {
          sessionId: this.identity.runtimeSessionId,
          promptId: turnId,
          callId,
          argsDigest,
          ...(isMeasuredWorkspaceCapability(this.capability ?? '')
            ? { resultProtocol: 4 }
            : {}),
        },
      },
      turnSignal,
    );
    const executionCallId = response['executionCallId'];
    const runtimeBindingId = response['runtimeBindingId'];
    const bindingGeneration = response['bindingGeneration'];
    if (
      typeof executionCallId !== 'string' ||
      typeof runtimeBindingId !== 'string' ||
      typeof bindingGeneration !== 'string' ||
      !/^[1-9][0-9]{0,18}$/u.test(bindingGeneration) ||
      object(response['status'])['state'] !== 'prepared'
    )
      throw new Error(
        'Hosted Broker did not reserve the original Tool v3 execution.',
      );
    return { executionCallId, runtimeBindingId, bindingGeneration };
  }

  async executeV3(
    id: string,
    payloadJson: string,
    publicationId: string,
    publicationToken: string,
    signal: AbortSignal,
  ): Promise<ToolResultEnvelope> {
    const path = `/executions/${encodeURIComponent(id)}`;
    let response: Record<string, unknown> | undefined;
    let cancellationSent = false;
    let startUncertain = false;
    let startAttempts = 0;
    let preparedObservations = 0;
    let resumable = false;
    let resumedAt = 0;
    const definiteStartFailure = (failure: unknown): boolean =>
      failure instanceof HostedWorkspaceBrokerRejection &&
      ([400, 401, 403, 404, 409].includes(failure.status) ||
        (failure.status === 501 &&
          failure.code === 'runtime_tool_v3_unsupported') ||
        (!signal.aborted && isBrokerContention(failure)));
    if (!signal.aborted) {
      startAttempts++;
      try {
        response = await this.claimRequest(
          `${path}:start`,
          {
            payloadJson,
            publicationId,
            publicationToken,
          },
          BROKER_CLAIM_WAIT_MS,
          signal,
        );
      } catch (failure) {
        if (definiteStartFailure(failure)) throw failure;
        startUncertain = true;
      }
    }
    const deadline = Date.now() + 30 * 60_000;
    let answeredAt = Date.now();
    while (Date.now() < deadline) {
      const cancelling = signal.aborted && !cancellationSent;
      try {
        if (cancelling) {
          cancellationSent = true;
          response = await this.claimRequest(
            `${path}:cancel`,
            {},
            BROKER_CLAIM_WAIT_MS,
          );
        } else if (resumable) {
          // The Broker that started the command is gone. Only this grant lets
          // another one move the output; it never starts the command again.
          resumedAt = Date.now();
          response = await this.claimRequest(
            `${path}:start`,
            { payloadJson, publicationId, publicationToken },
            BROKER_CLAIM_WAIT_MS,
            cancellationSent ? undefined : signal,
          );
        }
        resumable = false;
        response ??= await this.pollExecution(
          path,
          BROKER_CLAIM_WAIT_MS,
          cancellationSent ? undefined : signal,
        );
      } catch (cause) {
        // An abort ended the repeats of a refused read, so the cancel is due.
        if (!cancellationSent && signal.aborted && isBrokerContention(cause))
          continue;
        if (
          !isBrokerOutage(cause) ||
          Date.now() >= outageEnd(answeredAt, BROKER_CLAIM_WAIT_MS)
        )
          throw cause;
        // An unanswered cancel may never have arrived, so it is due again.
        if (cancelling) cancellationSent = false;
        response = undefined;
        await delay(RETRY_DELAY_MS);
        continue;
      }
      answeredAt = Date.now();
      if (response['executionCallId'] !== id)
        throw new Error('Tool v3 execution identity changed.');
      const status = object(response['status']);
      if (status['state'] === 'settled') {
        const result = this.readToolResult(id, status['result']);
        if (
          !['success', 'error', 'cancelled', 'not_started'].includes(
            String(result['executionStatus']),
          ) ||
          !Array.isArray(result['responseParts'])
        )
          throw new Error('Tool v3 result is invalid.');
        return result as unknown as ToolResultEnvelope;
      }
      if (status['state'] === 'prepared' && startUncertain && !signal.aborted) {
        preparedObservations++;
        if (preparedObservations >= 10) {
          if (startAttempts >= 3)
            throw new Error('Tool v3 start was not confirmed.');
          startAttempts++;
          preparedObservations = 0;
          try {
            response = await this.claimRequest(
              `${path}:start`,
              {
                payloadJson,
                publicationId,
                publicationToken,
              },
              BROKER_CLAIM_WAIT_MS,
              signal,
            );
            startUncertain = false;
          } catch (failure) {
            if (definiteStartFailure(failure)) throw failure;
            response = undefined;
          }
          continue;
        }
      }
      if (
        !['prepared', 'executing', 'cancel_requested'].includes(
          String(status['state']),
        )
      )
        throw new Error('Tool v3 execution outcome is unknown.');
      resumable =
        response['resumable'] === true && Date.now() - resumedAt >= 2_000;
      response = undefined;
      await delay(100);
    }
    throw new Error('Tool v3 execution exceeded its observation deadline.');
  }

  async execute(
    id: string,
    payloadJson: string,
    signal: AbortSignal,
    observationMs = 120_000,
    waitForUnknown = false,
    reconcileUnknownOnce = false,
    claimWaitMs = BROKER_REQUEST_TIMEOUT_MS,
  ): Promise<
    ManagedToolResultPayload & { capture?: ToolResultCapture | null }
  > {
    const path = `/executions/${encodeURIComponent(id)}`;
    let response: Record<string, unknown> | undefined;
    if (!signal.aborted) {
      try {
        response = await this.claimRequest(
          `${path}:start`,
          { payloadJson },
          claimWaitMs,
          signal,
        );
      } catch (error) {
        if (
          error instanceof HostedWorkspaceBrokerRejection &&
          ((error.status === 409 &&
            (error.code === 'runtime_idempotency_conflict' ||
              error.code === 'runtime_execution_conflict')) ||
            // A payload the Broker refused to parse never became an
            // invocation, so no poll can turn it into a reply.
            (error.status === 400 &&
              error.code === 'runtime_payload_invalid') ||
            (!signal.aborted && isBrokerContention(error)))
        )
          throw error;
        // A lost start reply is not permission to start another invocation.
      }
    }
    return this.observe(
      id,
      signal,
      observationMs,
      waitForUnknown,
      reconcileUnknownOnce,
      response,
      claimWaitMs,
    );
  }

  /** Waits for the result of an execution without ever starting it. */
  async observe(
    id: string,
    signal: AbortSignal,
    observationMs = 120_000,
    waitForUnknown = false,
    reconcileUnknownOnce = false,
    response?: Record<string, unknown>,
    claimWaitMs = BROKER_REQUEST_TIMEOUT_MS,
  ): Promise<
    ManagedToolResultPayload & { capture?: ToolResultCapture | null }
  > {
    const path = `/executions/${encodeURIComponent(id)}`;
    let cancellationSent = false;
    let reconciledUnknown = false;
    const end = Date.now() + observationMs;
    let answeredAt = Date.now();
    while (Date.now() < end) {
      const cancelling = signal.aborted && !cancellationSent;
      try {
        if (cancelling) {
          cancellationSent = true;
          response = await this.claimRequest(`${path}:cancel`, {}, claimWaitMs);
        }
        response ??= await this.pollExecution(
          waitForUnknown ? `${path}?reconcile=true` : path,
          claimWaitMs,
          cancellationSent ? undefined : signal,
        );
      } catch (cause) {
        // An abort ended the repeats of a refused read, so the cancel is due.
        if (!cancellationSent && signal.aborted && isBrokerContention(cause))
          continue;
        const transportFailed =
          cause instanceof HostedWorkspaceBrokerTransportError ||
          isBrokerTransportFailure(cause);
        const unanswered = isBrokerOutage(cause);
        // An unanswered cancel may never have arrived, so it is due again.
        if (cancelling && unanswered) cancellationSent = false;
        const stillUnknown =
          cause instanceof HostedWorkspaceBrokerRejection &&
          cause.status === 409 &&
          cause.code === 'runtime_broker_execution_unknown' &&
          !isTerminalUnknownRejection(cause);
        if (reconcileUnknownOnce && stillUnknown && !reconciledUnknown) {
          // The durable record is UNKNOWN: ask the original Runtime once for
          // the evidence that decides the command. A settled answer is the
          // observation; anything else is an outcome the takeover reports as
          // unknown, so it never waits on the gap or dispatches the command
          // again.
          reconciledUnknown = true;
          try {
            response = await this.pollExecution(`${path}?reconcile=true`);
          } catch (asked) {
            if (
              asked instanceof HostedWorkspaceBrokerRejection &&
              asked.status === 409 &&
              asked.code === 'runtime_broker_execution_unknown' &&
              !isTerminalUnknownRejection(asked)
            )
              throw new HostedWorkspaceBrokerExecutionUnresolved();
            throw asked;
          }
          if (object(response['status'])['state'] !== 'settled')
            throw new HostedWorkspaceBrokerExecutionUnresolved();
        } else if (
          (waitForUnknown && (stillUnknown || transportFailed)) ||
          (unanswered &&
            Date.now() <
              Math.min(
                end - RETRY_DELAY_MS,
                outageEnd(answeredAt, claimWaitMs),
              ))
        ) {
          response = undefined;
          await delay(RETRY_DELAY_MS);
          continue;
        } else {
          throw cause;
        }
      }
      answeredAt = Date.now();
      if (response['executionCallId'] !== id)
        throw new Error('Runtime execution identity changed.');
      const status = object(response['status']);
      if (status['state'] === 'settled') {
        const result = this.readToolResult(id, status['result']);
        if (
          !['success', 'error', 'cancelled', 'not_started'].includes(
            String(result['executionStatus']),
          ) ||
          (result['executionStatus'] === 'success' &&
            !Array.isArray(result['responseParts'])) ||
          (result['responseParts'] !== undefined &&
            !Array.isArray(result['responseParts'])) ||
          (result['artifacts'] !== undefined &&
            !Array.isArray(result['artifacts']))
        )
          throw new Error('Runtime execution result is invalid.');
        return {
          ...result,
          responseParts: result['responseParts'] ?? [],
        } as unknown as ManagedToolResultPayload;
      }
      if (
        !(waitForUnknown && status['state'] === 'unknown') &&
        !['prepared', 'executing', 'cancel_requested'].includes(
          String(status['state']),
        )
      )
        throw new Error('Runtime execution outcome is unknown.');
      response = undefined;
      await delay(waitForUnknown ? 250 : 50);
    }
    throw new Error(
      'Runtime execution did not settle within its observation window.',
    );
  }

  async cancel(id: string): Promise<void> {
    await this.request(`/executions/${encodeURIComponent(id)}:cancel`, {});
  }

  /**
   * Requests a cancel and answers the execution's state as the Broker holds
   * it afterwards: a terminal record stays as it settled, so the answer can
   * be the receipt of a run the cancel came too late for.
   */
  async cancelReading(
    id: string,
  ): Promise<{ state: string; settled?: ManagedToolResultPayload }> {
    const response = await this.request(
      `/executions/${encodeURIComponent(id)}:cancel`,
      {},
    );
    const status = object(response['status']);
    const state = String(status['state']);
    return state === 'settled'
      ? {
          state,
          settled: settledResult({
            ...status,
            result: this.readToolResult(id, status['result']),
          }),
        }
      : { state };
  }

  async control(
    operation: ManagedMcpControl,
  ): Promise<ManagedMcpOperationView> {
    const envelope = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    const result = object(envelope['result']);
    if (
      result['operationId'] !==
        (operation.kind === 'mcp-status' || operation.kind === 'mcp-cancel'
          ? operation.targetOperationId
          : operation.operationId) ||
      !['running', 'settled', 'outcome_unknown'].includes(
        String(result['state']),
      )
    )
      throw new Error('Runtime MCP response identity is invalid.');
    return result as unknown as ManagedMcpOperationView;
  }

  /**
   * Repeats a refused control for up to `budgetMs`. An aborted `retrySignal`
   * stops the repeats, never a request in flight.
   */
  async hookControl(
    operation: ManagedHookControl,
    budgetMs?: number,
    retrySignal?: AbortSignal,
  ): Promise<ManagedHookOperationView> {
    const envelope = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
      false,
      undefined,
      retrySignal,
      undefined,
      budgetMs,
    );
    const result = object(envelope['result']);
    if (
      result['operationId'] !==
        (operation.kind === 'hook-status' || operation.kind === 'hook-cancel'
          ? operation.targetOperationId
          : operation.operationId) ||
      !['running', 'settled', 'outcome_unknown'].includes(
        String(result['state']),
      )
    )
      throw new Error('Runtime Hook response identity is invalid.');
    return result as unknown as ManagedHookOperationView;
  }

  async extensionControl(
    operation: ManagedExtensionRuntimeControl,
  ): Promise<Record<string, unknown>> {
    return this.runtimeMetadataControl(operation);
  }

  async skillControl(
    operation: ManagedRuntimeSkillControl,
  ): Promise<Record<string, unknown>> {
    return this.runtimeMetadataControl(operation);
  }

  private async runtimeMetadataControl(
    operation: ManagedExtensionRuntimeControl | ManagedRuntimeSkillControl,
  ): Promise<Record<string, unknown>> {
    const envelope = await this.request(
      `/harness-sessions/${encodeURIComponent(this.key.sessionId)}/extensions/control`,
      {
        operation,
        ...(this.extensionBinding
          ? {
              expectedRuntimeBindingId: this.extensionBinding.runtimeBindingId,
              expectedRuntimeGeneration: this.extensionBinding.generation,
            }
          : {}),
      },
      true,
      8 * 1024 * 1024,
    );
    this.readRuntime(envelope);
    this.extensionBinding = {
      runtimeBindingId: this.runtime!.bindingId,
      generation: this.runtime!.generation,
    };
    const result = object(envelope['result']);
    if (result['operationId'] !== operation.operationId)
      throw new Error('Runtime extension response identity is invalid.');
    return result;
  }

  async extensionCommand(
    operation: import('@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js').ManagedExtensionCommandControl,
  ): Promise<Record<string, unknown>> {
    const envelope = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    const result = object(envelope['result']);
    if (
      result['operationId'] !== operation.operationId ||
      !['running', 'settled', 'outcome_unknown'].includes(
        String(result['state']),
      )
    )
      throw new Error('Runtime extension command response is invalid.');
    return result;
  }

  expectExtensionRuntime(expected: {
    runtimeBindingId: string;
    generation: string;
  }): void {
    this.extensionBinding = expected;
  }

  /**
   * #13896: one watch's maintenance through the client route. A watch
   * answers running, exited or unknown — never the Hook/MCP settlement
   * states — and only `exited` with its evidence proves the watch ended.
   */
  async monitorControl(
    operation: ManagedMonitorControl,
  ): Promise<ManagedMonitorOperationView> {
    const envelope = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    const result = object(envelope['result']);
    if (
      result['operationId'] !== operation.targetOperationId ||
      !['running', 'exited', 'unknown'].includes(String(result['state'])) ||
      (result['state'] === 'exited' && !result['evidence'])
    )
      throw new Error('Runtime Monitor response is invalid.');
    return result as unknown as ManagedMonitorOperationView;
  }

  async acknowledgeV3(
    id: string,
    receipt: {
      executionCallId: string;
      manifest: unknown;
      deliveryStatus: 'committed' | 'blocked';
      historyRevision: number | null;
    },
  ): Promise<void> {
    const response = await this.request(
      `/executions/${encodeURIComponent(id)}:acknowledge`,
      { receipt },
    );
    if (
      response['acknowledged'] !== true ||
      response['executionCallId'] !== id ||
      object(response['status'])['state'] !== 'settled'
    )
      throw new Error('Original Tool v3 ACK was not confirmed.');
  }

  /**
   * Read-only execution state. Only a definitive not-found resolves to
   * undefined; an unknown outcome is not proof that execution stopped, and a
   * terminally abandoned record reaches the caller as the distinct
   * `abandoned` state rather than folding into that sentinel. A settled
   * record also names its result's execution status.
   *
   * `reconcile` is the recovery read: it asks the original Runtime once about
   * an UNKNOWN record instead of answering a state nobody refreshes. A
   * settled answer becomes observable; anything the Runtime still cannot
   * prove keeps the record's UNKNOWN.
   */
  async status(
    id: string,
    options: { reconcile?: boolean; includeResult?: boolean } = {},
  ): Promise<
    | {
        state: HostedBrokerExecutionState;
        executionStatus?: string;
        settled?: ManagedToolResultPayload;
      }
    | undefined
  > {
    let response: Record<string, unknown>;
    const path = `/executions/${encodeURIComponent(id)}`;
    try {
      response = await this.request(
        options.reconcile === true ? `${path}?reconcile=true` : path,
      );
    } catch (cause) {
      if (cause instanceof HostedWorkspaceBrokerRejection) {
        if (
          cause.status === 404 &&
          cause.code === 'runtime_execution_not_found'
        )
          return undefined;
        if (
          cause.status === 409 &&
          cause.code === 'runtime_broker_execution_unknown'
        )
          // The terminal marker distinguishes a fenced ABANDONED record from
          // a still-reconcilable UNKNOWN; only the latter may yet be running.
          return {
            state: isTerminalUnknownRejection(cause) ? 'abandoned' : 'unknown',
          };
      }
      throw cause;
    }
    if (response['executionCallId'] !== id)
      throw new Error('Runtime execution identity changed.');
    const status = object(response['status']);
    const state = status['state'];
    if (
      typeof state !== 'string' ||
      !['prepared', 'executing', 'cancel_requested', 'settled'].includes(state)
    )
      throw new Error('Runtime execution outcome is unknown.');
    const result = status['result'];
    if (state === 'settled' && options.includeResult) {
      const settled = settledResult({
        result: this.readToolResult(id, result),
      });
      return { state, executionStatus: settled.executionStatus, settled };
    }
    if (
      state === 'settled' &&
      result &&
      typeof result === 'object' &&
      !Array.isArray(result)
    ) {
      this.readToolResult(id, result);
    }
    const executionStatus =
      state === 'settled' &&
      typeof result === 'object' &&
      result !== null &&
      typeof (result as Record<string, unknown>)['executionStatus'] === 'string'
        ? ((result as Record<string, unknown>)['executionStatus'] as string)
        : undefined;
    return {
      state: state as HostedBrokerExecutionState,
      ...(executionStatus === undefined ? {} : { executionStatus }),
    };
  }

  /** The Runtime Session that runs an execution of this Harness Session, or
   * undefined when the Broker cannot name it (an older one has no such route). */
  async executionOwner(id: string): Promise<string | undefined> {
    let response: Record<string, unknown>;
    try {
      response = await this.request(
        `/harness-sessions/${encodeURIComponent(this.key.sessionId)}/executions/${encodeURIComponent(id)}`,
        undefined,
        true,
      );
    } catch (cause) {
      if (
        cause instanceof HostedWorkspaceBrokerRejection &&
        cause.status === 404
      )
        return undefined;
      throw cause;
    }
    const owner = response['runtimeSessionId'];
    if (
      response['executionCallId'] !== id ||
      typeof owner !== 'string' ||
      hostedRuntimeSessionId(owner) !== owner
    )
      throw new Error('Runtime execution owner is invalid.');
    return owner;
  }

  async readSettledShellResult(
    id: string,
  ): Promise<
    { bindingGeneration: string; result: ToolResultEnvelope } | undefined
  > {
    let response: Record<string, unknown>;
    try {
      response = await this.request(`/executions/${encodeURIComponent(id)}`);
    } catch (cause) {
      if (
        cause instanceof HostedWorkspaceBrokerRejection &&
        cause.status === 404 &&
        cause.code === 'runtime_execution_not_found'
      )
        return undefined;
      throw cause;
    }
    const generation = response['bindingGeneration'];
    const bindingId = response['runtimeBindingId'];
    const status = object(response['status']);
    if (
      response['protocolVersion'] !== 1 ||
      response['harnessSessionId'] !== this.identity.harnessSessionId ||
      response['runtimeSessionId'] !== this.identity.runtimeSessionId ||
      response['executionCallId'] !== id ||
      typeof bindingId !== 'string' ||
      !bindingId ||
      typeof generation !== 'string' ||
      !/^[1-9][0-9]{0,18}$/u.test(generation) ||
      BigInt(generation) > 2n ** 63n - 1n ||
      status['state'] !== 'settled'
    ) {
      throw new Error(
        'Original Shell result is not settled under its binding.',
      );
    }
    const result = this.readToolResult(id, status['result']);
    if (!('capture' in result)) {
      const error = 'error' in result ? object(result['error']) : undefined;
      if (
        Object.keys(result).some(
          (key) => !['executionStatus', 'responseParts', 'error'].includes(key),
        ) ||
        typeof result['executionStatus'] !== 'string' ||
        !['success', 'error', 'cancelled', 'not_started'].includes(
          result['executionStatus'],
        ) ||
        !Array.isArray(result['responseParts']) ||
        (error &&
          (Object.keys(error).some(
            (key) => !['message', 'type'].includes(key),
          ) ||
            typeof error['message'] !== 'string' ||
            !error['message'] ||
            ('type' in error &&
              (typeof error['type'] !== 'string' || !error['type']))))
      )
        throw new Error('Legacy Shell result is invalid.');
      return undefined;
    }
    return {
      bindingGeneration: generation,
      result: parseToolResultEnvelope(result),
    };
  }

  /**
   * Read-only never-started proof component for one background dispatch. A
   * definitive not-found is terminal evidence only after the caller has
   * established that no pending start can still admit the process row, such
   * as a reload boundary or a successful Broker cancellation barrier.
   */
  async backgroundProcessStatus(
    executionCallId: string,
  ): Promise<{ state: string } | undefined> {
    return this.status(`${executionCallId}:process`);
  }

  /** An aborted `turnSignal` ends the repeats of the acknowledgement. */
  async acknowledge(
    id: string,
    receipt: LocalShellReceipt,
    turnSignal?: AbortSignal,
  ): Promise<void> {
    // The acknowledgement runs after every durable record is committed, so
    // a lost reply is replayed the way prepare() replays its reservation:
    // the runtime deduplicates an identical receipt.
    const response = await this.repeatRequest(
      `/executions/${encodeURIComponent(id)}:acknowledge`,
      {
        receipt: {
          executionCallId: receipt.executionCallId,
          manifest: receipt.manifest,
          deliveryStatus: receipt.deliveryStatus,
          historyRevision: receipt.historyRevision,
        },
      },
      turnSignal,
    );
    if (
      response['executionCallId'] !== id ||
      response['acknowledged'] !== true
    ) {
      throw new Error(
        'Runtime did not acknowledge the original Shell receipt.',
      );
    }
  }

  /**
   * #13930 R1-2: the read-only inventory of this Harness Session's Runtime
   * Sessions that a live hold row still pins — the read a reloaded Harness
   * makes to restore the close's drain obligation after a restart.
   */
  async activeHoldRuntimeSessionIds(): Promise<string[]> {
    const response = await this.harnessRequest(
      '/tool-sessions:active-holds',
      {},
    );
    const ids = response['heldRuntimeSessionIds'];
    if (
      !Array.isArray(ids) ||
      ids.some(
        // The close's drain re-maps each entry through
        // hostedRuntimeSessionId, so the answer must already sit in its
        // idempotent path-safe shape; anything else would drain wrong. The
        // fixed-point check asks that mapping directly rather than copying
        // its predicate, so the two can never drift apart (#13986 R1-6).
        (id) => typeof id !== 'string' || hostedRuntimeSessionId(id) !== id,
      )
    )
      throw new Error('Runtime Broker active-holds answer is invalid.');
    return ids;
  }

  async release(
    options?:
      | { bindingId: string; generation: string; readonly drain?: boolean }
      | { readonly drain?: boolean },
  ): Promise<void> {
    const expected = options && 'bindingId' in options ? options : undefined;
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}:release`,
      {
        ...(expected
          ? {
              cleanupBindingId: expected.bindingId,
              cleanupGeneration: expected.generation,
            }
          : {}),
        ...(options?.drain === true ? { drain: true } : {}),
      },
    );
    if (response['released'] !== true)
      throw new Error('Runtime Session release is unconfirmed.');
    this.leaseAcquired = false;
  }

  async drain(mountClaimId: string): Promise<void> {
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}:drain`,
      { mountClaimId },
    );
    if (response['drained'] !== true)
      throw new Error('Runtime Session drain is unconfirmed.');
  }

  // Frees only the Workspace execution mount: unlike release(), the
  // Runtime Session keeps its READY identity for the recovery fleet — a
  // recovery-blocked turn hands its mount back through here (#13800),
  // never through a full release, whose RELEASED-forever verdict would
  // strand the Session's later runtime recovery outright.
  async releaseMount(mountClaimId: string): Promise<void> {
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}:release-mount`,
      { mountClaimId },
    );
    if (response['mountReleased'] !== true)
      throw new Error('Runtime Session mount release is unconfirmed.');
  }

  /**
   * Harness-scoped routes carry and answer no Runtime Session identity:
   * the request omits the id and the response check skips its echo, so a
   * new harness-scoped caller cannot forget to exempt itself (#13986 R1-5).
   */
  private harnessRequest(
    path: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request(path, body, true);
  }

  /**
   * Repeats a refused request for up to `claimWaitMs`. An aborted `turnSignal`
   * stops the repeats, never a request in flight.
   */
  private claimRequest(
    path: string,
    body: Record<string, unknown> | undefined,
    claimWaitMs?: number,
    turnSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.request(
      path,
      body,
      false,
      undefined,
      turnSignal,
      undefined,
      claimWaitMs,
    );
  }

  /**
   * Repeats a request that the Broker deduplicates while `repeats` accepts its
   * failure, by default until it gets an answer, for up to
   * `BROKER_CLAIM_WAIT_MS` over all attempts. An aborted `turnSignal` ends the
   * repeats, never a request in flight.
   */
  private async repeatRequest(
    path: string,
    body: Record<string, unknown>,
    turnSignal?: AbortSignal,
    harnessScoped = false,
    repeats: (cause: unknown) => boolean = isBrokerTransportFailure,
  ): Promise<Record<string, unknown>> {
    const end = Date.now() + BROKER_CLAIM_WAIT_MS;
    let gap = RETRY_DELAY_MS;
    for (;;) {
      try {
        return await this.request(
          path,
          body,
          harnessScoped,
          undefined,
          turnSignal,
          undefined,
          end - Date.now(),
        );
      } catch (cause) {
        if (
          !repeats(cause) ||
          turnSignal?.aborted ||
          Date.now() >= end - BROKER_REQUEST_TIMEOUT_MS
        )
          throw cause;
        const remaining = end - BROKER_REQUEST_TIMEOUT_MS - Date.now();
        const wait = Math.min(
          Math.max(1, Math.round(gap * (0.5 + 0.5 * Math.random()))),
          Math.max(1, remaining),
        );
        await waitContentionRetry(wait, turnSignal);
        if (turnSignal?.aborted) throw cause;
        gap = Math.min(gap * 2, MAX_REPEAT_RETRY_DELAY_MS);
      }
    }
  }

  private async pollExecution(
    path: string,
    claimWaitMs?: number,
    turnSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.claimRequest(path, undefined, claimWaitMs, turnSignal);
    } catch (cause) {
      if (isBrokerTransportFailure(cause))
        throw new HostedWorkspaceBrokerTransportError(cause);
      throw cause;
    }
  }

  private async request(
    path: string,
    body?: Record<string, unknown>,
    harnessScoped = false,
    maximumResponseBytes = 2 * 1024 * 1024,
    retrySignal?: AbortSignal,
    requestSignal?: AbortSignal,
    budgetMs = BROKER_REQUEST_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    await this.beforeRequest?.();
    const deadline = Date.now() + budgetMs;
    for (;;) {
      requestSignal?.throwIfAborted();
      const timeout = AbortSignal.timeout(
        Math.max(1, Math.min(BROKER_REQUEST_TIMEOUT_MS, deadline - Date.now())),
      );
      const url = new URL(`/internal/runtime-broker/v1${path}`, this.baseUrl);
      const fields = {
        protocolVersion: 1,
        requestId: randomUUID(),
        ...(harnessScoped
          ? { harnessSessionId: this.identity.harnessSessionId }
          : this.identity),
        ...body,
      };
      if (!body)
        for (const [key, value] of Object.entries(fields))
          url.searchParams.set(key, String(value));
      const authority = this.options.lifecycleAuthority?.();
      const response = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${this.options.token}`,
          'Content-Type': 'application/json',
          ...getInternalTracePropagationHeaders(),
          ...(authority
            ? {
                'X-Qwen-Lifecycle-Operation-Id': authority.operationId,
                'X-Qwen-Lifecycle-Claim-Generation': String(
                  authority.claimGeneration,
                ),
              }
            : {}),
        },
        ...(body ? { body: JSON.stringify(fields) } : {}),
        redirect: 'error',
        signal: requestSignal
          ? AbortSignal.any([timeout, requestSignal])
          : timeout,
      });
      if (!response.body) throw new Error('Runtime Broker returned no body.');
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.length;
          if (length > maximumResponseBytes) {
            await reader.cancel();
            throw new Error('Runtime Broker response exceeds its limit.');
          }
          chunks.push(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
      const parsed = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (!response.ok) {
        const details = parsed['details'];
        const rejection = new HostedWorkspaceBrokerRejection(
          response.status,
          parsed['code'],
          details && typeof details === 'object' && !Array.isArray(details)
            ? (details as Record<string, unknown>)
            : undefined,
          typeof parsed['error'] === 'string' ? parsed['error'] : undefined,
        );
        if (
          isBrokerContention(rejection) &&
          parsed['retryable'] === true &&
          !retrySignal?.aborted &&
          !requestSignal?.aborted &&
          deadline - Date.now() > CONTENTION_ATTEMPT_MARGIN_MS
        ) {
          const sleepSignal =
            retrySignal && requestSignal
              ? AbortSignal.any([retrySignal, requestSignal])
              : (retrySignal ?? requestSignal);
          await waitContentionRetry(RETRY_DELAY_MS, sleepSignal);
          // A late retry timer can also leave too little budget for the next
          // attempt to be answered inside the broker's guard window, where it
          // would abort on its own timeout and turn a confirmed refusal into
          // an uncertain start.
          if (
            !retrySignal?.aborted &&
            !requestSignal?.aborted &&
            deadline - Date.now() > CONTENTION_ATTEMPT_MARGIN_MS
          ) {
            continue;
          }
        }
        throw rejection;
      }
      if (
        parsed['protocolVersion'] !== 1 ||
        parsed['harnessSessionId'] !== this.key.sessionId ||
        // Harness-scoped routes answer no Runtime Session identity.
        (!harnessScoped &&
          parsed['runtimeSessionId'] !== this.identity.runtimeSessionId)
      )
        throw new Error('Runtime Broker response identity changed.');
      return parsed;
    }
  }
}

function isRelativeDirectory(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !value.includes('://') &&
    !value.split('/').some((part) => !part || part === '..') &&
    ![...value].some((character) => character.codePointAt(0)! < 32)
  );
}

/** The settled result of an execution status, in Tool v2's shape. */
function settledResult(
  status: Record<string, unknown>,
): ManagedToolResultPayload {
  const result = object(status['result']);
  if (
    !['success', 'error', 'cancelled', 'not_started'].includes(
      String(result['executionStatus']),
    ) ||
    (result['responseParts'] !== undefined &&
      !Array.isArray(result['responseParts'])) ||
    (result['artifacts'] !== undefined && !Array.isArray(result['artifacts']))
  )
    throw new Error('Runtime execution result is invalid.');
  return {
    ...result,
    responseParts: result['responseParts'] ?? [],
  } as unknown as ManagedToolResultPayload;
}

/**
 * The Broker admits only path-safe Runtime Session ids, while a wake
 * turn's id is an input id (`arun_…:input`, `<monitor>:notify:<n>`):
 * such an id is mapped to a stable path-safe digest instead of being
 * refused at acquire. The mapped form is path-safe itself, so layering
 * this over an id that was already mapped stays idempotent.
 */
export function hostedRuntimeSessionId(promptId: string): string {
  return /^[A-Za-z0-9._-]{1,512}$/.test(promptId) &&
    promptId !== '.' &&
    !promptId.includes('..')
    ? promptId
    : `wake-${createHash('sha256').update(promptId).digest('hex')}`;
}
