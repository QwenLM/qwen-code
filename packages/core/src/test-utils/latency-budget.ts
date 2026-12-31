/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAbsolute } from 'node:path';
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
  /**
   * Maximum time (ms) allowed for the worker to import the module and report
   * ready before being terminated. Defaults to
   * `Math.max(deadlineMs, 10_000)`. Validated even on the shared-pool
   * in-process fallback, though not enforced there because no worker spawns.
   */
  startupTimeoutMs?: number;
}

/** Serializable module entrypoint executed inside an isolated worker. */
export interface IsolatedCall<
  Args extends readonly unknown[] = readonly unknown[],
> {
  /**
   * Module `URL`, scheme-prefixed URL string (e.g. `file://`, `data:`,
   * `node:`), or absolute filesystem path (Windows drive paths are accepted
   * only on `win32`). Loaded via Node's raw ESM loader (outside vitest's
   * transform pipeline), so only `.mjs`, built `.js`, `node:`, and `data:`
   * modules are supported — repo `.ts` source files with `.js` internal
   * specifiers cannot be imported directly. Relative non-URL strings and bare
   * drive-relative strings (e.g. `C:foo.mjs`) throw `TypeError`.
   */
  moduleUrl: string | URL;
  /** Exported function name on that module (defaults to `'default'`). */
  exportName?: string;
  /**
   * Structured-cloneable arguments passed to the exported function. In worker
   * mode, both `args` and the returned value are cloned via `postMessage`
   * (prototypes, methods, and symbols are lost; non-cloneable values reject
   * with `DataCloneError`).
   */
  args?: Args;
}

const DEFAULT_WORKER_STARTUP_TIMEOUT_MS = 10_000;
const WORKER_TERMINATE_GRACE_MS = 250;
// Node treats setTimeout delays above 2^31 - 1 as 1ms (TimeoutOverflowWarning).
const MAX_TIMEOUT_MS = 2_147_483_647;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const WINDOWS_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/;

interface SerializedError {
  name?: string;
  message?: string;
  stack?: string;
  code?: unknown;
  cause?: unknown;
}

interface WorkerReply extends SerializedError {
  type: 'ready' | 'started' | 'result' | 'error';
  value?: unknown;
  elapsedMs?: number;
}

// Executed with eval: true so the helper needs no companion runtime file in
// dist/ or src/. Module import happens before posting 'ready', and 'started'
// is posted immediately before timing the call, so spawn, import, and dispatch
// IPC are excluded from both elapsedMs and the parent kill timer.
const WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');

function serializeError(err, depth = 0) {
  const out = {
    name: err?.name ?? 'Error',
    message: err?.message ?? String(err),
    stack: err?.stack,
  };
  if (err && typeof err === 'object' && 'code' in err && err.code !== undefined) {
    out.code = err.code;
  }
  if (err && typeof err === 'object' && 'cause' in err && err.cause !== undefined && depth < 3) {
    const c = err.cause;
    out.cause = c instanceof Error
      ? { __qwenSerializedError: true, ...serializeError(c, depth + 1) }
      : c;
  }
  return out;
}

function postSerializedError(err) {
  try {
    parentPort.postMessage({ type: 'error', ...serializeError(err) });
  } catch {
    parentPort.postMessage({
      type: 'error',
      name: err?.name ?? 'Error',
      message: err?.message ?? String(err),
      stack: err?.stack,
    });
  }
}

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
})().catch(postSerializedError);

parentPort.on('message', async (msg) => {
  if (msg?.type !== 'run') return;
  try {
    parentPort.postMessage({ type: 'started' });
    const startedAt = performance.now();
    const value = await fn(...(msg.args ?? []));
    const elapsedMs = performance.now() - startedAt;
    parentPort.postMessage({ type: 'result', value, elapsedMs });
  } catch (err) {
    postSerializedError(err);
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

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new RangeError(
      `Latency budget ${name} must be a positive finite number <= ${MAX_TIMEOUT_MS}, got ${value}.`,
    );
  }
}

function toModuleHref(moduleUrl: string | URL): string {
  if (moduleUrl instanceof URL) {
    return moduleUrl.href;
  }
  if (WINDOWS_DRIVE_RELATIVE_RE.test(moduleUrl)) {
    throw new TypeError(
      `moduleUrl must be a URL, an absolute path, or a scheme-prefixed URL string (got "${moduleUrl}").`,
    );
  }
  if (WINDOWS_DRIVE_RE.test(moduleUrl)) {
    if (process.platform !== 'win32') {
      throw new TypeError(
        `moduleUrl must be a URL, an absolute path, or a scheme-prefixed URL string (got "${moduleUrl}").`,
      );
    }
    return pathToFileURL(moduleUrl).href;
  }
  if (URL_SCHEME_RE.test(moduleUrl)) {
    return moduleUrl;
  }
  if (!isAbsolute(moduleUrl)) {
    throw new TypeError(
      `moduleUrl must be a URL, an absolute path, or a scheme-prefixed URL string (got "${moduleUrl}").`,
    );
  }
  return pathToFileURL(moduleUrl).href;
}

const BUILTIN_ERROR_CONSTRUCTORS: Record<string, ErrorConstructor> = {
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
};

function isSerializedErrorCause(
  value: unknown,
): value is SerializedError & { __qwenSerializedError: true } {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__qwenSerializedError' in value &&
    (value as { __qwenSerializedError?: unknown }).__qwenSerializedError ===
      true
  );
}

function reconstructWorkerError(reply: SerializedError): Error {
  const Ctor =
    (reply.name ? BUILTIN_ERROR_CONSTRUCTORS[reply.name] : undefined) ?? Error;
  const error = new Ctor(reply.message ?? 'Worker execution failed');
  error.name = reply.name ?? 'Error';
  if (reply.stack) {
    error.stack = reply.stack;
  }
  if (reply.code !== undefined) {
    (error as Error & { code?: unknown }).code = reply.code;
  }
  if (reply.cause !== undefined) {
    (error as Error & { cause?: unknown }).cause = isSerializedErrorCause(
      reply.cause,
    )
      ? reconstructWorkerError(reply.cause)
      : reply.cause;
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
 * because JavaScript closures cannot cross worker boundaries. Modules are
 * loaded by Node's raw ESM loader (outside vitest's transform pipeline), so
 * only `.mjs`, built `.js`, `node:`, and `data:` modules are supported — repo
 * `.ts` source files with `.js` internal specifiers cannot be imported
 * directly. In worker mode, both `args` and the returned value cross a
 * structured-clone boundary (prototypes, methods, and symbols are lost;
 * non-cloneable values reject with `DataCloneError`).
 *
 * Worker spawn, module import, and dispatch IPC happen before the call timer
 * starts and are excluded from the asserted duration. Termination is initiated
 * on every exit path and awaited for up to a brief grace period (250 ms); if
 * an uninterruptible native call keeps the worker from exiting within that
 * grace period, the worker is `unref()`'d so this promise still settles in
 * bounded time and cannot hold the event loop open (Node.js itself may still
 * join an uninterruptible native worker thread during final process teardown).
 *
 * On the shared pool (`QWEN_SKIP_LATENCY_BUDGETS=1`) with neither
 * `poolMultiplier` nor `timeoutMs`, the call runs in-process without spawning
 * a worker (so no preemptive kill deadline is active and `startupTimeoutMs` is
 * validated but not enforced), skips the latency assertion, and returns the
 * live value without structured cloning. Callers that require hang preemption
 * on the shared pool must pass `poolMultiplier` or `timeoutMs`.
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

  assertPositiveFinite('budget', budgetMs);
  if (activeBudgetMs !== undefined) {
    assertPositiveFinite('budget', activeBudgetMs);
  }
  if (deadlineMs !== undefined) {
    assertPositiveFinite('deadline', deadlineMs);
  }
  if (options?.startupTimeoutMs !== undefined) {
    assertPositiveFinite('startupTimeoutMs', options.startupTimeoutMs);
  }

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
      pendingError?: Error,
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const settle = (
        finalResult:
          | { ok: true; value: T; elapsedMs: number }
          | { ok: false; error: Error },
      ) => {
        if (done) {
          return;
        }
        done = true;
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
        resolve(finalResult);
      };

      graceTimer = setTimeout(() => {
        worker.unref();
        settle(pendingError ? { ok: false, error: pendingError } : result);
      }, WORKER_TERMINATE_GRACE_MS);

      void worker.terminate().then(
        () => settle(result),
        () => settle(result),
      );
    };

    const startupTimeoutMs =
      options?.startupTimeoutMs ??
      Math.max(deadlineMs, DEFAULT_WORKER_STARTUP_TIMEOUT_MS);
    timer = setTimeout(() => {
      finish(
        {
          ok: false,
          error: new Error(
            `Latency budget exceeded: "${exportName}" did not finish loading within ${startupTimeoutMs}ms (worker terminated).`,
          ),
        },
        new Error(
          `Latency budget exceeded: "${exportName}" did not finish loading within ${startupTimeoutMs}ms (worker termination pending; unref'd).`,
        ),
      );
    }, startupTimeoutMs);

    worker.on('message', (reply: WorkerReply) => {
      if (reply.type === 'ready') {
        if (settled) {
          return;
        }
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

      if (reply.type === 'started') {
        if (settled) {
          return;
        }
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        timer = setTimeout(() => {
          finish(
            {
              ok: false,
              error: new Error(
                `Latency budget exceeded: "${exportName}" did not finish within ${deadlineMs}ms (worker terminated).`,
              ),
            },
            new Error(
              `Latency budget exceeded: "${exportName}" did not finish within ${deadlineMs}ms (worker termination pending; unref'd).`,
            ),
          );
        }, deadlineMs);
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
