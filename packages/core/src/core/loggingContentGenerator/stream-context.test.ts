/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  context,
  createContextKey,
  ROOT_CONTEXT,
  type Context,
  type ContextManager,
} from '@opentelemetry/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { drain } from '../../test-utils/model-fixtures.js';
import {
  markRequestDispatched,
  observeRequestDispatch,
} from './request-dispatch.js';
import { bindAsyncGeneratorToContext } from './stream-context.js';

class PropagatingContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();
  active(): Context {
    return this.storage.getStore() ?? ROOT_CONTEXT;
  }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.storage.run(ctx, () => fn.apply(thisArg, args));
  }
  bind<T>(_ctx: Context, target: T): T {
    return target;
  }
  enable(): this {
    return this;
  }
  disable(): this {
    this.storage.disable();
    return this;
  }
}

const requestContext = ROOT_CONTEXT.setValue(
  createContextKey('test.request'),
  'request',
);

async function streamChunks(count: number) {
  const seen: Context[] = [];
  const dispatched = vi.fn();
  async function* chunks() {
    for (let index = 0; index < count; index++) {
      seen.push(context.active());
      await new Promise((resolve) => setImmediate(resolve));
      seen.push(context.active());
      markRequestDispatched();
      yield index;
    }
  }
  await observeRequestDispatch(dispatched, () =>
    drain(bindAsyncGeneratorToContext(chunks(), requestContext)),
  );
  return { seen, dispatched };
}

afterEach(() => {
  context.disable();
  vi.restoreAllMocks();
});

describe('bindAsyncGeneratorToContext', () => {
  it('re-enters the request context on every resume when contexts propagate', async () => {
    context.setGlobalContextManager(new PropagatingContextManager());

    const { seen, dispatched } = await streamChunks(3);

    expect(seen).toHaveLength(6);
    for (const active of seen) expect(active).toBe(requestContext);
    expect(dispatched).not.toHaveBeenCalled();
  });

  it('does not enter a context per chunk under the no-op context manager', async () => {
    const enter = vi.spyOn(context, 'with');
    const entriesFor = async (count: number) => {
      enter.mockClear();
      const { dispatched } = await streamChunks(count);
      expect(dispatched).not.toHaveBeenCalled();
      return enter.mock.calls.length;
    };

    expect(await entriesFor(50)).toBe(await entriesFor(1));
  });
});
