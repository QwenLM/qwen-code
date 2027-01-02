/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cliInvocationArgs } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { PRIVATE_ACP_CAPABILITY_ENV } from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import {
  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
} from '@qwen-code/qwen-code-core/utils/conversations-runtime-marker.js';
import {
  EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV,
} from '../permission/externalToolGuard.js';
import type { ChildHeapPolicy } from './child-heap-policy.js';
import type { NdJsonStreamLimits } from './ndJsonStream.js';
import type {
  ProcessRegistry,
  TrackedChildProcess,
} from './process-registry.js';

export const PRIVATE_ACP_STANDBY_TOKEN_ENV =
  'QWEN_CODE_PRIVATE_ACP_STANDBY_TOKEN';
export const PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV =
  'QWEN_CODE_PRIVATE_DIRECT_BIND_BOOTSTRAP';
export const PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV =
  'QWEN_CODE_PRIVATE_RELAUNCH_ENV_PROVENANCE';
export const ACP_STANDBY_READY_MARKER = 'qwenAcpStandbyReady';
export const ACP_STANDBY_BIND_MARKER = 'qwenAcpStandbyBind';
export const ACP_STANDBY_BOUND_MARKER = 'qwenAcpStandbyBound';

export const ACP_STANDBY_MAX_CONTROL_LINE_BYTES = 64 * 1024;

const DEFAULT_INITIAL_WARMUP_DELAY_MS = 1_500;
const DEFAULT_REPLENISH_DELAY_MS = 500;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_CLAIM_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1_000;
const DEFAULT_BASE_BACKOFF_MS = 2_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
const DEFAULT_RECOVERY_PROBE_COOLDOWN_MS = 60_000;

const PER_CHANNEL_PRIVATE_ENV_KEYS: ReadonlySet<string> = new Set([
  PRIVATE_ACP_CAPABILITY_ENV,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
  PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV,
]);

const PROTOTYPE_POLLUTION_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const PROTECTED_STANDBY_ENV_KEYS: ReadonlySet<string> = new Set([
  ...PER_CHANNEL_PRIVATE_ENV_KEYS,
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  'EXTERNAL_TOOL_GUARD_TOKEN',
  'QWEN_SERVER_TOKEN',
  'QWEN_DAEMON_TOKEN',
  'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
  'QWEN_CODE_SIMPLE',
  'QWEN_CLI_ENTRY',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
]);

/**
 * Env keys that must never be overridden or deleted via a standby bind frame
 * (enforced identically on both the daemon parent and the standby ACP child).
 */
export function isProtectedStandbyEnvKey(key: string): boolean {
  if (key.length === 0 || key.includes('=') || key.includes('\0')) {
    return true;
  }
  if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
    return true;
  }
  const normalized = process.platform === 'win32' ? key.toUpperCase() : key;
  if (normalized === PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV) {
    return false;
  }
  if (
    normalized.startsWith('PRIVATE_') ||
    normalized.startsWith('QWEN_CODE_PRIVATE_') ||
    normalized.startsWith('LD_') ||
    normalized.startsWith('DYLD_') ||
    PROTECTED_STANDBY_ENV_KEYS.has(normalized)
  ) {
    return true;
  }
  return false;
}

export type StandbyReplenishMode = 'always' | 'idle' | 'never';

export type StandbyClaimResult =
  | 'hit'
  | 'miss_not_ready'
  | 'miss_fingerprint'
  | 'miss_error';

export interface StandbyExtensionPin {
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
}

export interface StandbyModelSpec {
  readonly provider?: string;
  readonly model?: string;
  readonly mode?: string;
}

export interface AcpStandbyBindPayload {
  readonly [ACP_STANDBY_BIND_MARKER]: 1;
  readonly token: string;
  readonly cwd: string;
  readonly privateParentCapability?: string;
  readonly conversationsRuntime?: boolean;
  readonly externalToolGuard?: typeof EXTERNAL_TOOL_GUARD_REQUIRED_VALUE;
  readonly externalToolGuardProvider?: typeof EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE;
  readonly envOverrides?: Readonly<Record<string, string | null>>;
  readonly standbyOnlyLightweightBootstrap?: boolean;
  readonly compiledIndexPath?: string;
  readonly extensionPins?: readonly StandbyExtensionPin[];
  readonly modelSpec?: StandbyModelSpec;
}

export interface AcpStandbyFingerprintInput {
  readonly execPath: string;
  readonly cliEntry: string;
  readonly nodeArgs: readonly string[];
  readonly cliArgs: readonly string[];
  readonly childEnv: Readonly<NodeJS.ProcessEnv>;
  readonly pipeLimits?: NdJsonStreamLimits;
}

/**
 * Deterministic SHA-256 compatibility digest for a standby ACP child launch.
 * Any difference in executable, CLI entry, node/CLI args, pipe limits, or
 * post-scrub environment (outside the 5 per-channel private capability keys)
 * produces a different digest and causes claim to fall back to cold spawn.
 */
export function computeStandbyFingerprint(
  input: AcpStandbyFingerprintInput,
): string {
  const hash = createHash('sha256');
  const updateField = (label: string, value: string) => {
    hash.update(label);
    hash.update('\0');
    hash.update(String(Buffer.byteLength(value, 'utf8')));
    hash.update(':');
    hash.update(value);
    hash.update('\0');
  };

  updateField('execPath', input.execPath);
  updateField('cliEntry', input.cliEntry);
  updateField('nodeArgs', JSON.stringify(input.nodeArgs));
  updateField('cliArgs', JSON.stringify(input.cliArgs));
  updateField(
    'pipeLimits',
    input.pipeLimits
      ? JSON.stringify({
          maxFrameBytes: input.pipeLimits.maxFrameBytes,
          maxQueuedMessages: input.pipeLimits.maxQueuedMessages,
          maxQueuedBytes: input.pipeLimits.maxQueuedBytes,
          queueSaturationGraceMs:
            input.pipeLimits.queueSaturationGraceMs ?? null,
        })
      : 'none',
  );

  const envEntries = Object.entries(input.childEnv)
    .filter(
      ([key, value]) =>
        value !== undefined && !PER_CHANNEL_PRIVATE_ENV_KEYS.has(key),
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  for (const [key, value] of envEntries) {
    updateField(`env:${key}`, value!);
  }
  return hash.digest('hex');
}

export interface StandbyClaimCapabilities {
  readonly privateParentCapability?: string;
  readonly conversationsRuntime?: boolean;
  readonly externalToolGuard?: typeof EXTERNAL_TOOL_GUARD_REQUIRED_VALUE;
  readonly externalToolGuardProvider?: typeof EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE;
}

export function extractStandbyClaimCapabilities(
  childEnvOverrides?: Readonly<Record<string, string | undefined>>,
): StandbyClaimCapabilities {
  if (!childEnvOverrides) return {};
  const privateParentCapability =
    typeof childEnvOverrides[PRIVATE_ACP_CAPABILITY_ENV] === 'string' &&
    childEnvOverrides[PRIVATE_ACP_CAPABILITY_ENV].length > 0
      ? childEnvOverrides[PRIVATE_ACP_CAPABILITY_ENV]
      : undefined;
  const conversationsRuntime =
    childEnvOverrides[PRIVATE_CONVERSATIONS_RUNTIME_ENV] ===
    PRIVATE_CONVERSATIONS_RUNTIME_ENABLE;
  const externalToolGuard =
    childEnvOverrides[PRIVATE_EXTERNAL_TOOL_GUARD_ENV] ===
    EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      ? EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      : undefined;
  const externalToolGuardProvider =
    childEnvOverrides[PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV] ===
    EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      ? EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      : undefined;
  return {
    ...(privateParentCapability !== undefined
      ? { privateParentCapability }
      : {}),
    ...(conversationsRuntime ? { conversationsRuntime: true } : {}),
    ...(externalToolGuard ? { externalToolGuard } : {}),
    ...(externalToolGuardProvider ? { externalToolGuardProvider } : {}),
  };
}

export interface StandbyStderrSink {
  onData: (chunk: string) => void;
  onEnd: () => void;
}

export interface ClaimedStandbyChild {
  readonly child: ChildProcess;
  readonly trackedChild: TrackedChildProcess;
  readonly switchStderrSink: (next: StandbyStderrSink) => void;
}

export interface StandbyClaimRequest {
  readonly fingerprint: string;
  readonly workspaceCwd: string;
  readonly capabilities: StandbyClaimCapabilities;
  readonly signal?: AbortSignal;
  readonly directBind?: boolean;
  readonly targetChildEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly standbyOnlyLightweightBootstrap?: boolean;
  readonly compiledIndexPath?: string;
  readonly extensionPins?: readonly StandbyExtensionPin[];
  readonly modelSpec?: StandbyModelSpec;
}

export interface StandbyLaunchSpec {
  readonly execPath: string;
  readonly cliEntry: string;
  readonly nodeArgs: readonly string[];
  readonly cliArgs: readonly string[];
  readonly childEnv: Readonly<NodeJS.ProcessEnv>;
  readonly standbyCwd: string;
  readonly pipeLimits?: NdJsonStreamLimits;
}

export interface StandbyChannelPoolOptions {
  readonly processRegistry: ProcessRegistry;
  readonly resolveLaunchSpec: () => StandbyLaunchSpec | undefined;
  readonly childHeapPolicy?: ChildHeapPolicy;
  readonly onDiagnosticLine?: (
    line: string,
    level?: 'info' | 'warn' | 'error',
  ) => void;
  readonly createStandbyStderrSink?: (
    pid: number | undefined,
  ) => StandbyStderrSink;
  readonly initialWarmupDelayMs?: number;
  readonly replenishDelayMs?: number;
  readonly readyTimeoutMs?: number;
  readonly claimTimeoutMs?: number;
  readonly idleTtlMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxConsecutiveFailures?: number;
  /**
   * Minimum spacing between breaker-recovery probes triggered by cold-spawn
   * success. A cold spawn proves the CLI boots, not that this standby can ever
   * become ready, so an unclaimable spec must not be retried on every session.
   */
  readonly recoveryProbeCooldownMs?: number;
  readonly replenishMode?: StandbyReplenishMode;
  readonly hasLiveBoundChild?: () => boolean;
  readonly allowSingleChildCapacity?: boolean;
  readonly spawnProcess?: typeof spawn;
  readonly onDispose?: () => void;
}

export interface StandbyPoolSnapshot {
  readonly state: 'idle' | 'warming' | 'ready' | 'disposed';
  readonly pid: number | undefined;
  readonly consecutiveFailures: number;
  readonly circuitOpen: boolean;
  readonly claimsSucceeded: number;
  readonly claimsMissed: number;
  readonly warmupsStarted: number;
  readonly warmupsFailed: number;
  readonly evictions: number;
  readonly lastClaimResult: StandbyClaimResult | undefined;
}

interface StandbySlot {
  state: 'warming' | 'ready' | 'claiming';
  readonly child: ChildProcess;
  readonly trackedChild: TrackedChildProcess;
  readonly token: string;
  readonly fingerprint: string;
  readonly childEnv: Readonly<NodeJS.ProcessEnv>;
  readonly switchStderrSink: (next: StandbyStderrSink) => void;
  readonly detachStdinErrorGuard: () => void;
  idleTtlTimer?: NodeJS.Timeout;
  cancelReadyWait?: () => void;
}

function computeDirectBindEnvOverrides(
  standbyEnv: Readonly<NodeJS.ProcessEnv>,
  targetEnv?: Readonly<NodeJS.ProcessEnv>,
): Record<string, string | null> | undefined {
  if (!targetEnv) return undefined;
  const merged: Record<string, string | null> = Object.create(null) as Record<
    string,
    string | null
  >;
  for (const [key, value] of Object.entries(targetEnv)) {
    if (
      typeof value === 'string' &&
      !isProtectedStandbyEnvKey(key) &&
      standbyEnv[key] !== value
    ) {
      merged[key] = value;
    }
  }
  for (const [key, standbyValue] of Object.entries(standbyEnv)) {
    if (
      standbyValue !== undefined &&
      !isProtectedStandbyEnvKey(key) &&
      targetEnv[key] === undefined
    ) {
      merged[key] = null;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function readSingleControlLine(
  stream: Readable,
  opts: {
    timeoutMs: number;
    maxBytes: number;
    signal?: AbortSignal;
    exited: Promise<unknown>;
  },
): { promise: Promise<string>; cancel: () => void } {
  let settled = false;
  let chunks: Buffer[] = [];
  let totalBytes = 0;
  let timer: NodeJS.Timeout | undefined;
  let rejectFn!: (error: Error) => void;
  let resolveFn!: (line: string) => void;

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    stream.removeListener('readable', onReadable);
    stream.removeListener('end', onEnd);
    stream.removeListener('close', onClose);
    stream.removeListener('error', onError);
    opts.signal?.removeEventListener('abort', onAbort);
  };

  const finishResolve = (line: string) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveFn(line);
  };

  const finishReject = (error: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectFn(error);
  };

  const onReadable = () => {
    while (!settled) {
      const raw = stream.read() as Buffer | string | null;
      if (raw === null) return;
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
      const nlIndex = buf.indexOf(0x0a);
      if (nlIndex !== -1) {
        const beforeNl = buf.subarray(0, nlIndex);
        const afterNl = buf.subarray(nlIndex + 1);
        totalBytes += beforeNl.length;
        if (totalBytes > opts.maxBytes) {
          finishReject(new Error('Standby control line exceeded size limit'));
          return;
        }
        chunks.push(beforeNl);
        const line = Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
        chunks = [];
        // Remove listeners BEFORE unshifting leftover bytes so this reader
        // never re-consumes bytes meant for the downstream NDJSON stream.
        cleanup();
        stream.pause();
        if (afterNl.length > 0) {
          stream.unshift(afterNl);
        }
        finishResolve(line);
        return;
      }
      totalBytes += buf.length;
      if (totalBytes > opts.maxBytes) {
        finishReject(new Error('Standby control line exceeded size limit'));
        return;
      }
      chunks.push(buf);
    }
  };

  const onEnd = () => {
    finishReject(new Error('Standby stdout ended before control line'));
  };
  const onClose = () => {
    finishReject(new Error('Standby stdout closed before control line'));
  };
  const onError = (err: Error) => {
    finishReject(err);
  };
  const onAbort = () => {
    finishReject(
      opts.signal?.reason instanceof Error
        ? opts.signal.reason
        : new Error('Standby control wait aborted'),
    );
  };

  const promise = new Promise<string>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;

    if (opts.signal?.aborted) {
      onAbort();
      return;
    }

    timer = setTimeout(() => {
      finishReject(
        new Error(`Standby control line timed out after ${opts.timeoutMs}ms`),
      );
    }, opts.timeoutMs);
    timer.unref();

    opts.signal?.addEventListener('abort', onAbort, { once: true });
    void opts.exited.then(
      () => finishReject(new Error('Standby child exited before control line')),
      () => finishReject(new Error('Standby child exited before control line')),
    );

    stream.on('readable', onReadable);
    stream.on('end', onEnd);
    stream.on('close', onClose);
    stream.on('error', onError);
    onReadable();
  });

  return {
    promise,
    cancel: () => finishReject(new Error('Standby control wait cancelled')),
  };
}

function parseControlJson(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to undefined.
  }
  return undefined;
}

/** Bind refusal carrying the child's structured ack code. */
class StandbyBindRejectedError extends Error {
  constructor(readonly code: string) {
    super(`Standby bind rejected (${code})`);
    this.name = 'StandbyBindRejectedError';
  }
}

export class StandbyChannelPool {
  private slot: StandbySlot | undefined;
  private readonly claimingSlots = new Set<StandbySlot>();
  private readonly standbyTrackedChildren = new WeakSet<TrackedChildProcess>();
  private readonly inFlightTerminations = new Map<
    TrackedChildProcess,
    Promise<void>
  >();
  private warmupTimer: NodeJS.Timeout | undefined;
  private releaseReplenishImmediate: NodeJS.Immediate | undefined;
  private evictInFlight: Promise<void> | undefined;
  private warmupCleanupInFlight = 0;
  private replenishSuppressionEpoch = 0;
  private shutdownPromise: Promise<void> | undefined;
  private disposed = false;
  private consecutiveFailures = 0;
  private claimsSucceeded = 0;
  private claimsMissed = 0;
  private warmupsStarted = 0;
  private warmupsFailed = 0;
  private evictions = 0;
  private lastClaimResultValue: StandbyClaimResult | undefined;
  private readonly readyWaiters = new Set<() => void>();

  private readonly initialWarmupDelayMs: number;
  private readonly replenishDelayMs: number;
  private readonly readyTimeoutMs: number;
  private readonly claimTimeoutMs: number;
  private readonly idleTtlMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly recoveryProbeCooldownMs: number;
  private lastRecoveryProbeAt: number | undefined;
  private readonly spawnProcess: typeof spawn;
  private detachReleaseListener: (() => void) | undefined;

  constructor(private readonly options: StandbyChannelPoolOptions) {
    this.initialWarmupDelayMs =
      options.initialWarmupDelayMs ?? DEFAULT_INITIAL_WARMUP_DELAY_MS;
    this.replenishDelayMs =
      options.replenishDelayMs ?? DEFAULT_REPLENISH_DELAY_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.claimTimeoutMs = options.claimTimeoutMs ?? DEFAULT_CLAIM_TIMEOUT_MS;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.maxConsecutiveFailures =
      options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    this.recoveryProbeCooldownMs =
      options.recoveryProbeCooldownMs ?? DEFAULT_RECOVERY_PROBE_COOLDOWN_MS;
    this.spawnProcess = options.spawnProcess ?? spawn;
    if (options.replenishMode === 'idle') {
      this.detachReleaseListener = options.processRegistry.onChildReleased?.(
        (tracked) => {
          if (this.standbyTrackedChildren.has(tracked)) return;
          if (this.disposed || this.releaseReplenishImmediate) return;
          const suppressionEpoch = this.replenishSuppressionEpoch;
          this.releaseReplenishImmediate = setImmediate(() => {
            this.releaseReplenishImmediate = undefined;
            if (
              !this.disposed &&
              this.replenishSuppressionEpoch === suppressionEpoch &&
              !this.slot &&
              !this.warmupTimer &&
              !this.evictInFlight &&
              this.warmupCleanupInFlight === 0 &&
              this.claimingSlots.size === 0 &&
              this.consecutiveFailures === 0 &&
              this.shouldReplenish() &&
              this.hasCapacityForStandby()
            ) {
              this.scheduleReplenish(this.replenishDelayMs);
            }
          });
          this.releaseReplenishImmediate.unref?.();
        },
      );
    }
  }

  scheduleInitialWarmup(): void {
    this.scheduleWarmup(this.initialWarmupDelayMs);
  }

  get standbyOwnedProcessCount(): number {
    const slotCount =
      this.slot && !this.inFlightTerminations.has(this.slot.trackedChild)
        ? 1
        : 0;
    return slotCount + this.inFlightTerminations.size;
  }

  hasActiveStandby(): boolean {
    return (
      this.slot !== undefined ||
      this.evictInFlight !== undefined ||
      this.inFlightTerminations.size > 0
    );
  }

  get lastClaimResult(): StandbyClaimResult | undefined {
    return this.lastClaimResultValue;
  }

  async waitForReady(
    timeoutMs: number = this.readyTimeoutMs,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.disposed || signal?.aborted) return false;
    if (this.slot?.state === 'ready') return true;
    const hasPendingWarmup = () =>
      this.slot?.state === 'warming' ||
      this.warmupTimer !== undefined ||
      this.evictInFlight !== undefined ||
      this.warmupCleanupInFlight > 0;
    if (
      !hasPendingWarmup() &&
      this.consecutiveFailures < this.maxConsecutiveFailures &&
      this.shouldReplenish() &&
      this.hasCapacityForStandby()
    ) {
      this.scheduleWarmup(0);
    }
    if (
      !hasPendingWarmup() ||
      this.consecutiveFailures >= this.maxConsecutiveFailures
    ) {
      return false;
    }

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;

      const finish = (ready: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.readyWaiters.delete(onStateChange);
        signal?.removeEventListener('abort', onAbort);
        resolve(ready);
      };

      const onAbort = () => finish(false);
      const onStateChange = () => {
        if (this.slot?.state === 'ready') {
          finish(true);
          return;
        }
        if (
          this.disposed ||
          signal?.aborted ||
          this.consecutiveFailures >= this.maxConsecutiveFailures ||
          !hasPendingWarmup()
        ) {
          finish(false);
        }
      };

      this.readyWaiters.add(onStateChange);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
        timer = setTimeout(() => finish(false), timeoutMs);
        timer.unref();
      }
      onStateChange();
    });
  }

  snapshot(): StandbyPoolSnapshot {
    return {
      state: this.disposed
        ? 'disposed'
        : this.slot?.state === 'ready'
          ? 'ready'
          : this.slot?.state === 'warming'
            ? 'warming'
            : 'idle',
      pid: this.slot?.child.pid,
      consecutiveFailures: this.consecutiveFailures,
      circuitOpen: this.consecutiveFailures >= this.maxConsecutiveFailures,
      claimsSucceeded: this.claimsSucceeded,
      claimsMissed: this.claimsMissed,
      warmupsStarted: this.warmupsStarted,
      warmupsFailed: this.warmupsFailed,
      evictions: this.evictions,
      lastClaimResult: this.lastClaimResultValue,
    };
  }

  /**
   * Called after an on-demand cold spawn succeeds so a transient failure burst
   * that opened the breaker can recover once child launches are healthy again.
   */
  notifyColdSpawnSucceeded(): void {
    if (this.disposed) return;
    if (this.consecutiveFailures > 0) {
      // Recovery stays available, but rate-limited across the whole failure
      // range: resetting the counter on every cold spawn would otherwise let a
      // spec that can never warm restart the backoff ladder before the breaker
      // ever opens, burning a full child boot per session.
      const now = Date.now();
      if (
        this.lastRecoveryProbeAt !== undefined &&
        now - this.lastRecoveryProbeAt < this.recoveryProbeCooldownMs
      ) {
        return;
      }
      this.lastRecoveryProbeAt = now;
      this.consecutiveFailures = 0;
    }
    if (!this.slot && !this.warmupTimer) {
      this.scheduleReplenish(this.replenishDelayMs);
    }
  }

  /**
   * Attempts to atomically claim a compatible ready standby child and bind it
   * to `request.workspaceCwd` and `request.capabilities`.
   *
   * Returns `undefined` on any miss or handoff error so the caller can fall
   * back to an on-demand cold spawn. Propagates only if `request.signal` is
   * aborted.
   */
  async tryClaim(
    request: StandbyClaimRequest,
  ): Promise<ClaimedStandbyChild | undefined> {
    if (request.signal?.aborted) {
      throw request.signal.reason instanceof Error
        ? request.signal.reason
        : new Error('ACP channel spawn was aborted');
    }
    const slot = this.slot;
    if (this.disposed || !slot || slot.state !== 'ready') {
      this.lastClaimResultValue = 'miss_not_ready';
      this.claimsMissed++;
      return undefined;
    }
    if (!request.directBind && slot.fingerprint !== request.fingerprint) {
      this.options.onDiagnosticLine?.(
        'ACP standby claim declined (launch spec fingerprint mismatch); falling back to cold spawn',
        'info',
      );
      this.lastClaimResultValue = 'miss_fingerprint';
      this.claimsMissed++;
      return undefined;
    }

    // Synchronous claim transition prevents any concurrent caller from
    // competing for the same standby child.
    slot.state = 'claiming';
    this.slot = undefined;
    if (slot.idleTtlTimer) {
      clearTimeout(slot.idleTtlTimer);
      slot.idleTtlTimer = undefined;
    }
    this.claimingSlots.add(slot);
    this.notifyReadyWaiters();
    const claimSuppressionEpoch = this.replenishSuppressionEpoch;

    let ackWait: { promise: Promise<string>; cancel: () => void } | undefined;
    try {
      if (!slot.child.stdin || !slot.child.stdout) {
        throw new Error('Standby child missing stdio streams');
      }
      const envOverrides = request.directBind
        ? computeDirectBindEnvOverrides(slot.childEnv, request.targetChildEnv)
        : undefined;
      const payload: AcpStandbyBindPayload = {
        [ACP_STANDBY_BIND_MARKER]: 1,
        token: slot.token,
        cwd: request.workspaceCwd,
        ...request.capabilities,
        ...(envOverrides ? { envOverrides } : {}),
        ...(request.standbyOnlyLightweightBootstrap
          ? { standbyOnlyLightweightBootstrap: true }
          : {}),
        ...(request.compiledIndexPath
          ? { compiledIndexPath: request.compiledIndexPath }
          : {}),
        ...(request.extensionPins && request.extensionPins.length > 0
          ? { extensionPins: request.extensionPins }
          : {}),
        ...(request.modelSpec ? { modelSpec: request.modelSpec } : {}),
      };
      const serializedPayload = `${JSON.stringify(payload)}\n`;
      ackWait = readSingleControlLine(slot.child.stdout, {
        timeoutMs: this.claimTimeoutMs,
        maxBytes: ACP_STANDBY_MAX_CONTROL_LINE_BYTES,
        signal: request.signal,
        exited: slot.trackedChild.exited,
      });
      slot.child.stdin.write(serializedPayload);

      const ackLine = await ackWait.promise;
      const parsed = parseControlJson(ackLine);
      if (parsed?.[ACP_STANDBY_BOUND_MARKER] !== 1) {
        const reason =
          typeof parsed?.['error'] === 'string'
            ? parsed['error']
            : 'invalid_ack';
        throw new StandbyBindRejectedError(reason);
      }

      if (this.disposed || request.signal?.aborted) {
        throw request.signal?.reason instanceof Error
          ? request.signal.reason
          : new Error('ACP standby claim aborted after bind');
      }

      this.claimingSlots.delete(slot);
      this.standbyTrackedChildren.delete(slot.trackedChild);
      slot.detachStdinErrorGuard();
      this.lastClaimResultValue = 'hit';
      this.claimsSucceeded++;
      this.consecutiveFailures = 0;
      if (this.replenishSuppressionEpoch === claimSuppressionEpoch) {
        this.scheduleReplenish(this.replenishDelayMs);
      }
      return {
        child: slot.child,
        trackedChild: slot.trackedChild,
        switchStderrSink: slot.switchStderrSink,
      };
    } catch (error) {
      if (ackWait) {
        void ackWait.promise.catch(() => {});
        ackWait.cancel();
      }
      this.claimingSlots.delete(slot);
      this.lastClaimResultValue = 'miss_error';
      this.claimsMissed++;
      const termination = this.terminateSlotSilently(slot);
      if (request.signal?.aborted) {
        void termination.finally(() => {
          if (
            !this.disposed &&
            this.replenishSuppressionEpoch === claimSuppressionEpoch
          ) {
            this.scheduleReplenish(this.replenishDelayMs);
          }
          this.notifyReadyWaiters();
        });
        throw request.signal.reason instanceof Error
          ? request.signal.reason
          : new Error('ACP channel spawn was aborted');
      }
      this.warmupCleanupInFlight++;
      try {
        await termination;
      } finally {
        this.warmupCleanupInFlight--;
      }
      if (request.signal?.aborted) {
        if (
          !this.disposed &&
          this.replenishSuppressionEpoch === claimSuppressionEpoch
        ) {
          this.scheduleReplenish(this.replenishDelayMs);
        }
        this.notifyReadyWaiters();
        throw request.signal.reason instanceof Error
          ? request.signal.reason
          : new Error('ACP channel spawn was aborted');
      }
      const message = error instanceof Error ? error.message : String(error);
      this.options.onDiagnosticLine?.(
        `ACP standby claim failed, falling back to cold spawn: ${message}`,
        'warn',
      );
      // `chdir_failed` is a per-request bad cwd, not a broken standby: keep it
      // out of the global breaker. Classify on the ack's structured code, not
      // on the rendered message, so wrapper wording cannot drift the contract.
      const perRequestFailure =
        error instanceof StandbyBindRejectedError &&
        error.code === 'chdir_failed';
      const suppressReplenish =
        this.replenishSuppressionEpoch !== claimSuppressionEpoch;
      if (!perRequestFailure) {
        this.recordWarmupFailure({ suppressReplenish });
      } else {
        if (!suppressReplenish) {
          this.scheduleReplenish(this.replenishDelayMs);
        }
        this.notifyReadyWaiters();
      }
      return undefined;
    }
  }

  /**
   * Releases any idle/warming standby child so capacity-constrained or
   * memory-pressured workspaces get priority over standby prewarming.
   */
  async evict(opts?: { suppressReplenish?: boolean }): Promise<boolean> {
    const hadWarmupTimer = this.warmupTimer !== undefined;
    if (opts?.suppressReplenish) {
      this.replenishSuppressionEpoch++;
      this.clearWarmupTimer();
      this.clearReleaseReplenishImmediate();
    }
    if (this.evictInFlight) {
      await this.evictInFlight;
      if (opts?.suppressReplenish) {
        this.clearWarmupTimer();
        this.clearReleaseReplenishImmediate();
        this.notifyReadyWaiters();
      }
      return false;
    }
    this.clearWarmupTimer();
    const slot = this.slot;
    if (!slot) {
      if (this.inFlightTerminations.size === 0) {
        if (hadWarmupTimer) this.notifyReadyWaiters();
        return false;
      }
      const suppressionEpoch = this.replenishSuppressionEpoch;
      const task = this.drainInFlightTerminations().finally(() => {
        if (this.evictInFlight === task) {
          this.evictInFlight = undefined;
        }
        if (
          opts?.suppressReplenish ||
          this.replenishSuppressionEpoch !== suppressionEpoch
        ) {
          this.clearReleaseReplenishImmediate();
        }
        this.notifyReadyWaiters();
      });
      this.evictInFlight = task;
      await task;
      return false;
    }
    const suppressionEpoch = this.replenishSuppressionEpoch;
    this.slot = undefined;
    this.evictions++;
    this.clearSlotTimers(slot);
    slot.cancelReadyWait?.();

    const task = this.terminateSlotSilently(slot)
      .then(() => this.drainInFlightTerminations())
      .finally(() => {
        if (this.evictInFlight === task) {
          this.evictInFlight = undefined;
        }
        if (
          opts?.suppressReplenish ||
          this.replenishSuppressionEpoch !== suppressionEpoch
        ) {
          this.clearReleaseReplenishImmediate();
        } else if (!this.disposed) {
          this.scheduleReplenish(this.replenishDelayMs);
        }
        this.notifyReadyWaiters();
      });
    this.evictInFlight = task;
    await task;
    return true;
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.disposed = true;
    this.detachReleaseListener?.();
    this.detachReleaseListener = undefined;
    this.clearWarmupTimer();
    this.clearReleaseReplenishImmediate();
    this.notifyReadyWaiters();

    const slotsToTerminate: StandbySlot[] = [];
    if (this.slot) {
      slotsToTerminate.push(this.slot);
      this.slot = undefined;
    }
    for (const claiming of this.claimingSlots) {
      slotsToTerminate.push(claiming);
    }
    this.claimingSlots.clear();

    this.shutdownPromise = (async () => {
      await Promise.allSettled([
        ...(this.evictInFlight ? [this.evictInFlight] : []),
        ...slotsToTerminate.map((slot) => {
          this.clearSlotTimers(slot);
          slot.cancelReadyWait?.();
          return this.terminateSlotSilently(slot);
        }),
      ]);
      // Drain any fire-and-forget teardown started right as shutdown began so
      // no standby child remains registered when ProcessRegistry.shutdown runs.
      await this.drainInFlightTerminations();

      try {
        this.options.onDispose?.();
      } catch {
        // Best-effort cleanup of neutral standby cwd.
      }
    })();

    return this.shutdownPromise;
  }

  killAllSync(): void {
    this.disposed = true;
    this.detachReleaseListener?.();
    this.detachReleaseListener = undefined;
    this.clearWarmupTimer();
    this.clearReleaseReplenishImmediate();
    this.notifyReadyWaiters();
    const slotsToKill: StandbySlot[] = [];
    if (this.slot) {
      slotsToKill.push(this.slot);
      this.slot = undefined;
    }
    for (const claiming of this.claimingSlots) {
      slotsToKill.push(claiming);
    }
    this.claimingSlots.clear();
    for (const slot of slotsToKill) {
      this.clearSlotTimers(slot);
      slot.cancelReadyWait?.();
      try {
        slot.trackedChild.killSync();
      } catch {
        // Best-effort synchronous teardown.
      }
    }
    for (const trackedChild of this.inFlightTerminations.keys()) {
      try {
        trackedChild.killSync();
      } catch {
        // Best-effort synchronous teardown.
      }
    }
    try {
      this.options.onDispose?.();
    } catch {
      // Best-effort cleanup of neutral standby cwd.
    }
  }

  private clearWarmupTimer(): void {
    if (this.warmupTimer) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = undefined;
    }
  }

  private clearReleaseReplenishImmediate(): void {
    if (this.releaseReplenishImmediate) {
      clearImmediate(this.releaseReplenishImmediate);
      this.releaseReplenishImmediate = undefined;
    }
  }

  private clearSlotTimers(slot: StandbySlot): void {
    if (slot.idleTtlTimer) {
      clearTimeout(slot.idleTtlTimer);
      slot.idleTtlTimer = undefined;
    }
  }

  private notifyReadyWaiters(): void {
    for (const notify of [...this.readyWaiters]) {
      notify();
    }
  }

  private isIdleReplenishBlocked(): boolean {
    return (
      this.options.replenishMode === 'idle' &&
      (this.claimingSlots.size > 0 ||
        this.options.hasLiveBoundChild?.() === true)
    );
  }

  private shouldReplenish(): boolean {
    const mode = this.options.replenishMode ?? 'always';
    if (mode === 'never') return false;
    if (this.isIdleReplenishBlocked()) return false;
    return true;
  }

  private scheduleReplenish(delayMs: number): void {
    if (!this.shouldReplenish()) return;
    this.scheduleWarmup(delayMs);
  }

  private hasCapacityForStandby(): boolean {
    const policy = this.options.childHeapPolicy?.snapshot();
    if (!policy || policy.maxConcurrentChildren === null) {
      return true;
    }
    if (policy.maxConcurrentChildren <= 0) {
      return false;
    }
    if (policy.maxConcurrentChildren === 1) {
      if (this.options.allowSingleChildCapacity === true) {
        return this.options.processRegistry.committedProcessCount === 0;
      }
      return false;
    }
    return (
      this.options.processRegistry.committedProcessCount + 1 <=
      policy.maxConcurrentChildren
    );
  }

  private scheduleWarmup(delayMs: number): void {
    if (
      this.disposed ||
      this.slot ||
      this.warmupTimer ||
      this.consecutiveFailures >= this.maxConsecutiveFailures
    ) {
      return;
    }
    const effectiveDelay = Math.max(0, delayMs);
    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = undefined;
      // resolveLaunchSpec / createStandbyStderrSink are caller-supplied and run
      // outside startWarmup's own guards; a throw there must not become an
      // unhandled rejection that takes the daemon down.
      void this.startWarmup().catch((error: unknown) => {
        this.options.onDiagnosticLine?.(
          `ACP standby warmup aborted: ${error instanceof Error ? error.message : String(error)}`,
          'warn',
        );
        this.notifyReadyWaiters();
      });
    }, effectiveDelay);
    this.warmupTimer.unref();
  }

  private async startWarmup(): Promise<void> {
    if (
      this.disposed ||
      this.slot ||
      this.evictInFlight ||
      this.warmupCleanupInFlight > 0 ||
      this.consecutiveFailures >= this.maxConsecutiveFailures
    ) {
      this.notifyReadyWaiters();
      return;
    }
    if (this.isIdleReplenishBlocked()) {
      this.notifyReadyWaiters();
      return;
    }
    if (!this.hasCapacityForStandby()) {
      this.notifyReadyWaiters();
      return;
    }
    let spec;
    try {
      spec = this.options.resolveLaunchSpec();
    } catch (error) {
      // A launch spec that keeps throwing (malformed settings, missing CLI
      // entry) must back off and eventually trip the breaker like any other
      // warmup failure, not silently retry forever at the replenish delay.
      this.options.onDiagnosticLine?.(
        `ACP standby warmup could not resolve a launch spec: ${error instanceof Error ? error.message : String(error)}`,
        'warn',
      );
      this.recordWarmupFailure();
      return;
    }
    if (!spec) {
      this.notifyReadyWaiters();
      return;
    }

    let reservation;
    try {
      reservation = this.options.processRegistry.reserve();
    } catch {
      this.notifyReadyWaiters();
      return;
    }

    const token = randomBytes(32).toString('hex');
    const fingerprint = computeStandbyFingerprint({
      execPath: spec.execPath,
      cliEntry: spec.cliEntry,
      nodeArgs: spec.nodeArgs,
      cliArgs: spec.cliArgs,
      childEnv: spec.childEnv,
      pipeLimits: spec.pipeLimits,
    });
    const envWithStandby: NodeJS.ProcessEnv = { ...spec.childEnv };
    for (const key of PER_CHANNEL_PRIVATE_ENV_KEYS) {
      delete envWithStandby[key];
    }
    envWithStandby[PRIVATE_ACP_STANDBY_TOKEN_ENV] = token;

    this.warmupsStarted++;
    let child: ChildProcess;
    try {
      child = this.spawnProcess(
        spec.execPath,
        cliInvocationArgs(spec.nodeArgs, spec.cliEntry, spec.cliArgs),
        {
          cwd: spec.standbyCwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
          env: envWithStandby,
        },
      );
    } catch (error) {
      reservation.cancel();
      this.options.onDiagnosticLine?.(
        `ACP standby spawn failed: ${error instanceof Error ? error.message : String(error)}`,
        'warn',
      );
      this.recordWarmupFailure();
      return;
    }

    const trackedChild = reservation.attach(child, { ownsProcessTree: true });
    this.standbyTrackedChildren.add(trackedChild);

    let activeStderrSink: StandbyStderrSink | undefined;
    try {
      activeStderrSink = this.options.createStandbyStderrSink?.(child.pid);
    } catch (error) {
      // The sink factory is caller-supplied. Without this guard the attached
      // child would be unreachable by shutdown()/killAllSync() (no slot yet),
      // holding an admission slot and RSS for the daemon's lifetime.
      this.options.onDiagnosticLine?.(
        `ACP standby stderr sink unavailable: ${error instanceof Error ? error.message : String(error)}`,
        'warn',
      );
      // Release the admission slot before backing off, so the retry does not
      // race a slot that is still committed.
      await this.finishWarmupFailure(() =>
        this.terminateTrackedSilently(trackedChild),
      );
      return;
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        activeStderrSink?.onData(chunk);
      });
      child.stderr.on('end', () => {
        activeStderrSink?.onEnd();
      });
      child.stderr.on('error', () => {
        // Ignore broken stderr pipe during teardown.
      });
    }

    if (!child.stdin || !child.stdout) {
      await this.finishWarmupFailure(() =>
        this.terminateTrackedSilently(trackedChild),
      );
      return;
    }

    const onStandbyStdinError = () => {
      // Prevent unhandled EPIPE if the parked child exits during bind write.
    };
    child.stdin.on('error', onStandbyStdinError);

    const slot: StandbySlot = {
      state: 'warming',
      child,
      trackedChild,
      token,
      fingerprint,
      childEnv: spec.childEnv,
      switchStderrSink: (next: StandbyStderrSink) => {
        activeStderrSink?.onEnd();
        activeStderrSink = next;
      },
      detachStdinErrorGuard: () => {
        child.stdin?.removeListener('error', onStandbyStdinError);
      },
    };
    this.slot = slot;

    if (this.disposed) {
      this.slot = undefined;
      void this.terminateSlotSilently(slot);
      return;
    }

    const readyWait = readSingleControlLine(child.stdout, {
      timeoutMs: this.readyTimeoutMs,
      maxBytes: ACP_STANDBY_MAX_CONTROL_LINE_BYTES,
      exited: trackedChild.exited,
    });
    slot.cancelReadyWait = readyWait.cancel;

    try {
      const readyLine = await readyWait.promise;
      slot.cancelReadyWait = undefined;
      if (this.disposed || this.slot !== slot) {
        void this.terminateSlotSilently(slot);
        return;
      }
      const parsed = parseControlJson(readyLine);
      if (parsed?.[ACP_STANDBY_READY_MARKER] !== 1) {
        throw new Error('Standby child emitted unexpected ready marker');
      }
      slot.state = 'ready';
      this.consecutiveFailures = 0;
      this.notifyReadyWaiters();

      // Auto-evict idle standby after TTL so long-idle daemons release RSS.
      if (this.idleTtlMs > 0 && Number.isFinite(this.idleTtlMs)) {
        slot.idleTtlTimer = setTimeout(() => {
          if (this.slot === slot && slot.state === 'ready') {
            void this.evict({ suppressReplenish: true });
          }
        }, this.idleTtlMs);
        slot.idleTtlTimer.unref();
      }

      // If the parked standby exits unexpectedly while idle, clean up slot
      // and schedule backed-off replenishment.
      void trackedChild.exited.then(async () => {
        if (this.slot === slot && slot.state === 'ready') {
          this.clearSlotTimers(slot);
          this.slot = undefined;
          await this.finishWarmupFailure(() =>
            this.terminateSlotSilently(slot),
          );
        }
      });
    } catch (error) {
      slot.cancelReadyWait = undefined;
      if (this.slot === slot) {
        this.clearSlotTimers(slot);
        this.slot = undefined;
        if (!this.disposed) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.options.onDiagnosticLine?.(
            `ACP standby warmup failed: ${message}`,
            'warn',
          );
        }
        await this.finishWarmupFailure(() => this.terminateSlotSilently(slot));
      }
    }
  }

  private async finishWarmupFailure(
    terminate: () => Promise<void>,
  ): Promise<void> {
    const suppressionEpoch = this.replenishSuppressionEpoch;
    this.warmupCleanupInFlight++;
    try {
      await terminate();
    } finally {
      this.warmupCleanupInFlight--;
    }
    this.recordWarmupFailure({
      suppressReplenish: this.replenishSuppressionEpoch !== suppressionEpoch,
    });
  }

  private async drainInFlightTerminations(): Promise<void> {
    while (this.inFlightTerminations.size > 0) {
      await Promise.allSettled([...this.inFlightTerminations.values()]);
    }
  }

  private recordWarmupFailure(opts?: { suppressReplenish?: boolean }): void {
    if (this.disposed) {
      this.notifyReadyWaiters();
      return;
    }
    this.warmupsFailed++;
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
      this.options.onDiagnosticLine?.(
        `ACP standby circuit breaker opened after ${this.consecutiveFailures} consecutive failures`,
        'warn',
      );
      this.notifyReadyWaiters();
      return;
    }
    if (!opts?.suppressReplenish && this.shouldReplenish()) {
      const backoffMs = Math.min(
        this.maxBackoffMs,
        this.baseBackoffMs * 2 ** (this.consecutiveFailures - 1),
      );
      this.scheduleWarmup(backoffMs);
    }
    this.notifyReadyWaiters();
  }

  private async terminateSlotSilently(slot: StandbySlot): Promise<void> {
    this.clearSlotTimers(slot);
    await this.terminateTrackedSilently(slot.trackedChild);
  }

  private terminateTrackedSilently(
    trackedChild: TrackedChildProcess,
  ): Promise<void> {
    const existing = this.inFlightTerminations.get(trackedChild);
    if (existing) return existing;
    const task = (async () => {
      try {
        try {
          await trackedChild.terminate();
        } catch {
          try {
            trackedChild.killSync();
          } catch {
            // Ignore teardown race.
          }
        }
        try {
          await trackedChild.registryReleased;
        } catch {
          // Ignore teardown race.
        }
      } finally {
        this.inFlightTerminations.delete(trackedChild);
      }
    })();
    this.inFlightTerminations.set(trackedChild, task);
    return task;
  }
}
