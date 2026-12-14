/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  isSessionScannerWorkerEnabled,
  runSessionScannerWorker,
  startSessionScannerWorkerStream,
  type SessionScannerWorkerOp,
  type SessionScannerWorkerResult,
} from './session-scanner-worker.js';

export interface WorkerBackedChild extends EventEmitter {
  readonly stdin: null;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough | null;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  unref(): void;
}

class WorkerChildAdapter extends EventEmitter implements WorkerBackedChild {
  readonly stdin = null;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough | null;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private readonly abortController: AbortController;
  private closed = false;

  constructor(abortController: AbortController, hasStderr: boolean) {
    super();
    this.abortController = abortController;
    this.stdout = new PassThrough();
    this.stderr = hasStderr ? new PassThrough() : null;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (this.closed) return false;
    if (this.signalCode === null && typeof signal === 'string') {
      this.signalCode = signal;
    }
    if (!this.abortController.signal.aborted) {
      this.abortController.abort();
    }
    return true;
  }

  unref(): void {
    // Persistent worker lifecycle is managed by SessionScannerWorkerClient.
  }

  complete(
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrMessage?: string,
  ): void {
    if (this.closed) return;
    this.exitCode = code;
    this.signalCode = signal;
    if (this.stderr && !this.stderr.destroyed) {
      if (stderrMessage) {
        this.stderr.write(stderrMessage);
      }
      this.stderr.end();
    }
    if (!this.stdout.destroyed) {
      this.stdout.end();
    }
    if (this.abortController.signal.aborted) {
      // Callers that break out of stream iteration early (e.g. maxResults hit)
      // call kill() and then await 'close' before destroying stdout; draining
      // prevents PassThrough backpressure from stalling the 'end' -> 'close' chain.
      if (!this.stdout.destroyed) {
        this.stdout.resume();
      }
      if (this.stderr && !this.stderr.destroyed) {
        this.stderr.resume();
      }
    }

    const waitStreamDrain = (stream: PassThrough): Promise<void> => {
      if (stream.destroyed || stream.readableEnded) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const done = () => {
          stream.off('end', done);
          stream.off('close', done);
          resolve();
        };
        stream.once('end', done);
        stream.once('close', done);
      });
    };

    const waits: Array<Promise<void>> = [waitStreamDrain(this.stdout)];
    if (
      this.stderr &&
      (this.stderr.readableFlowing === true ||
        this.stderr.listenerCount('data') > 0)
    ) {
      waits.push(waitStreamDrain(this.stderr));
    }

    void Promise.all(waits).then(() => {
      if (this.closed) return;
      this.closed = true;
      this.emit('close', this.exitCode, this.signalCode);
    });
  }
}

export interface OpenWorkerChildOptions {
  readonly binaryPath: string;
  readonly op: SessionScannerWorkerOp;
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly hasStderr?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Atomically reserves an in-flight worker slot and starts a streaming
 * persistent-worker request behind a minimal ChildProcess-like adapter when
 * the worker supports `op`. Returns `undefined` when the caller should fall
 * through to a one-shot `spawn()` (worker disabled, old binary missing
 * capability, concurrency cap, backoff, oversized request frame, or broken
 * pipe at submission).
 */
export async function tryOpenWorkerBackedChild(
  options: OpenWorkerChildOptions,
): Promise<WorkerBackedChild | undefined> {
  if (!isSessionScannerWorkerEnabled()) {
    return undefined;
  }
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new Error('Aborted');
  }

  const localAbort = new AbortController();
  const onOuterAbort = () => {
    localAbort.abort(options.signal?.reason);
  };
  if (options.signal) {
    options.signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  const adapter = new WorkerChildAdapter(
    localAbort,
    options.hasStderr !== false,
  );

  const started = await startSessionScannerWorkerStream({
    binaryPath: options.binaryPath,
    op: options.op,
    args: options.args,
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    stream: true,
    ...(options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
    signal: localAbort.signal,
    onChunk: (chunk: string) => {
      if (!adapter.stdout.destroyed) {
        adapter.stdout.write(chunk);
      }
    },
  });

  if (started.kind === 'aborted') {
    options.signal?.removeEventListener('abort', onOuterAbort);
    throw options.signal?.reason ?? new Error('Aborted');
  }
  if (started.kind === 'fallback') {
    options.signal?.removeEventListener('abort', onOuterAbort);
    return undefined;
  }

  void started.result.then(
    (res: SessionScannerWorkerResult) => {
      options.signal?.removeEventListener('abort', onOuterAbort);
      if (res.kind === 'ok') {
        adapter.complete(0, null);
      } else if (res.kind === 'error') {
        adapter.complete(res.exitCode, null, res.message);
      } else if (res.kind === 'aborted') {
        adapter.complete(null, adapter.signalCode ?? 'SIGTERM');
      } else {
        adapter.complete(
          res.reason === 'timeout' ? null : 1,
          res.reason === 'timeout' ? 'SIGTERM' : null,
        );
      }
    },
    () => {
      options.signal?.removeEventListener('abort', onOuterAbort);
      adapter.complete(1, null);
    },
  );

  return adapter;
}

export async function tryRunNativeSelectViaWorker<TOk>(options: {
  readonly binaryPath: string;
  readonly args: readonly string[];
  readonly maxOutputBytes: number;
  readonly timeoutMs: number;
  readonly onUnsupportedBinary: (binaryPath: string) => void;
  readonly signal?: AbortSignal;
}): Promise<
  | {
      readonly kind: 'ok';
      readonly parsed: TOk;
      readonly stdoutBytes: number;
    }
  | { readonly kind: 'fallback'; readonly reason: string }
  | undefined
> {
  if (!isSessionScannerWorkerEnabled()) {
    return undefined;
  }
  const subcommand = options.args[0];
  if (
    subcommand !== 'select-restore' &&
    subcommand !== 'select-transcript-page'
  ) {
    return undefined;
  }

  const res = await runSessionScannerWorker({
    binaryPath: options.binaryPath,
    op: subcommand,
    args: options.args.slice(1),
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (res.kind === 'aborted') {
    throw options.signal?.reason ?? new Error('Aborted');
  }
  if (res.kind === 'error') {
    if (res.exitCode === 2) {
      options.onUnsupportedBinary(options.binaryPath);
      return { kind: 'fallback', reason: 'unsupported_subcommand' };
    }
    return { kind: 'fallback', reason: `exit_${String(res.exitCode)}` };
  }
  if (res.kind === 'fallback') {
    if (res.reason === 'timeout') {
      return { kind: 'fallback', reason: 'timeout' };
    }
    if (res.reason === 'output_limit') {
      return { kind: 'fallback', reason: 'stdout_cap' };
    }
    // Unsupported capability, concurrency cap, backoff, or worker exit:
    // fall through to one-shot spawn without losing native acceleration.
    return undefined;
  }

  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed['version'] !== 1
    ) {
      return { kind: 'fallback', reason: 'invalid_json_shape' };
    }
    return {
      kind: 'ok',
      parsed: parsed as unknown as TOk,
      stdoutBytes: Buffer.byteLength(res.stdout, 'utf8'),
    };
  } catch {
    return { kind: 'fallback', reason: 'json_parse_error' };
  }
}
