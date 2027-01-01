// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelHealthEnabledContext } from '../../ModelHealthEnabledContext';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import type {
  ManagedAgentProvider,
  ManagedModelHealthSnapshot,
} from './managed-agent-provider';
import {
  buildManagedModelHealthMap,
  useManagedModelHealth,
} from './use-managed-model-health';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSnapshot(
  overrides?: Partial<ManagedModelHealthSnapshot>,
): ManagedModelHealthSnapshot {
  return {
    v: 1,
    generatedAt: 1_750_000_000_000,
    windowMs: 900_000,
    activeSessionWindowMs: 300_000,
    routes: [
      {
        routeKey: 'qwen3-coder-plus',
        authType: 'managed',
        modelId: 'qwen3-coder-plus',
        source: 'local',
        status: 'healthy',
        outputTokensPerSec: 84.5,
        generationTokensPerSec: 112.0,
        ttftP50Ms: 420,
        ttftP95Ms: 890,
        errorRate: 0,
        retryRate: 0.1,
        cacheReadRate: 0.45,
        requests: 10,
        errors: 0,
        retries: 1,
        consecutiveErrors: 0,
        sampleCount: 10,
        activeSessions: 3,
        updatedAt: 1_749_999_990_000,
        baseline: {
          windowMs: 86_400_000,
          updatedAt: 1_749_999_990_000,
          outputTokensPerSec: 78.2,
          generationTokensPerSec: 105.5,
          ttftP50Ms: 460,
          ttftP95Ms: 920,
          errorRate: 0.02,
          retryRate: 0.05,
          cacheReadRate: 0.4,
          requests: 50,
          sampleCount: 50,
        },
      },
      {
        routeKey: 'qwen-max',
        authType: 'managed',
        modelId: 'qwen-max',
        source: 'local',
        status: 'unhealthy',
        errorRate: 0.75,
        requests: 4,
        errors: 3,
        retries: 2,
        consecutiveErrors: 2,
        sampleCount: 1,
        activeSessions: 1,
        lastError: {
          at: 1_749_999_995_000,
          statusCode: 401,
          failureReason: 'authentication_failed',
          errorType: 'http_401',
        },
        updatedAt: 1_749_999_995_000,
      },
    ],
    ...overrides,
  };
}

function makeProvider(
  query?: NonNullable<ManagedAgentProvider['modelHealth']>['query'],
): ManagedAgentProvider {
  return {
    storageKey: 'managed:test',
    ...(query ? { modelHealth: { query } } : {}),
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    subscribeEvents: vi.fn(),
  } as unknown as ManagedAgentProvider;
}

describe('useManagedModelHealth', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useManagedModelHealth>;

  function Probe({
    provider,
    enabled,
    workspaceId,
  }: {
    provider: ManagedAgentProvider;
    enabled?: boolean;
    workspaceId?: string;
  }) {
    latest = useManagedModelHealth(provider, { enabled, workspaceId });
    return null;
  }

  function renderWithContext(contextEnabled: boolean, children: ReactNode) {
    act(() => {
      root.render(
        <ModelHealthEnabledContext.Provider value={contextEnabled}>
          {children}
        </ModelHealthEnabledContext.Provider>,
      );
    });
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('sends zero requests and returns an empty map when disabled by default', async () => {
    const query = vi.fn().mockResolvedValue(makeSnapshot());
    const provider = makeProvider(query);

    renderWithContext(false, <Probe provider={provider} />);
    await act(async () => {
      await latest.refreshModelHealth();
    });

    expect(query).not.toHaveBeenCalled();
    expect(latest.healthByModelId.size).toBe(0);
  });

  it('fetches on demand when enabled via ModelHealthEnabledContext and maps routes by modelId', async () => {
    const query = vi.fn().mockResolvedValue(makeSnapshot());
    const provider = makeProvider(query);

    renderWithContext(true, <Probe provider={provider} />);
    // Passive until picker opens
    expect(query).not.toHaveBeenCalled();

    await act(async () => {
      await latest.refreshModelHealth();
    });

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(latest.healthByModelId.size).toBe(2);
    expect(latest.healthByModelId.get('qwen3-coder-plus')).toEqual({
      routeKey: 'qwen3-coder-plus',
      authType: 'managed',
      modelId: 'qwen3-coder-plus',
      source: 'local',
      status: 'healthy',
      outputTokensPerSec: 84.5,
      generationTokensPerSec: 112.0,
      ttftP50Ms: 420,
      ttftP95Ms: 890,
      errorRate: 0,
      retryRate: 0.1,
      cacheReadRate: 0.45,
      requests: 10,
      errors: 0,
      retries: 1,
      consecutiveErrors: 0,
      sampleCount: 10,
      activeSessions: 3,
      updatedAt: 1_749_999_990_000,
      baseline: {
        windowMs: 86_400_000,
        updatedAt: 1_749_999_990_000,
        outputTokensPerSec: 78.2,
        generationTokensPerSec: 105.5,
        ttftP50Ms: 460,
        ttftP95Ms: 920,
        errorRate: 0.02,
        retryRate: 0.05,
        cacheReadRate: 0.4,
        requests: 50,
        sampleCount: 50,
      },
    });
    expect(latest.healthByModelId.get('qwen-max')).toMatchObject({
      status: 'unhealthy',
      consecutiveErrors: 2,
      lastError: {
        statusCode: 401,
        failureReason: 'authentication_failed',
        errorType: 'http_401',
      },
    });
  });

  it('deduplicates concurrent refreshes and aborts in-flight work on disable or workspace change', async () => {
    const pending = deferred<ManagedModelHealthSnapshot>();
    const signals: AbortSignal[] = [];
    const query = vi.fn().mockImplementation((_req, opts) => {
      if (opts?.signal) signals.push(opts.signal);
      return pending.promise;
    });
    const provider = makeProvider(query);

    renderWithContext(true, <Probe provider={provider} workspaceId="ws-1" />);

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = latest.refreshModelHealth();
      p2 = latest.refreshModelHealth();
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      { workspaceId: 'ws-1' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(p1).toBe(p2);
    expect(signals[0]?.aborted).toBe(false);

    // Turning the feature off must abort the in-flight request and discard late responses
    renderWithContext(false, <Probe provider={provider} workspaceId="ws-1" />);
    expect(signals[0]?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(makeSnapshot());
      await p1;
    });
    expect(latest.healthByModelId.size).toBe(0);
  });

  it('swallows query errors without disrupting callers', async () => {
    const query = vi.fn().mockRejectedValue(new Error('network down'));
    const provider = makeProvider(query);

    renderWithContext(false, <Probe provider={provider} enabled />);
    await act(async () => {
      await latest.refreshModelHealth();
    });

    expect(query).toHaveBeenCalledTimes(1);
    expect(latest.healthByModelId.size).toBe(0);
  });

  it('wires JavaManagedAgentProvider to /model-health/query and rejects malformed snapshots', async () => {
    const snapshot = makeSnapshot();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(snapshot), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            v: 2,
            generatedAt: snapshot.generatedAt,
            windowMs: snapshot.windowMs,
            activeSessionWindowMs: snapshot.activeSessionWindowMs,
            routes: [],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    const result = await provider.modelHealth!.query(
      { workspaceId: 'ws-alpha' },
      {},
    );
    expect(result).toEqual(snapshot);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://product.example/api/agent/web-shell/v1/model-health/query',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ workspaceId: 'ws-alpha' }),
      }),
    );

    await expect(provider.modelHealth!.query({}, {})).rejects.toThrow(
      'Invalid Managed model health snapshot',
    );
  });

  it('buildManagedModelHealthMap ignores blank modelIds', () => {
    const map = buildManagedModelHealthMap([
      ...makeSnapshot().routes,
      {
        ...makeSnapshot().routes[0]!,
        modelId: '   ',
      },
    ]);
    expect([...map.keys()]).toEqual(['qwen3-coder-plus', 'qwen-max']);
  });
});
