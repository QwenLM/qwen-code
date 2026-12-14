/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAbortError } from '@qwen-code/qwen-code-core/utils/errors.js';

const MAX_CAUSE_DEPTH = 4;

function isAbortLikeError(error: unknown, signalReason: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth <= MAX_CAUSE_DEPTH && current !== undefined;
    depth++
  ) {
    if (signalReason !== undefined && current === signalReason) {
      return true;
    }
    if (isAbortError(current)) {
      return true;
    }
    if (typeof current === 'object' && current !== null && 'cause' in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

/**
 * Returns true only when the generation's own cancel controller was explicitly
 * aborted (never on `AbortSignal.timeout`) AND the thrown error is an abort
 * error or wraps one via `.cause`. Real provider failures, timeouts, and
 * non-abort bugs return false so they continue to reject and warn.
 */
export function isExpectedGenerationAbort(
  controllerSignal: AbortSignal,
  error: unknown,
): boolean {
  return (
    controllerSignal.aborted && isAbortLikeError(error, controllerSignal.reason)
  );
}

/**
 * Runs a generation request with a cancel controller and timeout signal. When
 * the request is cancelled via the controller (not timed out) and throws an
 * abort error, logs at DEBUG and resolves cleanly with `{ ...cancelledFields,
 * cancelled: true }` instead of throwing into `@agentclientprotocol/sdk`
 * (which dumps every rejected handler via `console.error("Error handling
 * request", ...)` to stderr).
 */
export async function runCancellableGeneration<
  TResult extends Record<string, unknown>,
>(options: {
  controller: AbortController;
  timeoutMs: number;
  label: string;
  cancelledFields: Record<string, unknown>;
  logger: { debug: (message: string) => void };
  run: (signal: AbortSignal) => Promise<TResult>;
  onCleanup: () => void;
}): Promise<Record<string, unknown>> {
  const signal = AbortSignal.any([
    options.controller.signal,
    AbortSignal.timeout(options.timeoutMs),
  ]);
  try {
    return await options.run(signal);
  } catch (err) {
    if (isExpectedGenerationAbort(options.controller.signal, err)) {
      options.logger.debug(options.label);
      return { ...options.cancelledFields, cancelled: true };
    }
    throw err;
  } finally {
    options.onCleanup();
  }
}
