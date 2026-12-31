/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  cliInvocationArgs,
  isCompiledBun,
} from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { getHeapStatistics } from 'node:v8';
import { CLIENT_METHODS, type AnyMessage } from '@agentclientprotocol/sdk';
// The SDK does not export its runtime validators from the package root.
/* eslint-disable import/no-internal-modules */
import {
  zCreateTerminalRequest,
  zKillTerminalRequest,
  zReadTextFileRequest,
  zReleaseTerminalRequest,
  zRequestPermissionRequest,
  zSessionNotification,
  zTerminalOutputRequest,
  zWaitForTerminalExitRequest,
  zWriteTextFileRequest,
} from '@agentclientprotocol/sdk/dist/schema/zod.gen.js';
/* eslint-enable import/no-internal-modules */
import type { AcpChannel, ChannelFactory } from './channel.js';
import { markChannelFactoryForwardsChildEnv } from './child-env-forwarding.js';
import { redactLogCredentials } from '../utils/logRedaction.js';
import {
  DAEMON_ACP_NDJSON_LIMITS,
  NdJsonQueueLimitError,
  NdJsonUnexpectedEofError,
  ndJsonStream,
  type NdJsonMessageObservation,
  type NdJsonStreamHooks,
  type NdJsonStreamLimits,
  validateNdJsonStreamLimits,
} from './ndJsonStream.js';
import { MissingCliEntryError } from '../status.js';
import { AcpChildCapacityExceededError } from '../bridgeErrors.js';
import { EXTERNAL_TOOL_GUARD_TOKEN_ENV } from '../permission/externalToolGuard.js';
import {
  ProcessRegistry,
  type TrackedChildProcess,
} from './process-registry.js';
import type { ChildHeapPolicy } from './child-heap-policy.js';
import { applyChildHeapLimit } from './child-heap-args.js';
import { estimateJsonStringBytes } from '../utils/json-string-bytes.js';
import { detectAvailableMemoryMb } from './daemon-memory-budget.js';
import {
  computeStandbyFingerprint,
  extractStandbyClaimCapabilities,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
  PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV,
  type StandbyChannelPool,
  type StandbyExtensionPin,
  type StandbyModelSpec,
} from './standby-channel-pool.js';

let cachedMemoryArgs: string[] | undefined;
export { DAEMON_ACP_NDJSON_LIMITS };

const daemonClientParamValidators = new Map<
  string,
  { safeParse(value: unknown): { success: boolean } }
>([
  [CLIENT_METHODS.fs_read_text_file, zReadTextFileRequest],
  [CLIENT_METHODS.fs_write_text_file, zWriteTextFileRequest],
  [CLIENT_METHODS.session_request_permission, zRequestPermissionRequest],
  [CLIENT_METHODS.session_update, zSessionNotification],
  [CLIENT_METHODS.terminal_create, zCreateTerminalRequest],
  [CLIENT_METHODS.terminal_kill, zKillTerminalRequest],
  [CLIENT_METHODS.terminal_output, zTerminalOutputRequest],
  [CLIENT_METHODS.terminal_release, zReleaseTerminalRequest],
  [CLIENT_METHODS.terminal_wait_for_exit, zWaitForTerminalExitRequest],
]);

export function validateDaemonInboundMessage(message: AnyMessage): boolean {
  if (!('method' in message)) return true;
  const validator = daemonClientParamValidators.get(message.method);
  return !validator || validator.safeParse(message.params).success;
}

class PreparedResponseBudget {
  private objectCharges = new WeakMap<object, number[]>();
  private readonly primitiveCharges = new Map<unknown, number[]>();
  private retainedCount = 0;
  private retainedBytes = 0;
  private closed = false;

  constructor(private readonly limits: NdJsonStreamLimits) {}

  reserve(value: unknown): void {
    if (this.closed) return;
    const availableBytes = Math.max(
      0,
      this.limits.maxQueuedBytes - this.retainedBytes,
    );
    const envelopeBytes = Math.min(2_048, this.limits.maxQueuedBytes);
    const charge =
      envelopeBytes +
      estimatePreparedResponseBytes(
        value,
        Math.max(0, availableBytes - envelopeBytes),
      );
    if (
      this.retainedCount >= this.limits.maxQueuedMessages ||
      charge > availableBytes
    ) {
      throw new NdJsonQueueLimitError(
        'prepared_response',
        this.limits.maxQueuedMessages,
        this.limits.maxQueuedBytes,
        charge,
        availableBytes,
      );
    }
    const charges = this.getCharges(value, true);
    charges.push(charge);
    this.retainedCount++;
    this.retainedBytes += charge;
  }

  releaseMessage(message: unknown): void {
    if (
      !isPlainRecord(message) ||
      Object.hasOwn(message, 'method') ||
      !Object.hasOwn(message, 'id')
    ) {
      return;
    }
    const value = Object.hasOwn(message, 'result')
      ? message['result']
      : message['error'];
    const charges = this.getCharges(value, false);
    if (!charges) return;
    const charge = charges.shift();
    if (charge === undefined) return;
    if (charges.length === 0 && !isObjectValue(value)) {
      this.primitiveCharges.delete(value);
    }
    this.retainedCount--;
    this.retainedBytes -= charge;
  }

  close(): void {
    this.closed = true;
    this.objectCharges = new WeakMap<object, number[]>();
    this.primitiveCharges.clear();
    this.retainedCount = 0;
    this.retainedBytes = 0;
  }

  private getCharges(value: unknown, create: true): number[];
  private getCharges(value: unknown, create: false): number[] | undefined;
  private getCharges(value: unknown, create: boolean): number[] | undefined {
    const charges = isObjectValue(value)
      ? this.objectCharges.get(value)
      : this.primitiveCharges.get(value);
    if (charges || !create) return charges;
    const created: number[] = [];
    if (isObjectValue(value)) {
      this.objectCharges.set(value, created);
    } else {
      this.primitiveCharges.set(value, created);
    }
    return created;
  }
}

class OutboundOperationBudget {
  private retainedCount = 0;
  private retainedBytes = 0;
  private generation = 0;
  private closed = false;

  constructor(private readonly limits: NdJsonStreamLimits) {}

  reserve(value: unknown): () => void {
    if (this.closed) return () => {};
    const availableBytes = Math.max(
      0,
      this.limits.maxQueuedBytes - this.retainedBytes,
    );
    const envelopeBytes = Math.min(2_048, this.limits.maxQueuedBytes);
    const charge =
      envelopeBytes +
      estimatePreparedResponseBytes(
        value,
        Math.max(0, availableBytes - envelopeBytes),
      );
    if (
      this.retainedCount >= this.limits.maxQueuedMessages ||
      charge > availableBytes
    ) {
      throw new NdJsonQueueLimitError(
        'outbound_operation',
        this.limits.maxQueuedMessages,
        this.limits.maxQueuedBytes,
        charge,
        availableBytes,
      );
    }
    this.retainedCount++;
    this.retainedBytes += charge;
    const generation = this.generation;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.closed || this.generation !== generation) return;
      this.retainedCount--;
      this.retainedBytes -= charge;
    };
  }

  close(): void {
    this.closed = true;
    this.generation++;
    this.retainedCount = 0;
    this.retainedBytes = 0;
  }
}

type PreparedResponseEstimationFrame =
  | { kind: 'value'; value: unknown }
  | { kind: 'array'; value: unknown[]; index: number }
  | {
      kind: 'record';
      value: Record<string, unknown>;
      keys: Generator<string, void, unknown>;
      first: boolean;
    };

function* enumerableOwnKeys(
  value: Record<string, unknown>,
): Generator<string, void, unknown> {
  for (const key in value) {
    if (Object.hasOwn(value, key)) yield key;
  }
}

function estimatePreparedResponseBytes(value: unknown, limitBytes: number) {
  let bytes = 0;
  const stack: PreparedResponseEstimationFrame[] = [{ kind: 'value', value }];
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'array') {
      if (frame.index >= frame.value.length) continue;
      if (frame.index > 0) bytes++;
      if (bytes > limitBytes) return limitBytes + 1;
      const descriptor = Object.getOwnPropertyDescriptor(
        frame.value,
        String(frame.index),
      );
      if (descriptor?.get || descriptor?.set) return limitBytes + 1;
      stack.push({ ...frame, index: frame.index + 1 });
      stack.push({ kind: 'value', value: descriptor?.value });
      continue;
    }
    if (frame.kind === 'record') {
      const next = frame.keys.next();
      if (next.done) continue;
      const descriptor = Object.getOwnPropertyDescriptor(
        frame.value,
        next.value,
      );
      if (!descriptor || descriptor.get || descriptor.set) {
        return limitBytes + 1;
      }
      bytes +=
        (frame.first ? 0 : 1) +
        estimateJsonStringBytes(next.value, Math.max(0, limitBytes - bytes)) +
        1;
      if (bytes > limitBytes) return limitBytes + 1;
      stack.push({ ...frame, first: false });
      stack.push({ kind: 'value', value: descriptor.value });
      continue;
    }
    const current = frame.value;
    if (current === null) {
      bytes += 4;
    } else if (current === undefined) {
      bytes += 4;
    } else if (typeof current === 'string') {
      bytes += estimateJsonStringBytes(
        current,
        Math.max(0, limitBytes - bytes),
      );
    } else if (typeof current === 'number') {
      bytes += 24;
    } else if (typeof current === 'boolean') {
      bytes += 5;
    } else if (Array.isArray(current)) {
      if (seen.has(current) || Object.hasOwn(current, 'toJSON')) {
        return limitBytes + 1;
      }
      seen.add(current);
      bytes += 2;
      stack.push({ kind: 'array', value: current, index: 0 });
    } else if (isPlainRecord(current)) {
      if (seen.has(current) || Object.hasOwn(current, 'toJSON')) {
        return limitBytes + 1;
      }
      seen.add(current);
      bytes += 2;
      stack.push({
        kind: 'record',
        value: current,
        keys: enumerableOwnKeys(current),
        first: true,
      });
    } else {
      return limitBytes + 1;
    }
    if (bytes > limitBytes) return limitBytes + 1;
  }
  return Math.max(1, bytes);
}

function isObjectValue(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isObjectValue(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function getAcpMemoryArgs(): string[] {
  if (cachedMemoryArgs) return cachedMemoryArgs;
  const { memoryMb } = detectAvailableMemoryMb();
  const targetMB = Math.min(Math.floor(memoryMb * 0.5), 16_384);
  const currentLimitMB = Math.floor(
    getHeapStatistics().heap_size_limit / (1024 * 1024),
  );
  cachedMemoryArgs = [
    ...(targetMB > currentLimitMB ? [`--max-old-space-size=${targetMB}`] : []),
    '--expose-gc',
  ];
  return cachedMemoryArgs;
}

// ──────────────────────────────────────────────────────────────────────
// Stderr forwarder — extracted from the inline handler so it's testable
// in isolation without spawning a real child process.
// ──────────────────────────────────────────────────────────────────────

export interface StderrForwarderOptions {
  prefix: string;
  onDiagnosticLine?: (line: string, level?: 'info' | 'warn' | 'error') => void;
}

/**
 * Creates a stateful forwarder that buffers incoming chunks, splits on
 * newlines, writes each complete line to `process.stderr` with a prefix,
 * and optionally invokes `onDiagnosticLine` for external consumers (e.g.
 * the daemon log file writer).
 *
 * Cap behavior: if the unterminated buffer exceeds 64 KiB the excess is
 * force-flushed with a `[truncated]` marker — same memory-bounding
 * behavior as before the extraction.
 */
export function createStderrForwarder(opts: StderrForwarderOptions): {
  onData: (chunk: string) => void;
  onEnd: () => void;
} {
  const { prefix, onDiagnosticLine } = opts;
  const STDERR_LINE_CAP_CHARS = 64 * 1024;
  let buf = '';

  const flush = (line: string) => {
    if (line.length > 0) {
      const safe = redactLogCredentials(line);
      process.stderr.write(prefix + safe + '\n');
      if (onDiagnosticLine) onDiagnosticLine(prefix + safe, 'warn');
    }
  };

  return {
    onData(chunk: string) {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        flush(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
      // Force-flush the unterminated tail if it's grown past the cap
      // — keeps memory bounded against a `\n`-less stderr storm.
      while (buf.length > STDERR_LINE_CAP_CHARS) {
        const truncated =
          redactLogCredentials(buf.slice(0, STDERR_LINE_CAP_CHARS)) +
          ' [truncated]';
        process.stderr.write(prefix + truncated + '\n');
        if (onDiagnosticLine) onDiagnosticLine(prefix + truncated, 'warn');
        buf = buf.slice(STDERR_LINE_CAP_CHARS);
      }
    },
    onEnd() {
      if (buf.length > 0) flush(buf);
    },
  };
}

// ──────────────────────────────────────────────────────────────────────
// SpawnChannelFactory — configurable factory-of-factories
// ──────────────────────────────────────────────────────────────────────

export interface DirectBindRequest {
  readonly standbyOnlyLightweightBootstrap?: boolean;
  readonly compiledIndexPath?: string;
  readonly extensionPins?: readonly StandbyExtensionPin[];
  readonly modelSpec?: StandbyModelSpec;
}

function buildColdDirectBindBootstrapPayload(
  directBind: DirectBindRequest,
): Record<string, unknown> | undefined {
  const payload: Record<string, unknown> = {};
  if (directBind.standbyOnlyLightweightBootstrap) {
    payload['standbyOnlyLightweightBootstrap'] = true;
  }
  if (directBind.compiledIndexPath) {
    payload['compiledIndexPath'] = directBind.compiledIndexPath;
  }
  if (directBind.extensionPins && directBind.extensionPins.length > 0) {
    payload['extensionPins'] = directBind.extensionPins;
  }
  return Object.keys(payload).length > 0 ? payload : undefined;
}

export interface SpawnChannelFactoryOptions {
  onDiagnosticLine?: (line: string, level?: 'info' | 'warn' | 'error') => void;
  extraArgs?: string[];
  pipeHooks?: NdJsonStreamHooks;
  pipeLimits?: NdJsonStreamLimits;
  sourceEnv?: Readonly<NodeJS.ProcessEnv>;
  processRegistry?: ProcessRegistry;
  /**
   * Daemon child-heap policy. Only meaningful together with a **shared**
   * `processRegistry`: the factory otherwise builds its own, every spawn sees
   * a concurrent count of 1, and each child is handed the whole pool — the
   * current overcommit, now with a policy object attesting to it. All three
   * daemon factories pass the same registry.
   *
   * Omitted by every single-child caller (interactive CLI, IDE companion,
   * direct-embed), which keeps the host-derived ceiling.
   */
  childHeapPolicy?: ChildHeapPolicy;
  reclaimIdleChild?: (signal?: AbortSignal) => Promise<void>;
  /**
   * Optional workspace-unbound pre-warmed standby pool. When supplied, cold
   * spawns first attempt to claim a fingerprint-compatible ready standby child
   * before falling back to spawning on demand.
   */
  standbyPool?: StandbyChannelPool;
  /**
   * Optional hook returning a one-shot direct-bind request for `workspaceCwd`
   * (used by `POST /qwen/control/standby/bind`). When present, claims the
   * ready standby child directly (awaiting an in-progress warmup if needed)
   * and forwards the workspace env delta.
   */
  consumeDirectBindRequest?: (
    workspaceCwd: string,
  ) => DirectBindRequest | undefined;
}

export interface PreparedAcpChildLaunch {
  readonly cliEntry: string;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly nodeArgs: string[];
  readonly cliArgs: string[];
}

export function prepareAcpChildLaunch(input: {
  sourceEnv: Readonly<NodeJS.ProcessEnv>;
  childEnvOverrides?: Readonly<Record<string, string | undefined>>;
  enforcedCeiling?: number;
  extraArgs?: readonly string[];
}): PreparedAcpChildLaunch {
  const compiled = isCompiledBun();
  const cliEntry = compiled
    ? process.execPath
    : input.sourceEnv['QWEN_CLI_ENTRY'] || process.argv[1];
  if (!cliEntry) {
    throw new MissingCliEntryError();
  }
  const childEnv = scrubChildEnv(
    input.sourceEnv,
    SCRUBBED_CHILD_ENV_KEYS,
    input.childEnvOverrides,
  );
  childEnv['QWEN_CODE_NO_RELAUNCH'] = 'true';
  // Marks the child as daemon-spawned so its ACP channel fallback reports
  // channel=daemon in usage statistics (see cli/src/config/acp-channel-fallback.ts).
  childEnv['QWEN_CODE_SERVE'] = '1';

  const execArgs = process.execArgv.filter(
    (a) => !/^--inspect(-brk)?($|=)/.test(a),
  );
  const enforcedArgs =
    input.enforcedCeiling !== undefined
      ? applyChildHeapLimit(execArgs, childEnv, input.enforcedCeiling)
      : undefined;
  const nodeArgs =
    enforcedArgs ?? (compiled ? [] : [...execArgs, ...getAcpMemoryArgs()]);
  const cliArgs = ['--acp', ...(input.extraArgs ?? [])];
  return { cliEntry, childEnv, nodeArgs, cliArgs };
}

function attachAbortSignalToTrackedChild(
  trackedChild: TrackedChildProcess,
  signal?: AbortSignal,
): void {
  if (!signal) return;
  const abortSpawn = () => {
    try {
      trackedChild.killSync();
    } catch {
      // The child may have exited between the abort and the signal.
    }
  };
  signal.addEventListener('abort', abortSpawn, { once: true });
  void trackedChild.exited.then(
    () => signal.removeEventListener('abort', abortSpawn),
    () => signal.removeEventListener('abort', abortSpawn),
  );
  if (signal.aborted) {
    abortSpawn();
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('ACP channel spawn was aborted');
  }
}

function wrapSpawnedChildAsChannel(
  child: ChildProcess,
  trackedChild: TrackedChildProcess,
  options: Pick<SpawnChannelFactoryOptions, 'pipeLimits' | 'pipeHooks'>,
): AcpChannel {
  if (!child.stdin || !child.stdout) {
    trackedChild.killSync();
    throw new Error(
      'Spawned ACP child has no stdin/stdout — cannot establish NDJSON channel.',
    );
  }

  const writable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
  const readable = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const preparedResponses = options.pipeLimits
    ? new PreparedResponseBudget(options.pipeLimits)
    : undefined;
  const outboundOperations = options.pipeLimits
    ? new OutboundOperationBudget(options.pipeLimits)
    : undefined;
  let teardownStarted = false;
  let reportTransportFailure: ((error: unknown) => void) | undefined;
  let transportFailureReported = false;
  const transportFailed = options.pipeLimits
    ? new Promise<unknown>((resolve) => {
        reportTransportFailure = resolve;
      })
    : undefined;
  const failTransport = options.pipeLimits
    ? (error: unknown) => {
        if (
          (teardownStarted || trackedChild.isTerminating) &&
          error instanceof NdJsonUnexpectedEofError
        ) {
          preparedResponses?.close();
          outboundOperations?.close();
          child.stdout?.destroy();
          child.stdin?.destroy();
          return;
        }
        if (transportFailureReported) return;
        transportFailureReported = true;
        reportTransportFailure?.(error);
        reportTransportFailure = undefined;
        preparedResponses?.close();
        outboundOperations?.close();
        child.stdout?.destroy();
        child.stdin?.destroy();
        void trackedChild.terminate().catch(() => {});
        options.pipeHooks?.onTransportError?.(error);
      }
    : undefined;
  const pipeHooks = options.pipeLimits
    ? {
        ...options.pipeHooks,
        onMessageObserved: (observation: NdJsonMessageObservation) => {
          if (observation.direction === 'sent') {
            preparedResponses?.releaseMessage(observation.message);
          }
          options.pipeHooks?.onMessageObserved?.(observation);
        },
        onTransportError: failTransport,
      }
    : options.pipeHooks;
  const stream = ndJsonStream(
    writable,
    readable,
    pipeHooks,
    options.pipeLimits,
    options.pipeLimits ? validateDaemonInboundMessage : undefined,
    options.pipeLimits !== undefined,
  );

  return {
    stream,
    pid: child.pid,
    ...(transportFailed ? { transportFailed } : {}),
    ...(failTransport && options.pipeLimits
      ? {
          transportGuard: {
            maxActiveHandlers: options.pipeLimits.maxQueuedMessages,
            maxActiveHandlerBytes: options.pipeLimits.maxQueuedBytes,
            reserveOutboundOperation: (value) => {
              try {
                return outboundOperations?.reserve(value) ?? (() => {});
              } catch (error) {
                failTransport(error);
                throw error;
              }
            },
            reservePreparedResponse: (value) => {
              try {
                preparedResponses?.reserve(value);
              } catch (error) {
                failTransport(error);
                throw error;
              }
            },
            fail: failTransport,
          },
        }
      : {}),
    setShutdownPreparation: (prepare) => {
      trackedChild.prepareShutdown = prepare;
    },
    kill: (daemonShutdown = false) => {
      teardownStarted = true;
      return trackedChild.terminate(daemonShutdown);
    },
    killSync: () => {
      teardownStarted = true;
      trackedChild.killSync();
    },
    exited: trackedChild.exited,
    registryReleased: trackedChild.registryReleased,
  };
}

/**
 * Creates a `ChannelFactory` that spawns `qwen --acp` child processes.
 * Accepts an optional `onDiagnosticLine` callback that receives every
 * child-stderr line (already prefixed) so callers can tee to a log file
 * or structured logger without intercepting process.stderr globally.
 *
 * `defaultSpawnChannelFactory` below is `createSpawnChannelFactory()` —
 * no options, same behavior as before this refactor.
 */
export function createSpawnChannelFactory(
  options: SpawnChannelFactoryOptions = {},
): ChannelFactory {
  if (options.pipeLimits) validateNdJsonStreamLimits(options.pipeLimits);
  const policy = options.childHeapPolicy?.snapshot();
  const admissionEnforced =
    policy?.mode === 'admit' || policy?.mode === 'enforce';
  if (!options.processRegistry && admissionEnforced) {
    throw new TypeError(
      'ACP admission requires an explicit shared process registry.',
    );
  }
  const sourceEnv = options.sourceEnv ?? process.env;
  const enforcedCeiling =
    policy?.mode === 'enforce' ? policy.perChildCeilingMb : undefined;
  if (enforcedCeiling !== undefined) {
    if (
      enforcedCeiling === null ||
      !Number.isInteger(enforcedCeiling) ||
      enforcedCeiling <= 0
    ) {
      throw new TypeError(
        'ACP heap enforcement requires a positive heap ceiling.',
      );
    }
    applyChildHeapLimit(process.execArgv, { ...sourceEnv }, enforcedCeiling);
  }
  const processRegistry = options.processRegistry ?? new ProcessRegistry();
  const factory: ChannelFactory = async (
    workspaceCwd,
    childEnvOverrides,
    signal,
    startup,
  ) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('ACP channel spawn was aborted');
    }
    const launch = prepareAcpChildLaunch({
      sourceEnv,
      childEnvOverrides,
      enforcedCeiling,
      extraArgs: options.extraArgs,
    });

    const directBind = options.consumeDirectBindRequest?.(workspaceCwd);

    if (options.standbyPool) {
      if (directBind && options.standbyPool.snapshot().state !== 'ready') {
        const ready = await options.standbyPool.waitForReady(undefined, signal);
        if (!ready && !signal?.aborted) {
          options.onDiagnosticLine?.(
            `ACP standby directBind wait timed out or did not become ready for ${workspaceCwd}; falling back to cold spawn`,
            'warn',
          );
        }
      }
      const fingerprint = computeStandbyFingerprint({
        execPath: process.execPath,
        cliEntry: launch.cliEntry,
        nodeArgs: launch.nodeArgs,
        cliArgs: launch.cliArgs,
        childEnv: launch.childEnv,
        pipeLimits: options.pipeLimits,
      });
      const claimed = await options.standbyPool.tryClaim({
        fingerprint,
        workspaceCwd,
        capabilities: extractStandbyClaimCapabilities(childEnvOverrides),
        signal,
        ...(directBind
          ? {
              directBind: true,
              targetChildEnv: launch.childEnv,
              ...(directBind.standbyOnlyLightweightBootstrap
                ? { standbyOnlyLightweightBootstrap: true }
                : {}),
              ...(directBind.compiledIndexPath
                ? { compiledIndexPath: directBind.compiledIndexPath }
                : {}),
              ...(directBind.extensionPins &&
              directBind.extensionPins.length > 0
                ? { extensionPins: directBind.extensionPins }
                : {}),
              ...(directBind.modelSpec
                ? { modelSpec: directBind.modelSpec }
                : {}),
            }
          : {}),
      });
      if (claimed) {
        attachAbortSignalToTrackedChild(claimed.trackedChild, signal);
        const prefix = `[serve pid=${claimed.child.pid} cwd=${workspaceCwd}] `;
        claimed.switchStderrSink(
          createStderrForwarder({
            prefix,
            onDiagnosticLine: options.onDiagnosticLine,
          }),
        );
        return wrapSpawnedChildAsChannel(
          claimed.child,
          claimed.trackedChild,
          options,
        );
      }
    }

    // Reserve BEFORE deciding: the reservation is what makes this spawn
    // visible to any other spawn racing it, so the count below includes this
    // child and two concurrent spawns cannot both be told they are alone.
    let reservation = processRegistry.reserve();
    let child;
    // Everything between `reserve()` and `attach()` belongs inside this try.
    // `childHeapPolicy` is a public `createSpawnChannelFactory` option, so an
    // externally supplied `decide()` can throw; outside the try that would
    // reject the spawn while leaving the reservation held forever, inflating
    // `committedProcessCount` for every later spawn.
    try {
      let decision = options.childHeapPolicy?.decide(
        processRegistry.committedProcessCount,
      );
      const canEvictStandby = options.standbyPool?.hasActiveStandby() === true;
      if (
        decision?.refuse &&
        admissionEnforced &&
        (canEvictStandby || options.reclaimIdleChild)
      ) {
        reservation.cancel();
        if (startup) {
          startup.getTimeoutError = () =>
            new AcpChildCapacityExceededError(
              options.childHeapPolicy!.snapshot().maxConcurrentChildren!,
              processRegistry.committedProcessCount,
            );
        }
        try {
          if (canEvictStandby) {
            await options.standbyPool!.evict({ suppressReplenish: true });
          }
          const limit =
            options.childHeapPolicy!.snapshot().maxConcurrentChildren!;
          if (
            processRegistry.committedProcessCount >= limit &&
            options.reclaimIdleChild
          ) {
            await options.reclaimIdleChild(signal);
          }
        } catch (error) {
          options.onDiagnosticLine?.(
            `Idle ACP reclamation failed: ${String(error)}`,
            'warn',
          );
        } finally {
          if (startup) delete startup.getTimeoutError;
        }
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error('ACP channel spawn was aborted');
        }
        const limit =
          options.childHeapPolicy!.snapshot().maxConcurrentChildren!;
        if (processRegistry.committedProcessCount >= limit) {
          throw new AcpChildCapacityExceededError(
            limit,
            processRegistry.committedProcessCount,
          );
        }
        reservation = processRegistry.reserve();
        decision = options.childHeapPolicy!.decide(
          processRegistry.committedProcessCount,
        );
      }
      if (decision?.refuse) {
        const policy = options.childHeapPolicy!.snapshot();
        if (admissionEnforced) {
          throw new AcpChildCapacityExceededError(
            policy.maxConcurrentChildren!,
            processRegistry.committedProcessCount - 1,
          );
        }
      }
      const coldDirectBindBootstrap = directBind
        ? buildColdDirectBindBootstrapPayload(directBind)
        : undefined;
      const spawnEnv = coldDirectBindBootstrap
        ? {
            ...launch.childEnv,
            [PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]: JSON.stringify(
              coldDirectBindBootstrap,
            ),
          }
        : launch.childEnv;
      child = spawn(
        process.execPath,
        cliInvocationArgs(launch.nodeArgs, launch.cliEntry, launch.cliArgs),
        {
          cwd: workspaceCwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
          env: spawnEnv,
        },
      );
    } catch (error) {
      reservation.cancel();
      throw error;
    }
    const trackedChild = reservation.attach(child, { ownsProcessTree: true });
    options.standbyPool?.notifyColdSpawnSucceeded();
    attachAbortSignalToTrackedChild(trackedChild, signal);

    // Forward child stderr to the daemon's stderr line-by-line, with a
    // `[serve pid=… cwd=…]` prefix on each line so operators can
    // correlate stack traces back to the spawning request.
    if (child.stderr) {
      const prefix = `[serve pid=${child.pid} cwd=${workspaceCwd}] `;
      const forwarder = createStderrForwarder({
        prefix,
        onDiagnosticLine: options.onDiagnosticLine,
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', forwarder.onData);
      child.stderr.on('end', forwarder.onEnd);
      child.stderr.on('error', () => {
        // Don't crash the daemon if the pipe breaks; the child is
        // already gone or about to be.
      });
    }

    return wrapSpawnedChildAsChannel(child, trackedChild, options);
  };
  markChannelFactoryForwardsChildEnv(factory);
  return factory;
}

/**
 * Default channel factory: spawn the current Node executable running this
 * CLI's entry script in `--acp` mode. `process.argv[1]` resolves to the qwen
 * entry script when launched via the `qwen` bin shim.
 *
 * Note on `cwd`: CodeQL flags the `workspaceCwd` flow into `spawn({cwd})`
 * as an "uncontrolled data used in path expression" finding. That's the
 * Stage 1 trust model speaking — the caller (an operator-authorized HTTP
 * client) is treated as an extension of the operator. The agent already
 * runs as the same UID with shell-tool access, so restricting the spawn
 * cwd to a sandbox here would be theatre. Stage 4+ remote-sandbox swaps
 * this factory for a sandbox-aware variant; see the remote-sandbox plan.
 *
 * Lifted from `serve/src/httpAcpBridge.ts` to `@qwen-code/acp-bridge`
 * so `channels/base/AcpBridge.ts` and the VSCode IDE
 * companion can share one spawn implementation instead of each
 * reimplementing the child lifecycle (the current divergence noted in
 * `channel.ts`'s top-of-file comment).
 *
 * Preserved as `createSpawnChannelFactory()` (no options) for backward
 * compat. Use `createSpawnChannelFactory({ onDiagnosticLine })` to also
 * tee child stderr lines through an external callback.
 */
export const defaultSpawnChannelFactory: ChannelFactory =
  createSpawnChannelFactory();

/**
 * Environment variables stripped from the spawned `qwen --acp` child's
 * environment. Everything else is passed through — see the
 * threat-model rationale at the call site in `defaultSpawnChannelFactory`.
 *
 * `QWEN_SERVER_TOKEN`: the daemon's own bearer token, which the agent
 * doesn't need (it speaks to the daemon over stdio, not HTTP). Leaving
 * it in the child's env would let prompt injection turn the agent into
 * an authenticated client of its own daemon — an escalation the agent
 * doesn't otherwise have.
 *
 * `QWEN_CODE_SIMPLE`: an invocation-level bare-mode override. Letting a
 * daemon or IDE environment leak it into per-session `qwen --acp`
 * children silently disables skills in those children.
 *
 * `QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN`: daemon-local credential for the
 * loopback Guard provider. The ACP child reaches the daemon over its private
 * channel and never needs this token.
 *
 * `QWEN_MANAGED_RUNTIME_BROKER_TOKEN`: the Hosted Harness's Runtime Broker
 * credential. Only the daemon calls the Broker; a prompt-injected agent
 * holding it could drive Runtime executions directly.
 *
 * **WARNING**: this denylist is correct *only because the agent
 * already has unrestricted shell-tool access* — anything in the env
 * is reachable via `~/.bashrc`/`~/.aws/credentials`/etc. anyway.
 * Any future mode that **removes** shell-tool access (e.g. a
 * sandbox-locked agent variant) MUST switch this back to an
 * allowlist OR significantly expand the denylist to cover common
 * provider/CI/cloud secret prefixes (`OPENAI_*`, `ANTHROPIC_*`,
 * `AWS_*`, `GITHUB_TOKEN`, `CI_*`, `*_API_KEY`, `*_SECRET`, …).
 * See the remote-sandbox plan for Stage 4+.
 *
 * Defined at module scope so the Set is allocated once at load.
 */
const SCRUBBED_CHILD_ENV_KEYS: ReadonlySet<string> = new Set([
  'QWEN_SERVER_TOKEN',
  'QWEN_CODE_SIMPLE',
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
  PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV,
]);

/**
 * Build the env passed to the `qwen --acp` child. Pure function, exported
 * for unit-test access (the surrounding `defaultSpawnChannelFactory` is
 * unit-test-hostile because it actually spawns Node). Behavior:
 *
 *   1. Start from a shallow clone of `source` (no aliasing into the
 *      daemon's `process.env`).
 *   2. Delete every key listed in `scrubbed` (the daemon-internal
 *      child-env denylist; see the rationale on the constant).
 *   3. Apply `overrides` per-handle. `undefined` value deletes the key
 *      (lets an embedded caller scrub a stale inherited var without
 *      mutating the daemon's global `process.env`). Anything else
 *      assigns. **`overrides` CANNOT re-introduce a scrubbed key** —
 *      defense-in-depth so an operator passing
 *      `{ QWEN_SERVER_TOKEN: 'x' }` in overrides can't smuggle the
 *      daemon's bearer token back into the child.
 *
 * Used by `defaultSpawnChannelFactory` above. The split mirrors the
 * "scrub" comment block's structure 1:1; behavior is byte-identical to
 * the pre-extraction inline implementation.
 */
export function scrubChildEnv(
  source: NodeJS.ProcessEnv,
  scrubbed: ReadonlySet<string>,
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...source };
  for (const key of scrubbed) {
    delete childEnv[key];
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (scrubbed.has(key)) continue;
      if (value === undefined) {
        delete childEnv[key];
      } else {
        childEnv[key] = value;
      }
    }
  }
  return childEnv;
}
