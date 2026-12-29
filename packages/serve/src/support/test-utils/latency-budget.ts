/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import { expect } from 'vitest';

/** Options for {@link expectWithinLatencyBudget}. */
export interface LatencyBudgetOptions {
  /**
   * Multiple of the budget still asserted on the shared pool. Pass it when the
   * duration *is* the property under test — a complexity bound, a close that
   * must not hang — so the case keeps asserting something there instead of
   * running and checking nothing. Contention on this fleet is ~5x, so a
   * multiple well above that still catches a quadratic regression, which
   * overruns any bound, while tolerating a busy host. Keep the resulting bound
   * under the lane's testTimeout, or vitest decides the outcome first.
   */
  poolMultiplier?: number;
}

/** Options for {@link runWithinLatencyBudget}. */
export interface BoundedLatencyBudgetOptions extends LatencyBudgetOptions {
  /**
   * Hard deadline (ms) for terminating the worker even when
   * `QWEN_SKIP_LATENCY_BUDGETS` skips the latency assertion without a
   * `poolMultiplier`, or when the kill ceiling should differ from the latency
   * assertion budget. Defaults to the active budget (`budgetMs * poolMultiplier`
   * on the pool, `budgetMs` off the pool).
   */
  timeoutMs?: number;
}

/** Serializable module entrypoint executed inside an isolated worker. */
export interface IsolatedCall<
  Args extends readonly unknown[] = readonly unknown[],
> {
  /** Module URL or filesystem path to import in the worker. */
  moduleUrl: string | URL;
  /** Exported function name on that module (defaults to `'default'`). */
  exportName?: string;
  /** Structured-cloneable arguments passed to the exported function. */
  args?: Args;
}

const DEFAULT_WORKER_STARTUP_TIMEOUT_MS = 10_000;

interface WorkerReply {
  type: 'ready' | 'result' | 'error';
  value?: unknown;
  elapsedMs?: number;
  name?: string;
  message?: string;
  stack?: string;
}

// Executed with eval: true so the helper needs no companion runtime file in
// dist/ or src/. Module import happens before posting 'ready' so startup time
// is excluded from the measured call duration and deadline.
const WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');

let fn;
(async () => {
  const mod = await import(workerData.moduleUrl);
  fn = mod[workerData.exportName];
  if (typeof fn !== 'function') {
    throw new TypeError(
      'Export "' + workerData.exportName + '" of ' + workerData.moduleUrl + ' is not a function',
    );
  }
  parentPort.postMessage({ type: 'ready' });
})().catch((err) => {
  parentPort.postMessage({
    type: 'error',
    name: err?.name ?? 'Error',
    message: err?.message ?? String(err),
    stack: err?.stack,
  });
});

parentPort.on('message', async (msg) => {
  if (msg?.type !== 'run') return;
  try {
    const startedAt = performance.now();
    const value = await fn(...(msg.args ?? []));
    const elapsedMs = performance.now() - startedAt;
    parentPort.postMessage({ type: 'result', value, elapsedMs });
  } catch (err) {
    parentPort.postMessage({
      type: 'error',
      name: err?.name ?? 'Error',
      message: err?.message ?? String(err),
      stack: err?.stack,
    });
  }
});
`;

function resolveActiveBudgetMs(
  budgetMs: number,
  options?: LatencyBudgetOptions,
): number | undefined {
  // Parse the switch as a boolean: '0' and 'false' are truthy strings, and a
  // raw truthiness check would read them as "skip" — the opposite of what a
  // maintainer who exports =0 to re-enable budgets intends.
  const skip = ['1', 'true', 'yes'].includes(
    (process.env['QWEN_SKIP_LATENCY_BUDGETS'] ?? '').toLowerCase(),
  );
  if (skip) {
    const multiplier = options?.poolMultiplier;
    return multiplier === undefined ? undefined : budgetMs * multiplier;
  }
  return budgetMs;
}

function toModuleHref(moduleUrl: string | URL): string {
  if (moduleUrl instanceof URL) {
    return moduleUrl.href;
  }
  return moduleUrl.startsWith('file://')
    ? moduleUrl
    : pathToFileURL(moduleUrl).href;
}

function reconstructWorkerError(reply: WorkerReply): Error {
  const error = new Error(reply.message ?? 'Worker execution failed');
  error.name = reply.name ?? 'Error';
  if (reply.stack) {
    error.stack = reply.stack;
  }
  return error;
}

/**
 * Assert that a measured duration fits a millisecond budget, except on the
 * shared ECS pool.
 *
 * A budget written on a developer machine measures the code. On the shared
 * pool it measures the neighbours: the same third of the same suite runs in
 * 6.7 minutes or 36 minutes there depending only on which host it lands on,
 * and at that spread every one of these bounds is a coin flip (#10490). The
 * assertion still runs locally and on the GitHub-hosted lanes, which are the
 * environments where the number means something. The switch parses as a
 * boolean: '1', 'true' or 'yes' skips; any other value — including '0',
 * 'false' and '' — enforces.
 *
 * Because this helper receives an already-computed duration after the guarded
 * call returns, a synchronous hang (such as catastrophic regex backtracking)
 * never reaches it and cannot be preempted by vitest's in-thread `testTimeout`.
 * Use {@link runWithinLatencyBudget} when a bounded kill deadline is required.
 */
export function expectWithinLatencyBudget(
  elapsedMs: number,
  budgetMs: number,
  options?: LatencyBudgetOptions,
): void {
  const activeBudgetMs = resolveActiveBudgetMs(budgetMs, options);
  if (activeBudgetMs === undefined) {
    return;
  }
  expect(elapsedMs).toBeLessThan(activeBudgetMs);
}

/**
 * Run an exported function in an isolated `node:worker_threads` worker with a
 * preemptive deadline so synchronous hangs (infinite loops or catastrophic
 * regex backtracking) terminate cleanly instead of blocking until the CI job
 * timeout.
 *
 * Accepts a serializable module entrypoint rather than an arbitrary closure
 * because JavaScript closures cannot cross worker boundaries. Worker spawn and
 * module import happen before the call timer starts and are excluded from the
 * asserted duration. The worker is always terminated before this promise
 * settles so no background thread can leak.
 *
 * On the shared pool (`QWEN_SKIP_LATENCY_BUDGETS=1`) with neither
 * `poolMultiplier` nor `timeoutMs`, the call runs in-process without spawning
 * a worker and skips the latency assertion.
 */
export async function runWithinLatencyBudget<
  T,
  Args extends readonly unknown[] = readonly unknown[],
>(
  call: IsolatedCall<Args>,
  budgetMs: number,
  options?: BoundedLatencyBudgetOptions,
): Promise<T> {
  const activeBudgetMs = resolveActiveBudgetMs(budgetMs, options);
  const deadlineMs = options?.timeoutMs ?? activeBudgetMs;
  const exportName = call.exportName ?? 'default';
  const moduleHref = toModuleHref(call.moduleUrl);
  const args = call.args ?? ([] as unknown as Args);

  if (deadlineMs === undefined) {
    const mod = (await import(moduleHref)) as Record<string, unknown>;
    const fn = mod[exportName];
    if (typeof fn !== 'function') {
      throw new TypeError(
        `Export "${exportName}" of ${moduleHref} is not a function`,
      );
    }
    return (await (fn as (...callArgs: unknown[]) => unknown)(...args)) as T;
  }

  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new RangeError(
      `Latency budget deadline must be a positive finite number, got ${deadlineMs}.`,
    );
  }

  const worker = new Worker(WORKER_SCRIPT, {
    eval: true,
    workerData: { moduleUrl: moduleHref, exportName },
  });

  const outcome = await new Promise<
    { ok: true; value: T; elapsedMs: number } | { ok: false; error: Error }
  >((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (
      result:
        | { ok: true; value: T; elapsedMs: number }
        | { ok: false; error: Error },
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      void worker.terminate().then(
        () => resolve(result),
        () => resolve(result),
      );
    };

    const startupTimeoutMs = Math.max(
      deadlineMs,
      DEFAULT_WORKER_STARTUP_TIMEOUT_MS,
    );
    timer = setTimeout(() => {
      finish({
        ok: false,
        error: new Error(
          `Latency budget exceeded: "${exportName}" did not finish loading within ${startupTimeoutMs}ms (worker terminated).`,
        ),
      });
    }, startupTimeoutMs);

    worker.on('message', (reply: WorkerReply) => {
      if (reply.type === 'ready') {
        if (settled) {
          return;
        }
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        timer = setTimeout(() => {
          finish({
            ok: false,
            error: new Error(
              `Latency budget exceeded: "${exportName}" did not finish within ${deadlineMs}ms (worker terminated).`,
            ),
          });
        }, deadlineMs);
        try {
          worker.postMessage({ type: 'run', args });
        } catch (err) {
          finish({
            ok: false,
            error: err instanceof Error ? err : new Error(String(err)),
          });
        }
        return;
      }

      if (reply.type === 'result') {
        finish({
          ok: true,
          value: reply.value as T,
          elapsedMs: reply.elapsedMs ?? Number.NaN,
        });
        return;
      }

      if (reply.type === 'error') {
        finish({ ok: false, error: reconstructWorkerError(reply) });
      }
    });

    worker.on('error', (err) => {
      finish({
        ok: false,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    });

    worker.on('exit', (code) => {
      finish({
        ok: false,
        error: new Error(
          `Worker exited unexpectedly with code ${code} before "${exportName}" returned.`,
        ),
      });
    });
  });

  if (!outcome.ok) {
    throw outcome.error;
  }
  if (activeBudgetMs !== undefined) {
    expect(outcome.elapsedMs).toBeLessThan(activeBudgetMs);
  }
  return outcome.value;
}
