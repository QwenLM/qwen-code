/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Some supported browsers lack AbortSignal.any (Chrome <116, Safari <17.4).
export function composeSignals(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  const abort = (signal: AbortSignal) => {
    controller.abort(signal.reason);
    for (const cleanup of cleanups) cleanup();
  };
  for (const signal of signals) {
    if (signal.aborted) {
      abort(signal);
      break;
    }
    const onAbort = () => abort(signal);
    signal.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => signal.removeEventListener('abort', onAbort));
  }
  return controller.signal;
}
