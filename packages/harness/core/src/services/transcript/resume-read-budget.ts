/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Used by the writer to bound Code Mode details before serialization. */
export function countResumeEntryItems(
  value: unknown,
  limits: { readonly maxDepth: number; readonly maxNestedItemsPerEntry: number },
  {check, maxTextChars = Infinity}: { check?: () => void; maxTextChars?: number } = {},
): number {
  let stringBudget = maxTextChars;
  const stack: Array<{ value: unknown; depth: number }> = [
    { value, depth: 1 },
  ];
  let count = 0;
  const addChild = (child: unknown, depth: number) => {
    ++count;
    if (typeof child === 'string') stringBudget -= child.length;
    if ((count & 255) === 0) check?.();
    if (child !== null && typeof child === 'object')
      stack.push({ value: child, depth });
  };
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.value === null || typeof current.value !== 'object') continue;
    if (current.depth > limits.maxDepth) return Infinity;
    if (Array.isArray(current.value)) {
      if (current.value.length > limits.maxNestedItemsPerEntry - count)
        return Infinity;
      for (let index = 0; index < current.value.length; index++) {
        addChild(current.value[index], current.depth + 1);
      }
    } else {
      const record = current.value as Record<string, unknown>;
      for (const key in record) {
        if (Object.hasOwn(record, key)) {
          stringBudget -= key.length;
          if (count >= limits.maxNestedItemsPerEntry || stringBudget < 0) return Infinity;
          addChild(record[key], current.depth + 1);
        }
      }
    }
  }
  return stringBudget < 0 ? Infinity : count;
}

export type ResumeReadErrorReason =
  | 'snapshot'
  | 'conflict'
  | 'cancelled'
  | 'timeout'
  | 'busy'
  | 'unsafe';

export class ResumeReadError extends Error {
  readonly code: string;
  readonly reason: ResumeReadErrorReason;

  constructor(reason: ResumeReadErrorReason) {
    super(`Transcript resume failed: ${reason}.`);
    this.name = 'ResumeReadError';
    this.reason = reason;
    this.code = `RESUME_READ_${reason.toUpperCase()}`;
  }
}

export function isResumeReadError(value: unknown): value is ResumeReadError {
  return value instanceof ResumeReadError;
}

export interface ResumeReadStats {
  readonly bytesRead: number;
  readonly retainedBytes: number;
  readonly retainedEntries: number;
  readonly metadataBytes: number;
  readonly metadataEntries: number;
  readonly snapshotRetries: number;
}

export interface ResumeReadAttempt {
  readonly signal: AbortSignal;
  readonly stats: ResumeReadStats;
  check(): void;
  addReadBytes(n: number): void;
  recordRetainedLine(bytes: number, metadata: boolean): void;
  resetRetained(): void;
  retrySnapshot(): void;
  run<T>(operation: () => Promise<T>): Promise<T>;
  /** 是否有外层 run() 仍在执行；用于避免嵌套持有者提前释放共享名额。 */
  hasActiveRun(): boolean;
  finish(): void;
}

const MAX_ACTIVE_ATTEMPTS = 4;
const MAX_WAITING_ATTEMPTS = 64;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const activeAttempts = new Set<ManagedResumeReadAttempt>();
const waitingAttempts: ManagedResumeReadAttempt[] = [];

export async function beginResumeRead(
  options: { signal?: AbortSignal; limits?: { timeoutMs?: number } } = {},
): Promise<ResumeReadAttempt> {
  if (options.signal?.aborted) throw new ResumeReadError('cancelled');
  const { limits } = options;
  if (
    limits &&
    Object.entries(limits).some(
      ([key, value]) => key !== 'timeoutMs' && value !== Infinity,
    )
  ) {
    throw new TypeError(
      'beginResumeRead no longer supports finite limits on transcript capacity.',
    );
  }
  const timeoutMs = limits?.timeoutMs;
  let deadline: number | undefined;
  if (timeoutMs !== undefined && timeoutMs !== Infinity) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
      throw new ResumeReadError('unsafe');
    }
    deadline = performance.now() + timeoutMs;
  }
  if (waitingAttempts.length >= MAX_WAITING_ATTEMPTS) {
    throw new ResumeReadError('busy');
  }
  const attempt = await new Promise<ManagedResumeReadAttempt>(
    (resolve, reject) => {
      const candidate = new ManagedResumeReadAttempt(
        options.signal,
        deadline,
        resolve,
        reject,
      );
      if (activeAttempts.size < MAX_ACTIVE_ATTEMPTS) {
        activeAttempts.add(candidate);
      } else {
        waitingAttempts.push(candidate);
      }
      candidate.start();
      if (activeAttempts.has(candidate)) candidate.admit();
    },
  );
  attempt.check();
  return attempt;
}

function releaseAttempt(attempt: ManagedResumeReadAttempt): void {
  if (!activeAttempts.delete(attempt)) {
    const index = waitingAttempts.indexOf(attempt);
    if (index >= 0) waitingAttempts.splice(index, 1);
    return;
  }
  const next = waitingAttempts.shift();
  if (next) {
    activeAttempts.add(next);
    next.admit();
  }
}

class ManagedResumeReadAttempt implements ResumeReadAttempt {
  private readonly abortController = new AbortController();
  readonly signal = this.abortController.signal;
  private terminalError?: ResumeReadError;
  private timer?: ReturnType<typeof setTimeout>;
  private finished = false;
  private released = false;
  private running = 0;
  private counters = {
    bytesRead: 0,
    retainedBytes: 0,
    retainedEntries: 0,
    metadataBytes: 0,
    metadataEntries: 0,
    snapshotRetries: 0,
  };
  private readonly onAbort = () => this.stop(new ResumeReadError('cancelled'));

  constructor(
    private readonly externalSignal: AbortSignal | undefined,
    private readonly deadline: number | undefined,
    private readonly resolveAdmission: (
      attempt: ManagedResumeReadAttempt,
    ) => void,
    private readonly rejectAdmission: (error: ResumeReadError) => void,
  ) {}

  get stats(): ResumeReadStats {
    return Object.freeze({ ...this.counters });
  }

  start(): void {
    this.externalSignal?.addEventListener('abort', this.onAbort, {
      once: true,
    });
    if (this.externalSignal?.aborted) {
      this.onAbort();
    } else if (this.deadline !== undefined) {
      this.armTimeout(this.deadline);
    }
  }

  private armTimeout(deadline: number): void {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) {
      this.stop(new ResumeReadError('timeout'));
      return;
    }
    // Longer delays overflow a single Node timer. Keep the original deadline.
    this.timer = setTimeout(
      () => this.armTimeout(deadline),
      Math.min(remaining, MAX_TIMER_DELAY_MS),
    );
    this.timer.unref();
  }

  admit(): void {
    try {
      this.check();
      this.resolveAdmission(this);
    } catch {
      // check 已完成终态和队列清理，排队 Promise 由 finish 拒绝。
    }
  }

  check(): void {
    // Synchronous decoding can reach a deadline before its timer gets to run.
    if (
      !this.terminalError &&
      this.deadline !== undefined &&
      performance.now() >= this.deadline
    ) {
      this.stop(new ResumeReadError('timeout'));
    }
    if (this.terminalError) throw this.terminalError;
  }

  private stop(error: ResumeReadError): void {
    this.terminalError ??= error;
    this.finish();
  }

  addReadBytes(n: number): void {
    this.check();
    this.counters.bytesRead += n;
  }

  recordRetainedLine(bytes: number, metadata: boolean): void {
    this.counters.retainedBytes += bytes;
    this.counters.retainedEntries++;
    if (metadata) {
      this.counters.metadataBytes += bytes;
      this.counters.metadataEntries++;
    }
  }

  resetRetained(): void {
    this.counters.retainedBytes = 0;
    this.counters.retainedEntries = 0;
    this.counters.metadataBytes = 0;
    this.counters.metadataEntries = 0;
  }

  retrySnapshot(): void {
    this.check();
    if (this.counters.snapshotRetries >= 1) {
      const error = new ResumeReadError('snapshot');
      this.stop(error);
      throw error;
    }
    this.counters.snapshotRetries++;
  }

  /**
   * 允许嵌套调用：running 计数保证只有所有外层都退出且已 finish 时才归还准入，
   * 内层不能提前释放外层仍在使用的共享名额。
   */
  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.check();
    this.running++;
    try {
      const result = await operation();
      this.check();
      return result;
    } catch (error) {
      this.check();
      // 非恢复错误不改写终态：交给持有方 finally 释放，否则嵌套 run 会把真实
      // I/O / 投影错误覆盖成 cancelled，并让共享 attempt 的其余候选无法继续。
      if (isResumeReadError(error)) this.stop(error);
      throw error;
    } finally {
      this.running--;
      this.releaseIfStopped();
    }
  }

  hasActiveRun(): boolean {
    return this.running > 0;
  }

  finish(): void {
    if (!this.finished) {
      this.finished = true;
      this.terminalError ??= new ResumeReadError('cancelled');
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      this.externalSignal?.removeEventListener('abort', this.onAbort);
      this.abortController.abort(this.terminalError);
      this.rejectAdmission(this.terminalError);
    }
    this.releaseIfStopped();
  }

  private releaseIfStopped(): void {
    // 等正在退出的读取进入 finally 后，再把它占用的名额交给等待者。
    if (!this.finished || this.running > 0 || this.released) return;
    this.released = true;
    releaseAttempt(this);
  }
}
