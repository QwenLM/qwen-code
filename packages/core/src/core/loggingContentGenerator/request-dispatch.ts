/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Lets `LoggingContentGenerator` time a request from the moment a provider
 * hands the built request to its SDK or fetch, so client-side request
 * building is not counted as time to first token.
 */
const requestDispatchContext = new AsyncLocalStorage<
  (() => void) | undefined
>();

export function observeRequestDispatch<T>(
  onDispatch: (() => void) | undefined,
  fn: () => T,
): T {
  if (onDispatch === undefined) {
    return requestDispatchContext.run(undefined, fn);
  }
  const parent = requestDispatchContext.getStore();
  const combined = parent
    ? () => {
        try {
          parent();
        } finally {
          onDispatch();
        }
      }
    : onDispatch;
  return requestDispatchContext.run(combined, fn);
}

/** Called by providers immediately before sending a built request. */
export function markRequestDispatched(): void {
  requestDispatchContext.getStore()?.();
}

export function wrapFetchForRequestDispatch<
  TFetch extends (...args: never[]) => unknown,
>(fetchFn: TFetch): TFetch {
  return ((...args: Parameters<TFetch>) => {
    markRequestDispatched();
    return fetchFn(...args);
  }) as TFetch;
}
