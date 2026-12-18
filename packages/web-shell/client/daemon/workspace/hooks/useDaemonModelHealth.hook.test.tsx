// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonModelHealthResponse } from '@qwen-code/sdk/daemon';
import type { DaemonModelInfo } from '../../session/types.js';
import { useDaemonModelHealth } from './useDaemonModelHealth.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const MODELS: DaemonModelInfo[] = [
  {
    id: 'qwen-route:v1:a',
    label: 'Provider A',
    preferenceKey: 'openai/deepseek-v4.1-flash#hash-a',
  },
  {
    id: 'qwen-route:v1:b',
    label: 'Provider B',
    preferenceKey: 'openai/deepseek-v4.1-flash#hash-b',
  },
];

function makeSnapshot(): DaemonModelHealthResponse {
  return {
    v: 1,
    generatedAt: 1_700_000_000_000,
    windowMs: 900_000,
    activeSessionWindowMs: 300_000,
    routes: [
      {
        routeKey: 'openai/deepseek-v4.1-flash#hash-a',
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        source: 'local',
        status: 'unhealthy',
        errors: 2,
        requests: 2,
        activeSessions: 1,
        updatedAt: 1_700_000_000_000,
      },
      {
        routeKey: 'openai/deepseek-v4.1-flash#hash-b',
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        source: 'provider',
        status: 'healthy',
        outputTokensPerSec: 95,
        activeSessions: 0,
        updatedAt: 1_700_000_000_000,
      },
    ],
  } as DaemonModelHealthResponse;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('useDaemonModelHealth hook', () => {
  it('fetches on enable, maps routes onto model ids, dedupes in-flight and throttle, and degrades gracefully on errors', async () => {
    let state!: ReturnType<typeof useDaemonModelHealth>;
    function Host({
      enabled,
      load,
    }: {
      enabled: boolean;
      load?: (options?: {
        refresh?: boolean;
      }) => Promise<DaemonModelHealthResponse>;
    }) {
      state = useDaemonModelHealth({
        enabled,
        models: MODELS,
        providers: undefined,
        loadDaemonModelHealth: load,
      });
      return null;
    }

    const deferred = createDeferred<DaemonModelHealthResponse>();
    const load = vi.fn(() => deferred.promise);

    await act(async () => {
      root.render(<Host enabled={true} load={load} />);
    });
    expect(load).toHaveBeenCalledTimes(1);

    // Second call while in-flight returns the same promise without a new fetch.
    let secondPromise!: Promise<void>;
    await act(async () => {
      secondPromise = state.refreshModelHealth(true);
    });
    expect(secondPromise).toBeInstanceOf(Promise);
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve(makeSnapshot());
      await secondPromise;
    });

    expect(state.modelHealthById.get('qwen-route:v1:a')).toMatchObject({
      status: 'unhealthy',
    });
    expect(state.modelHealthById.get('qwen-route:v1:b')).toMatchObject({
      source: 'provider',
      outputTokensPerSec: 95,
    });

    // Non-forced refresh inside the 3s throttle window is skipped.
    await act(async () => {
      await state.refreshModelHealth(false);
    });
    expect(load).toHaveBeenCalledTimes(1);

    // A failing refresh keeps the previous snapshot and does not throw.
    load.mockRejectedValueOnce(new Error('404 not found'));
    await act(async () => {
      await state.refreshModelHealth(true);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(state.modelHealthById.get('qwen-route:v1:b')).toMatchObject({
      outputTokensPerSec: 95,
    });

    // Disabling clears the cached snapshot and stops further fetches.
    await act(async () => {
      root.render(<Host enabled={false} load={load} />);
    });
    expect(state.modelHealthById.size).toBe(0);
    await act(async () => {
      await state.refreshModelHealth(true);
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('returns an empty map and does not fetch when disabled or missing loader', async () => {
    let state!: ReturnType<typeof useDaemonModelHealth>;
    function Host() {
      state = useDaemonModelHealth({
        enabled: false,
        models: MODELS,
        providers: undefined,
        loadDaemonModelHealth: vi.fn(),
      });
      return null;
    }

    await act(async () => {
      root.render(<Host />);
    });
    expect(state.modelHealthById.size).toBe(0);
    await act(async () => {
      await state.refreshModelHealth(true);
    });
    expect(state.modelHealthById.size).toBe(0);
  });

  it('discards an in-flight response after disabling and fetches fresh on re-enable', async () => {
    let state!: ReturnType<typeof useDaemonModelHealth>;
    const first = createDeferred<DaemonModelHealthResponse>();
    const second = createDeferred<DaemonModelHealthResponse>();
    const load = vi
      .fn<() => Promise<DaemonModelHealthResponse>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    function Host({ enabled }: { enabled: boolean }) {
      state = useDaemonModelHealth({
        enabled,
        models: MODELS,
        providers: undefined,
        loadDaemonModelHealth: load,
      });
      return null;
    }

    await act(async () => {
      root.render(<Host enabled={true} />);
    });
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<Host enabled={false} />);
    });
    await act(async () => {
      first.resolve(makeSnapshot());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(state.modelHealthById.size).toBe(0);

    await act(async () => {
      root.render(<Host enabled={true} />);
    });
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve(makeSnapshot());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(state.modelHealthById.size).toBe(2);
  });

  it('resets the refresh throttle when disabled so an immediate re-enable refetches', async () => {
    let state!: ReturnType<typeof useDaemonModelHealth>;
    const load = vi.fn(async () => makeSnapshot());
    function Host({ enabled }: { enabled: boolean }) {
      state = useDaemonModelHealth({
        enabled,
        models: MODELS,
        providers: undefined,
        loadDaemonModelHealth: load,
      });
      return null;
    }

    await act(async () => {
      root.render(<Host enabled={true} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(state.modelHealthById.size).toBe(2);

    await act(async () => {
      root.render(<Host enabled={false} />);
    });
    await act(async () => {
      root.render(<Host enabled={true} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(state.modelHealthById.size).toBe(2);
  });

  it('keeps modelHealthById referentially stable when equivalent lists re-render', async () => {
    let state!: ReturnType<typeof useDaemonModelHealth>;
    const deferred = createDeferred<DaemonModelHealthResponse>();
    const load = vi.fn(() => deferred.promise);
    function Host({ models }: { models: DaemonModelInfo[] }) {
      state = useDaemonModelHealth({
        enabled: true,
        models,
        providers: undefined,
        loadDaemonModelHealth: load,
      });
      return null;
    }

    const modelsFirst = MODELS.map((m) => ({ ...m }));
    await act(async () => {
      root.render(<Host models={modelsFirst} />);
    });
    await act(async () => {
      deferred.resolve(makeSnapshot());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const firstRef = state.modelHealthById;
    expect(firstRef.size).toBe(2);

    const modelsCloned = MODELS.map((m) => ({ ...m }));
    await act(async () => {
      root.render(<Host models={modelsCloned} />);
    });
    expect(state.modelHealthById).toBe(firstRef);
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
