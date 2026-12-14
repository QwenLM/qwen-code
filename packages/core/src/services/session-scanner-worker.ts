/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('SESSION_SCANNER_WORKER');

export type SessionScannerWorkerOp =
  | 'scan-catalog'
  | 'scan-project-ids'
  | 'dir-fingerprint'
  | 'prune-transcript'
  | 'select-restore'
  | 'select-transcript-page'
  | 'summarize-usage'
  | 'search-sessions'
  | 'search-sessions-text'
  | 'verify-prefix'
  | 'scan-prompt-time'
  | 'scan-pr-commands'
  | 'scan-artifacts'
  | 'aggregate-token-ledger';

export const SESSION_SCANNER_WORKER_DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
export const SESSION_SCANNER_WORKER_DEFAULT_MAX_IN_FLIGHT = 64;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_LIVENESS_PING_TIMEOUT_MS = 1_500;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_STABLE_WINDOW_MS = 30_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;
const KILL_GRACE_MS = 200;
const MAX_EMPTY_FRAMES = 1024;
const MAX_WORKER_FRAME_CHARS = 96 * 1024 * 1024;
const DEFAULT_MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_WORKERS_BY_BINARY = 16;

const PERMANENT_SPAWN_ERROR_CODES = new Set([
  'ENOENT',
  'EACCES',
  'ENOEXEC',
  'EPERM',
]);

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export interface SessionScannerWorkerConfig {
  readonly idleTimeoutMs?: number;
  readonly maxInFlight?: number;
  readonly maxRequestBytes?: number;
  readonly handshakeTimeoutMs?: number;
  readonly livenessPingTimeoutMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly stableWindowMs?: number;
  readonly poolThreads?: number;
}

export interface SessionScannerWorkerRequest {
  readonly binaryPath: string;
  readonly op: SessionScannerWorkerOp;
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly stream?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly onChunk?: (chunk: string) => void;
}

export type SessionScannerWorkerFallbackReason =
  | 'disabled'
  | 'unsupported'
  | 'backoff'
  | 'concurrency_limit'
  | 'request_too_large'
  | 'spawn_error'
  | 'permanent_spawn_error'
  | 'handshake_timeout'
  | 'worker_exited'
  | 'protocol_error'
  | 'timeout'
  | 'busy'
  | 'output_limit';

export type SessionScannerWorkerResult =
  | { readonly kind: 'ok'; readonly stdout: string }
  | {
      readonly kind: 'error';
      readonly code: string;
      readonly exitCode: number;
      readonly message: string;
    }
  | { readonly kind: 'aborted' }
  | {
      readonly kind: 'fallback';
      readonly reason: SessionScannerWorkerFallbackReason;
    };

export interface SessionScannerWorkerStats {
  readonly binaryPath: string;
  readonly pid: number | null;
  readonly alive: boolean;
  readonly ready: boolean;
  readonly unsupported: boolean;
  readonly spawnCount: number;
  readonly completedRequests: number;
  readonly inFlightCount: number;
  readonly consecutiveCrashes: number;
  readonly restartBlockedUntil: number;
  readonly capabilities: readonly string[];
}

interface ResolvedConfig {
  idleTimeoutMs: number;
  maxInFlight: number;
  maxRequestBytes: number;
  handshakeTimeoutMs: number;
  livenessPingTimeoutMs: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  stableWindowMs: number;
  poolThreads?: number;
}

function resolveConfig(override?: SessionScannerWorkerConfig): ResolvedConfig {
  return {
    idleTimeoutMs:
      override?.idleTimeoutMs ?? SESSION_SCANNER_WORKER_DEFAULT_IDLE_TIMEOUT_MS,
    maxInFlight:
      override?.maxInFlight ?? SESSION_SCANNER_WORKER_DEFAULT_MAX_IN_FLIGHT,
    maxRequestBytes: override?.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
    handshakeTimeoutMs:
      override?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    livenessPingTimeoutMs:
      override?.livenessPingTimeoutMs ?? DEFAULT_LIVENESS_PING_TIMEOUT_MS,
    baseBackoffMs: override?.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS,
    maxBackoffMs: override?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    stableWindowMs: override?.stableWindowMs ?? DEFAULT_STABLE_WINDOW_MS,
    ...(override?.poolThreads !== undefined
      ? { poolThreads: override.poolThreads }
      : {}),
  };
}

let workerModeRefCount = 0;
let globalConfigOverride: SessionScannerWorkerConfig | undefined;

function isEnvTruthy(name: string): boolean {
  const value = process.env[name]?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
}

function isEnvFalsy(name: string): boolean {
  const value = process.env[name]?.trim();
  return value === '0' || value?.toLowerCase() === 'false';
}

export function isSessionScannerWorkerDisabled(): boolean {
  return (
    isEnvTruthy('QWEN_DISABLE_RUST_SESSION_SCAN') ||
    isEnvTruthy('QWEN_SESSION_SCAN_DISABLE') ||
    isEnvTruthy('QWEN_DISABLE_RUST_SESSION_SCAN_WORKER') ||
    isEnvFalsy('QWEN_SESSION_SCAN_WORKER')
  );
}

export function isSessionScannerWorkerEnabled(): boolean {
  if (isSessionScannerWorkerDisabled()) return false;
  if (isEnvTruthy('QWEN_SESSION_SCAN_WORKER')) return true;
  return workerModeRefCount > 0;
}

/**
 * Enables persistent worker mode for long-lived hosts such as `qwen serve`.
 * Returns an idempotent release function; ref-counted so overlapping hosts in
 * the same process do not prematurely disable one another.
 */
export function acquireSessionScannerWorkerMode(
  config?: SessionScannerWorkerConfig,
): () => void {
  if (config) {
    globalConfigOverride = config;
  }
  workerModeRefCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    workerModeRefCount = Math.max(0, workerModeRefCount - 1);
  };
}

export function setSessionScannerWorkerConfigForTesting(
  config: SessionScannerWorkerConfig | undefined,
): void {
  globalConfigOverride = config;
}

interface PendingRequest {
  readonly id: number;
  readonly op: SessionScannerWorkerOp;
  readonly stream: boolean;
  readonly maxOutputBytes: number;
  readonly timeoutMs: number;
  readonly onChunk?: (chunk: string) => void;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  readonly chunks: string[];
  collectedBytes: number;
  timer?: ReturnType<typeof setTimeout>;
  readonly resolve: (result: SessionScannerWorkerResult) => void;
}

interface ReadyHandshake {
  readonly capabilities: ReadonlySet<string>;
}

interface HandleRefCapable {
  ref?: () => void;
  unref?: () => void;
}

function setChildRefState(child: ChildProcess, referenced: boolean): void {
  const handles: Array<HandleRefCapable | null | undefined> = [
    child as unknown as HandleRefCapable,
    child.stdin as unknown as HandleRefCapable | null | undefined,
    child.stdout as unknown as HandleRefCapable | null | undefined,
    child.stderr as unknown as HandleRefCapable | null | undefined,
  ];
  if (referenced) {
    // Only keep child + stdout referenced while awaiting a response; stdin and
    // stderr stay unref'd so they never pin the event loop unexpectedly.
    handles[0]?.ref?.();
    handles[2]?.ref?.();
  } else {
    for (const h of handles) {
      h?.unref?.();
    }
  }
}

function isChildAlive(child: ChildProcess | undefined): child is ChildProcess {
  return (
    child !== undefined && child.exitCode === null && child.signalCode === null
  );
}

function terminateChildForcefully(child: ChildProcess): void {
  if (!isChildAlive(child)) return;
  try {
    child.stdin?.end();
  } catch {
    // Ignore already-closed stdin.
  }
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  if (!isChildAlive(child)) return;
  const clear = () => {
    clearTimeout(timer);
    child.off('exit', clear);
    child.off('close', clear);
  };
  const timer = setTimeout(() => {
    clear();
    if (!isChildAlive(child)) return;
    try {
      child.kill('SIGKILL');
    } catch {
      // Child exited before SIGKILL.
    }
  }, KILL_GRACE_MS);
  timer.unref?.();
  child.once('exit', clear);
  child.once('close', clear);
}

function waitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) {
    return promise.then((value) => ({ aborted: false, value }));
  }
  if (signal.aborted) {
    return Promise.resolve({ aborted: true });
  }
  return new Promise((resolve) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false, value });
      },
      () => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: true });
      },
    );
  });
}

class PersistentScannerWorker {
  readonly binaryPath: string;
  private child: ChildProcess | undefined;
  private ready = false;
  private capabilities: ReadonlySet<string> = new Set();
  private starting: Promise<boolean> | undefined;
  private unsupported = false;
  private spawnCount = 0;
  private completedRequests = 0;
  private consecutiveCrashes = 0;
  private restartBlockedUntil = 0;
  private readyAt = 0;
  private servedSinceStart = false;
  private nextRequestId = 1;
  private readonly inFlight = new Map<number, PendingRequest>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private livenessPingId: number | undefined;
  private livenessPingTimer: ReturnType<typeof setTimeout> | undefined;
  private cancelPendingHandshake:
    | ((reason: SessionScannerWorkerFallbackReason) => void)
    | undefined;
  private intentionalStop = false;
  private lastStartFailureReason: SessionScannerWorkerFallbackReason =
    'spawn_error';

  constructor(binaryPath: string) {
    this.binaryPath = binaryPath;
  }

  private config(): ResolvedConfig {
    return resolveConfig(globalConfigOverride);
  }

  getStats(): SessionScannerWorkerStats {
    return {
      binaryPath: this.binaryPath,
      pid: isChildAlive(this.child) ? (this.child.pid ?? null) : null,
      alive: isChildAlive(this.child),
      ready: this.ready && isChildAlive(this.child),
      unsupported: this.unsupported,
      spawnCount: this.spawnCount,
      completedRequests: this.completedRequests,
      inFlightCount: this.inFlight.size,
      consecutiveCrashes: this.consecutiveCrashes,
      restartBlockedUntil: this.restartBlockedUntil,
      capabilities: [...this.capabilities],
    };
  }

  async prepareOp(request: {
    readonly op: SessionScannerWorkerOp;
    readonly args: readonly string[];
    readonly stdin?: string;
    readonly stream?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<boolean> {
    if (request.signal?.aborted) {
      throw request.signal.reason ?? new Error('Aborted');
    }
    if (this.unsupported) {
      return false;
    }
    if (
      request.args.some(hasLoneSurrogate) ||
      (request.stdin !== undefined && hasLoneSurrogate(request.stdin))
    ) {
      return false;
    }
    const cfg = this.config();
    if (!this.ready && Date.now() < this.restartBlockedUntil) {
      return false;
    }
    if (this.inFlight.size >= cfg.maxInFlight) {
      return false;
    }
    const ensured = await waitWithAbort(this.ensureReady(cfg), request.signal);
    if (ensured.aborted) {
      throw request.signal?.reason ?? new Error('Aborted');
    }
    if (!ensured.value) {
      return false;
    }
    if (request.signal?.aborted) {
      throw request.signal.reason ?? new Error('Aborted');
    }
    if (!this.capabilities.has(request.op)) {
      return false;
    }
    if (this.inFlight.size >= cfg.maxInFlight) {
      return false;
    }
    const child = this.child;
    if (!isChildAlive(child) || !child.stdin || !child.stdin.writable) {
      return false;
    }
    const estimatedFrame =
      JSON.stringify({
        id: this.nextRequestId,
        op: request.op,
        args: request.args,
        ...(request.stdin ? { stdin: request.stdin } : {}),
        ...(request.stream ? { stream: true } : {}),
      }) + '\n';
    return Buffer.byteLength(estimatedFrame, 'utf8') <= cfg.maxRequestBytes;
  }

  async run(
    request: SessionScannerWorkerRequest,
  ): Promise<SessionScannerWorkerResult> {
    if (request.signal?.aborted) {
      return { kind: 'aborted' };
    }
    if (this.unsupported) {
      return { kind: 'fallback', reason: 'unsupported' };
    }
    if (
      request.args.some(hasLoneSurrogate) ||
      (request.stdin !== undefined && hasLoneSurrogate(request.stdin))
    ) {
      return { kind: 'fallback', reason: 'unsupported' };
    }
    const cfg = this.config();
    if (!this.ready && Date.now() < this.restartBlockedUntil) {
      return { kind: 'fallback', reason: 'backoff' };
    }
    if (this.inFlight.size >= cfg.maxInFlight) {
      return { kind: 'fallback', reason: 'concurrency_limit' };
    }

    const ensured = await waitWithAbort(this.ensureReady(cfg), request.signal);
    if (ensured.aborted) {
      return { kind: 'aborted' };
    }
    if (!ensured.value) {
      return {
        kind: 'fallback',
        reason: this.lastStartFailureReason,
      };
    }

    if (request.signal?.aborted) {
      return { kind: 'aborted' };
    }
    if (!this.capabilities.has(request.op)) {
      return { kind: 'fallback', reason: 'unsupported' };
    }
    if (this.inFlight.size >= cfg.maxInFlight) {
      return { kind: 'fallback', reason: 'concurrency_limit' };
    }
    const child = this.child;
    if (!isChildAlive(child) || !child.stdin || !child.stdin.writable) {
      return { kind: 'fallback', reason: 'worker_exited' };
    }

    const id = this.allocateId();
    const stream = request.stream === true || request.onChunk !== undefined;
    const frame =
      JSON.stringify({
        id,
        op: request.op,
        args: request.args,
        ...(request.stdin ? { stdin: request.stdin } : {}),
        ...(stream ? { stream: true } : {}),
      }) + '\n';
    if (Buffer.byteLength(frame, 'utf8') > cfg.maxRequestBytes) {
      return { kind: 'fallback', reason: 'request_too_large' };
    }

    this.clearIdleTimer();
    const timeoutMs = request.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const maxOutputBytes = request.maxOutputBytes ?? Number.MAX_SAFE_INTEGER;

    return new Promise<SessionScannerWorkerResult>((resolve) => {
      const entry: PendingRequest = {
        id,
        op: request.op,
        stream,
        maxOutputBytes,
        timeoutMs,
        ...(request.onChunk ? { onChunk: request.onChunk } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
        chunks: [],
        collectedBytes: 0,
        resolve,
      };

      const onAbort = () => {
        this.cancelInFlight(id, { kind: 'aborted' }, true);
      };
      if (request.signal) {
        (entry as { onAbort?: () => void }).onAbort = onAbort;
        request.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.inFlight.set(id, entry);
      setChildRefState(child, true);
      this.armRequestTimer(entry);

      if (!this.writeToChild(child, frame)) {
        this.failWorker(child, 'worker_exited', true);
      }
    });
  }

  private allocateId(): number {
    const id = this.nextRequestId;
    this.nextRequestId = id >= Number.MAX_SAFE_INTEGER - 1 ? 1 : id + 1;
    return id;
  }

  private ensureReady(cfg: ResolvedConfig): Promise<boolean> {
    if (this.ready && isChildAlive(this.child)) {
      return Promise.resolve(true);
    }
    if (this.starting) {
      return this.starting;
    }
    if (this.unsupported) {
      this.lastStartFailureReason = 'unsupported';
      return Promise.resolve(false);
    }
    if (Date.now() < this.restartBlockedUntil) {
      this.lastStartFailureReason = 'backoff';
      return Promise.resolve(false);
    }
    const startPromise = this.spawnAndHandshake(cfg).finally(() => {
      if (this.starting === startPromise) {
        this.starting = undefined;
        this.updateIdleAndRefState();
      }
    });
    this.starting = startPromise;
    return startPromise;
  }

  private spawnAndHandshake(cfg: ResolvedConfig): Promise<boolean> {
    this.clearIdleTimer();
    this.clearLivenessPing();
    this.intentionalStop = false;
    this.lastStartFailureReason = 'spawn_error';

    const args = ['worker'];
    if (cfg.poolThreads !== undefined) {
      args.push('--threads', String(cfg.poolThreads));
    }

    let child: ChildProcess;
    try {
      this.spawnCount += 1;
      child = spawn(this.binaryPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      this.recordSpawnError(code);
      return Promise.resolve(false);
    }

    if (!child.stdin || !child.stdout) {
      terminateChildForcefully(child);
      this.recordCrash();
      this.lastStartFailureReason = 'spawn_error';
      return Promise.resolve(false);
    }

    this.child = child;
    this.ready = false;
    this.servedSinceStart = false;
    setChildRefState(child, true);
    ensureProcessExitHookRegistered();

    return new Promise<boolean>((resolveHandshake) => {
      let handshakeDone = false;
      const finishHandshake = (ok: boolean, handshake?: ReadyHandshake) => {
        if (handshakeDone) return;
        handshakeDone = true;
        this.cancelPendingHandshake = undefined;
        clearTimeout(handshakeTimer);
        if (ok && handshake && this.child === child) {
          this.ready = true;
          this.readyAt = Date.now();
          this.capabilities = handshake.capabilities;
        }
        resolveHandshake(ok);
      };
      this.cancelPendingHandshake = (reason) => {
        this.lastStartFailureReason = reason;
        finishHandshake(false);
      };

      const handshakeTimer = setTimeout(() => {
        if (handshakeDone) return;
        debugLogger.warn(
          `Persistent session-scan worker ${this.binaryPath} failed to emit ready frame within ${cfg.handshakeTimeoutMs}ms.`,
        );
        this.failWorker(child, 'handshake_timeout', true);
        finishHandshake(false);
      }, cfg.handshakeTimeoutMs);
      handshakeTimer.unref?.();

      const stderrChunks: string[] = [];
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderrChunks.length < 8) stderrChunks.push(chunk);
      });
      child.stdin?.on('error', () => {
        // Pipe closure is handled by close/exit handlers.
      });

      const decoder = new StringDecoder('utf8');
      let pending = '';
      let emptyLines = 0;

      const handleRawLine = (rawLine: string) => {
        if (this.child !== child) return;
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line) {
          emptyLines += 1;
          if (emptyLines > MAX_EMPTY_FRAMES) {
            this.lastStartFailureReason = 'protocol_error';
            this.failWorker(child, 'protocol_error', true);
            finishHandshake(false);
          }
          return;
        }
        emptyLines = 0;

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          this.lastStartFailureReason = 'protocol_error';
          this.failWorker(child, 'protocol_error', true);
          finishHandshake(false);
          return;
        }
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          this.lastStartFailureReason = 'protocol_error';
          this.failWorker(child, 'protocol_error', true);
          finishHandshake(false);
          return;
        }

        const frame = parsed as Record<string, unknown>;
        const type = frame['type'];
        const id = frame['id'];
        if (
          typeof type !== 'string' ||
          typeof id !== 'number' ||
          !Number.isInteger(id) ||
          id < 0
        ) {
          this.lastStartFailureReason = 'protocol_error';
          this.failWorker(child, 'protocol_error', true);
          finishHandshake(false);
          return;
        }

        if (!handshakeDone) {
          if (
            type !== 'ready' ||
            frame['version'] !== 1 ||
            !Array.isArray(frame['capabilities']) ||
            !frame['capabilities'].every((c) => typeof c === 'string')
          ) {
            this.lastStartFailureReason = 'protocol_error';
            this.failWorker(child, 'protocol_error', true);
            finishHandshake(false);
            return;
          }
          finishHandshake(true, {
            capabilities: new Set(frame['capabilities'] as string[]),
          });
          return;
        }

        this.dispatchFrame(child, id, type, frame);
      };

      const processText = (text: string) => {
        let offset = 0;
        while (offset < text.length && this.child === child) {
          const nl = text.indexOf('\n', offset);
          if (nl === -1) {
            const tail = text.slice(offset);
            if (pending.length + tail.length > MAX_WORKER_FRAME_CHARS) {
              this.lastStartFailureReason = 'protocol_error';
              this.failWorker(child, 'protocol_error', true);
              finishHandshake(false);
              return;
            }
            pending += tail;
            return;
          }
          const segment = text.slice(offset, nl);
          if (pending.length + segment.length > MAX_WORKER_FRAME_CHARS) {
            this.lastStartFailureReason = 'protocol_error';
            this.failWorker(child, 'protocol_error', true);
            finishHandshake(false);
            return;
          }
          const line = pending ? pending + segment : segment;
          pending = '';
          handleRawLine(line);
          offset = nl + 1;
        }
      };

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (this.child !== child) return;
        const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
        processText(text);
      });

      child.stdout?.on('end', () => {
        if (this.child !== child) return;
        const tail = decoder.end();
        if (tail) processText(tail);
        if (pending) {
          const rem = pending;
          pending = '';
          handleRawLine(rem);
        }
      });

      child.stdout?.on('error', () => {
        // Handled by close/exit.
      });

      child.once('error', (err: NodeJS.ErrnoException) => {
        if (this.child !== child) return;
        this.recordSpawnError(err.code);
        const failureReason = this.lastStartFailureReason;
        finishHandshake(false);
        this.cleanupDeadChild(child, failureReason);
      });

      child.once('close', (code, signal) => {
        if (this.child !== child) return;
        if (!handshakeDone) {
          if (code === 2 && !this.intentionalStop) {
            this.unsupported = true;
            this.lastStartFailureReason = 'unsupported';
            debugLogger.debug(
              `Session-scan helper ${this.binaryPath} does not support persistent worker mode (exit 2); falling back to one-shot.`,
            );
          } else if ((code === 126 || code === 127) && !this.intentionalStop) {
            this.unsupported = true;
            this.lastStartFailureReason = 'permanent_spawn_error';
            debugLogger.warn(
              `Persistent session-scan worker ${this.binaryPath} failed permanently (exit ${code}); disabling worker for this binary.`,
            );
          } else if (!this.intentionalStop) {
            this.recordCrash();
            this.lastStartFailureReason = 'worker_exited';
            const stderrText = stderrChunks.join('').trim();
            debugLogger.warn(
              `Persistent session-scan worker exited before ready (code=${code}, signal=${signal})${stderrText ? `: ${stderrText}` : ''}.`,
            );
          }
          const failureReason = this.lastStartFailureReason;
          finishHandshake(false);
          this.cleanupDeadChild(child, failureReason);
          return;
        }

        if (!this.intentionalStop) {
          this.recordCrash();
          const stderrText = stderrChunks.join('').trim();
          debugLogger.warn(
            `Persistent session-scan worker ${this.binaryPath} exited unexpectedly (code=${code}, signal=${signal}, crashes=${this.consecutiveCrashes})${stderrText ? `: ${stderrText}` : ''}.`,
          );
        }
        this.cleanupDeadChild(child, 'worker_exited');
      });
    });
  }

  private dispatchFrame(
    child: ChildProcess,
    id: number,
    type: string,
    frame: Record<string, unknown>,
  ): void {
    if (type === 'pong') {
      if (this.livenessPingId !== undefined && id === this.livenessPingId) {
        this.clearLivenessPing();
      }
      return;
    }
    if (type === 'shutdown_ack') {
      return;
    }
    if (id === 0 && type === 'error') {
      debugLogger.warn(
        `Persistent session-scan worker ${this.binaryPath} reported protocol-level error: ${String(frame['message'] ?? 'unknown')}`,
      );
      this.failWorker(child, 'protocol_error', true);
      return;
    }

    const entry = this.inFlight.get(id);
    if (!entry) {
      // Late frame for an already cancelled/timed-out request; ignore safely.
      return;
    }

    if (type === 'chunk') {
      const data = frame['data'];
      if (typeof data !== 'string') {
        this.failWorker(child, 'protocol_error', true);
        return;
      }
      entry.collectedBytes += Buffer.byteLength(data, 'utf8');
      if (entry.collectedBytes > entry.maxOutputBytes) {
        this.cancelInFlight(
          id,
          { kind: 'fallback', reason: 'output_limit' },
          true,
        );
        return;
      }
      this.armRequestTimer(entry);
      if (entry.onChunk) {
        entry.onChunk(data);
      } else {
        entry.chunks.push(data);
      }
      return;
    }

    if (type === 'ok') {
      const stdout = frame['stdout'];
      if (
        typeof stdout !== 'string' ||
        entry.chunks.length > 0 ||
        entry.collectedBytes > 0
      ) {
        this.failWorker(child, 'protocol_error', true);
        return;
      }
      const bytes = Buffer.byteLength(stdout, 'utf8');
      if (bytes > entry.maxOutputBytes) {
        this.settleInFlight(id, { kind: 'fallback', reason: 'output_limit' });
        return;
      }
      this.markHealthyCompletion();
      if (entry.onChunk) {
        if (stdout.length > 0) entry.onChunk(stdout);
        this.settleInFlight(id, { kind: 'ok', stdout: '' });
      } else {
        this.settleInFlight(id, { kind: 'ok', stdout });
      }
      return;
    }

    if (type === 'done') {
      this.markHealthyCompletion();
      const stdout = entry.onChunk ? '' : entry.chunks.join('');
      this.settleInFlight(id, { kind: 'ok', stdout });
      return;
    }

    if (type === 'cancelled') {
      this.settleInFlight(id, { kind: 'aborted' });
      return;
    }

    if (type === 'error') {
      const code = typeof frame['code'] === 'string' ? frame['code'] : 'io';
      const exitCode =
        typeof frame['exitCode'] === 'number' &&
        Number.isInteger(frame['exitCode'])
          ? frame['exitCode']
          : 1;
      const message =
        typeof frame['message'] === 'string'
          ? frame['message']
          : 'worker error';
      if (code === 'busy') {
        this.settleInFlight(id, { kind: 'fallback', reason: 'busy' });
        return;
      }
      if (code === 'unsupported_op') {
        this.settleInFlight(id, { kind: 'fallback', reason: 'unsupported' });
        return;
      }
      this.markHealthyCompletion();
      this.settleInFlight(id, { kind: 'error', code, exitCode, message });
      return;
    }

    this.failWorker(child, 'protocol_error', true);
  }

  private markHealthyCompletion(): void {
    this.completedRequests += 1;
    this.servedSinceStart = true;
    this.consecutiveCrashes = 0;
    this.restartBlockedUntil = 0;
  }

  private recordSpawnError(code: string | undefined): void {
    if (code && PERMANENT_SPAWN_ERROR_CODES.has(code)) {
      this.lastStartFailureReason = 'permanent_spawn_error';
      this.unsupported = true;
    } else {
      this.lastStartFailureReason = 'spawn_error';
      this.recordCrash();
    }
  }

  private recordCrash(): void {
    const cfg = this.config();
    const now = Date.now();
    if (
      this.servedSinceStart &&
      this.readyAt > 0 &&
      now - this.readyAt >= cfg.stableWindowMs
    ) {
      this.consecutiveCrashes = 0;
    }
    this.consecutiveCrashes += 1;
    const shift = Math.min(this.consecutiveCrashes - 1, 16);
    const backoff = Math.min(cfg.maxBackoffMs, cfg.baseBackoffMs * 2 ** shift);
    this.restartBlockedUntil = now + backoff;
  }

  private armRequestTimer(entry: PendingRequest): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (!this.inFlight.has(entry.id)) return;
      debugLogger.warn(
        `Persistent session-scan worker request ${entry.op} (#${entry.id}) timed out after ${entry.timeoutMs}ms; cancelling and falling back.`,
      );
      this.cancelInFlight(
        entry.id,
        { kind: 'fallback', reason: 'timeout' },
        true,
      );
      this.probeWorkerLiveness();
    }, entry.timeoutMs);
    entry.timer.unref?.();
  }

  private probeWorkerLiveness(): void {
    const child = this.child;
    if (
      !isChildAlive(child) ||
      !this.ready ||
      this.livenessPingId !== undefined
    ) {
      return;
    }
    const cfg = this.config();
    const pingId = this.allocateId();
    this.livenessPingId = pingId;
    this.livenessPingTimer = setTimeout(() => {
      this.livenessPingTimer = undefined;
      this.livenessPingId = undefined;
      if (this.child !== child || !isChildAlive(child)) return;
      debugLogger.warn(
        `Persistent session-scan worker ${this.binaryPath} missed liveness ping (${cfg.livenessPingTimeoutMs}ms); killing and restarting on demand.`,
      );
      this.failWorker(child, 'worker_exited', true);
    }, cfg.livenessPingTimeoutMs);
    this.livenessPingTimer.unref?.();

    if (
      !this.writeToChild(
        child,
        `${JSON.stringify({ id: pingId, op: 'ping' })}\n`,
      )
    ) {
      this.clearLivenessPing();
      this.failWorker(child, 'worker_exited', true);
    }
  }

  private clearLivenessPing(): void {
    if (this.livenessPingTimer !== undefined) {
      clearTimeout(this.livenessPingTimer);
      this.livenessPingTimer = undefined;
    }
    this.livenessPingId = undefined;
  }

  private writeToChild(child: ChildProcess, payload: string): boolean {
    if (!isChildAlive(child) || !child.stdin || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(payload, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  private cancelInFlight(
    id: number,
    result: SessionScannerWorkerResult,
    sendCancelFrame: boolean,
  ): void {
    const child = this.child;
    this.settleInFlight(id, result);
    if (sendCancelFrame && isChildAlive(child) && this.ready) {
      if (
        !this.writeToChild(child, `${JSON.stringify({ id, op: 'cancel' })}\n`)
      ) {
        this.failWorker(child, 'worker_exited', true);
      }
    }
  }

  private settleInFlight(id: number, result: SessionScannerWorkerResult): void {
    const entry = this.inFlight.get(id);
    if (!entry) return;
    this.inFlight.delete(id);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    entry.resolve(result);
    this.updateIdleAndRefState();
  }

  private failWorker(
    child: ChildProcess,
    reason: SessionScannerWorkerFallbackReason,
    countCrash: boolean,
  ): void {
    if (this.child !== child) return;
    if (countCrash && !this.intentionalStop) {
      this.recordCrash();
    }
    this.intentionalStop = true;
    terminateChildForcefully(child);
    this.cleanupDeadChild(child, reason);
  }

  private cleanupDeadChild(
    child: ChildProcess,
    reason: SessionScannerWorkerFallbackReason,
  ): void {
    if (this.child === child) {
      this.child = undefined;
    }
    this.ready = false;
    this.clearIdleTimer();
    this.clearLivenessPing();
    this.cancelPendingHandshake?.(reason);
    const pendingIds = [...this.inFlight.keys()];
    for (const id of pendingIds) {
      this.settleInFlight(id, { kind: 'fallback', reason });
    }
    maybeUnregisterProcessExitHook();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private updateIdleAndRefState(): void {
    const child = this.child;
    if (!isChildAlive(child)) {
      this.clearIdleTimer();
      return;
    }
    if (this.inFlight.size > 0 || this.starting !== undefined) {
      this.clearIdleTimer();
      setChildRefState(child, true);
      return;
    }
    setChildRefState(child, false);
    const idleMs = this.config().idleTimeoutMs;
    if (idleMs <= 0) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inFlight.size > 0 || this.starting !== undefined) return;
      void this.shutdown(DEFAULT_SHUTDOWN_GRACE_MS);
    }, idleMs);
    this.idleTimer.unref?.();
  }

  shutdownSync(): void {
    this.clearIdleTimer();
    this.clearLivenessPing();
    const child = this.child;
    this.intentionalStop = true;
    this.child = undefined;
    this.ready = false;
    this.cancelPendingHandshake?.('worker_exited');
    const pendingIds = [...this.inFlight.keys()];
    for (const id of pendingIds) {
      this.settleInFlight(id, { kind: 'fallback', reason: 'worker_exited' });
    }
    if (isChildAlive(child)) {
      try {
        child.stdin?.end();
      } catch {
        // Ignore pipe errors during process exit.
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
    }
  }

  async shutdown(timeoutMs = DEFAULT_SHUTDOWN_GRACE_MS): Promise<void> {
    this.clearIdleTimer();
    this.clearLivenessPing();
    const child = this.child;
    this.intentionalStop = true;
    this.child = undefined;
    this.ready = false;
    this.cancelPendingHandshake?.('worker_exited');

    const pendingIds = [...this.inFlight.keys()];
    for (const id of pendingIds) {
      this.settleInFlight(id, { kind: 'fallback', reason: 'worker_exited' });
    }

    if (!isChildAlive(child)) {
      maybeUnregisterProcessExitHook();
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let killFallback: ReturnType<typeof setTimeout> | undefined;
      // Re-ref the child handle while explicitly awaiting shutdown so a host
      // with no other active handles (e.g. after closing its HTTP server)
      // does not exit with an unsettled promise before the worker terminates.
      (child as unknown as HandleRefCapable).ref?.();
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killFallback !== undefined) {
          clearTimeout(killFallback);
          killFallback = undefined;
        }
        child.off('exit', done);
        child.off('close', done);
        maybeUnregisterProcessExitHook();
        resolve();
      };
      child.once('exit', done);
      child.once('close', done);

      const timer = setTimeout(() => {
        terminateChildForcefully(child);
        killFallback = setTimeout(done, KILL_GRACE_MS + 50);
        killFallback.unref?.();
      }, timeoutMs);
      timer.unref?.();

      try {
        if (child.stdin?.writable) {
          child.stdin.write(
            `${JSON.stringify({ id: 0, op: 'shutdown', force: true })}\n`,
            'utf8',
          );
          child.stdin.end();
        } else {
          terminateChildForcefully(child);
        }
      } catch {
        terminateChildForcefully(child);
      }
    });
  }
}

const workersByBinary = new Map<string, PersistentScannerWorker>();
let exitHookRegistered = false;

function onProcessExit(): void {
  for (const worker of workersByBinary.values()) {
    worker.shutdownSync();
  }
}

function ensureProcessExitHookRegistered(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on('exit', onProcessExit);
}

function maybeUnregisterProcessExitHook(): void {
  if (!exitHookRegistered) return;
  for (const worker of workersByBinary.values()) {
    if (worker.getStats().alive) return;
  }
  exitHookRegistered = false;
  process.off('exit', onProcessExit);
}

function getOrCreateWorker(binaryPath: string): PersistentScannerWorker {
  const existing = workersByBinary.get(binaryPath);
  if (existing) return existing;
  if (workersByBinary.size >= MAX_WORKERS_BY_BINARY) {
    for (const [key, worker] of workersByBinary) {
      const stats = worker.getStats();
      if (!stats.alive && stats.inFlightCount === 0) {
        workersByBinary.delete(key);
        if (workersByBinary.size < MAX_WORKERS_BY_BINARY) break;
      }
    }
    if (workersByBinary.size >= MAX_WORKERS_BY_BINARY) {
      const oldestKey = workersByBinary.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = workersByBinary.get(oldestKey);
        workersByBinary.delete(oldestKey);
        void oldest?.shutdown();
      }
    }
  }
  const worker = new PersistentScannerWorker(binaryPath);
  workersByBinary.set(binaryPath, worker);
  return worker;
}

export async function prepareSessionScannerWorkerOp(request: {
  readonly binaryPath: string;
  readonly op: SessionScannerWorkerOp;
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly stream?: boolean;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  if (!isSessionScannerWorkerEnabled()) {
    return false;
  }
  const client = getOrCreateWorker(request.binaryPath);
  return client.prepareOp(request);
}

export async function runSessionScannerWorker(
  request: SessionScannerWorkerRequest,
): Promise<SessionScannerWorkerResult> {
  if (!isSessionScannerWorkerEnabled()) {
    return { kind: 'fallback', reason: 'disabled' };
  }
  return getOrCreateWorker(request.binaryPath).run(request);
}

export async function shutdownSessionScannerWorkers(
  timeoutMs = DEFAULT_SHUTDOWN_GRACE_MS,
): Promise<void> {
  const workers = [...workersByBinary.values()];
  workersByBinary.clear();
  await Promise.all(workers.map((w) => w.shutdown(timeoutMs)));
  maybeUnregisterProcessExitHook();
}

export function clearSessionScannerWorkerForBinary(binaryPath: string): void {
  const worker = workersByBinary.get(binaryPath);
  if (!worker) return;
  workersByBinary.delete(binaryPath);
  void worker.shutdown(250);
}

export function getSessionScannerWorkerStatsForTesting(
  binaryPath?: string,
):
  | SessionScannerWorkerStats
  | readonly SessionScannerWorkerStats[]
  | undefined {
  if (binaryPath !== undefined) {
    return workersByBinary.get(binaryPath)?.getStats();
  }
  return [...workersByBinary.values()].map((w) => w.getStats());
}

export async function resetSessionScannerWorkersForTesting(): Promise<void> {
  await shutdownSessionScannerWorkers(250);
  workerModeRefCount = 0;
  globalConfigOverride = undefined;
}
