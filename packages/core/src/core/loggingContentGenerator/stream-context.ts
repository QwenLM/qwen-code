/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  context,
  createContextKey,
  ROOT_CONTEXT,
  type Context,
} from '@opentelemetry/api';
import { observeRequestDispatch } from './request-dispatch.js';

const PROPAGATION_PROBE = ROOT_CONTEXT.setValue(
  createContextKey('qwen-code.stream-context-probe'),
  true,
);

export function withStreamContext<T>(
  scopedContext: Context | undefined,
  run: () => T,
): T {
  // Dispatch timing is settled before iteration. Clear the consumer's
  // observer so later retries stay scoped to this stream.
  return scopedContext
    ? context.with(scopedContext, () => observeRequestDispatch(undefined, run))
    : observeRequestDispatch(undefined, run);
}

export function bindAsyncGeneratorToContext<TYield, TReturn, TNext>(
  stream: AsyncGenerator<TYield, TReturn, TNext>,
  requestContext: Context,
): AsyncGenerator<TYield, TReturn, TNext> {
  // An async generator starts executing on next(), after context.with() around
  // its construction has already returned. Bind every protocol operation so
  // provider iteration and wrapper-side telemetry retain the request context.
  // With telemetry off, OpenTelemetry's no-op context manager keeps
  // ROOT_CONTEXT active whatever is entered, so entering the request context
  // on every chunk would only cost CPU. Checked once per stream.
  const scopedContext =
    context.with(PROPAGATION_PROBE, () => context.active()) === ROOT_CONTEXT
      ? undefined
      : requestContext;
  return {
    next: (...args: [] | [TNext]) =>
      withStreamContext(scopedContext, () => stream.next(...args)),
    return: (value: TReturn | PromiseLike<TReturn>) =>
      withStreamContext(scopedContext, () => stream.return(value)),
    throw: (error: unknown) =>
      withStreamContext(scopedContext, () => stream.throw(error)),
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}
