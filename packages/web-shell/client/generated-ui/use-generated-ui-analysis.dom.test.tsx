/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { McpAppReadOnlyContext } from '../mcpAppHostContext';
import { useGeneratedUiAnalysis } from './use-generated-ui-analysis';
import { usageSnapshot, type UsageSelection } from './usage-snapshot';

const workspace = { id: 'demo', workspaceGeneration: 'one', trusted: true };
const runtime = {
  version: 1,
  workspaceId: 'demo',
  workspaceGeneration: 'one',
  appHtml: 'trusted runtime',
};
const result = {
  content: [],
  structuredContent: { title: 'Report', summary: 'Two sessions' },
};
const success = async () => Response.json(result);
const status = (code: number) => new Response(null, { status: code });

function fixture() {
  const request = vi.fn(async (_path: string, init?: RequestInit) =>
    init?.method === 'HEAD' ? status(204) : Response.json(runtime),
  );
  const summary = {
    totalTokens: 100,
    inputTokens: 80,
    outputTokens: 20,
    cachedTokens: 40,
    thoughtsTokens: 4,
    requests: 5,
    sessions: 2,
    toolCalls: 3,
    linesAdded: 4,
    linesRemoved: 1,
    cacheReadRate: 0.5,
    labels: ['private'],
  };
  const dashboard = {
    range: 'week' as const,
    generatedAt: new Date().toISOString(),
    summary,
    models: ['ignored'],
  };
  const usage: UsageSelection = { range: 'week', dashboard };
  return { baseUrl: 'http://localhost:4111', request, workspace, usage };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('only projects immutable numeric totals, not user fields, identifiers or dates', () => {
  const { usage } = fixture();
  const snapshot = usageSnapshot({
    ...usage,
    date: '2026-12-23',
    dashboard: { ...usage.dashboard, date: '2026-12-23' },
  })!;
  expect(snapshot.data.range).toBe('selected-day');
  expect(snapshot.data.scope).toBe('daemon');
  expect(Object.isFrozen(snapshot.data)).toBe(true);
  usage.dashboard.summary.totalTokens = 99;
  expect(snapshot.data.totalTokens).toBe(100);
  expect(JSON.stringify(snapshot.data)).not.toMatch(
    /2026|private|ignored|labels/,
  );
  expect(JSON.stringify(snapshot.data).length).toBeLessThan(512);
});

it('rejects wrong, missing, stale, future or unbounded values', () => {
  const { usage } = fixture();
  const { dashboard } = usage;
  expect(usageSnapshot({ ...usage, range: 'today' })).toBeUndefined();
  expect(usageSnapshot({ ...usage, date: '2026-12-23' })).toBeUndefined();
  for (const offset of [-300_000, 10_000]) {
    expect(
      usageSnapshot({
        ...usage,
        dashboard: {
          ...dashboard,
          generatedAt: new Date(Date.now() + offset).toISOString(),
        },
      }),
    ).toBeUndefined();
  }
  for (const invalid of [
    { sessions: -1 },
    { cachedTokens: NaN },
    { cacheReadRate: 2 },
    { toolCalls: Infinity },
    { totalTokens: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    expect(
      usageSnapshot({
        ...usage,
        dashboard: {
          ...dashboard,
          summary: { ...dashboard.summary, ...invalid },
        },
      }),
    ).toBeUndefined();
  }
});

it('never requests a runtime on mount or for a read-only or untrusted surface', async () => {
  const page = fixture();
  const hook = renderHook(useGeneratedUiAnalysis, { initialProps: page });
  expect(page.request).not.toHaveBeenCalled();
  for (const change of [
    { trusted: false },
    { workspaceGeneration: '' },
    { id: '..' },
    { kind: 'live' as const },
    { ssh: { host: 'remote', port: 22, directory: '/' } },
  ]) {
    hook.rerender({ ...page, workspace: { ...workspace, ...change } });
    await hook.result.current.run(success);
  }
  const transcript = renderHook(() => useGeneratedUiAnalysis(page), {
    wrapper: ({ children }) => (
      <McpAppReadOnlyContext.Provider value>
        {children}
      </McpAppReadOnlyContext.Provider>
    ),
  });
  await transcript.result.current.run(success);
  expect(page.request).not.toHaveBeenCalled();
});

it('never dispatches analysis on missing, mismatched or oversized runtime responses', async () => {
  const page = fixture();
  const { result } = renderHook(() => useGeneratedUiAnalysis(page));
  const analyze = vi.fn(success);
  for (const response of [
    status(503),
    status(403),
    Response.json({ ...runtime, workspaceId: 'other' }),
    Response.json({ ...runtime, workspaceGeneration: 'two' }),
    Response.json({ ...runtime, appHtml: '中'.repeat(350_000) }),
  ]) {
    page.request.mockResolvedValueOnce(response);
    await act(() => result.current.run(analyze));
    expect(result.current.surface).toBeUndefined();
  }
  expect(analyze).not.toHaveBeenCalled();
});

it('uses only the previous in-scope view for transient failures, never authorization failures', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  await act(() => hook.result.current.run(success));
  expect(
    page.request.mock.calls.map(([path, init]) => [path, init?.method]),
  ).toEqual(
    ['GET', 'HEAD'].map((method) => [
      '/workspaces/demo/generated-ui/runtime?workspaceGeneration=one',
      method,
    ]),
  );
  const view = hook.result.current.surface?.analysis.view;
  expect(view?.result).toEqual(result);
  for (const failure of [
    408,
    429,
    500,
    503,
    new DOMException('timeout', 'TimeoutError'),
    new TypeError('network'),
  ]) {
    await act(() =>
      hook.result.current.run(async () => {
        if (typeof failure === 'number') return status(failure);
        throw failure;
      }),
    );
    expect(hook.result.current.surface?.analysis).toEqual({
      status: 'unavailable',
      view,
    });
  }
  expect(
    page.request.mock.calls.filter(([, init]) => init?.method === 'GET'),
  ).toHaveLength(1);
  page.request
    .mockResolvedValueOnce(status(204))
    .mockResolvedValueOnce(status(403));
  await act(() => hook.result.current.run(async () => status(503)));
  expect(hook.result.current.surface).toBeUndefined();
});

it.each([401, 403, 400, 409])(
  'discards prior results on model status %d',
  async (code) => {
    const page = fixture();
    const hook = renderHook(() => useGeneratedUiAnalysis(page));
    await act(() => hook.result.current.run(success));
    expect(hook.result.current.surface?.analysis.status).toBe('ready');
    await act(() => hook.result.current.run(async () => status(code)));
    expect(hook.result.current.surface).toBeUndefined();
  },
);

it('releases a stalled request at the model deadline even if the transport ignores cancellation', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  const deadline = new AbortController();
  const original = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms) =>
      ms === 60_000 ? deadline.signal : original(ms),
    );
  try {
    const started = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<Response>();
    let running: Promise<void>;
    act(() => {
      running = hook.result.current.run(async () => {
        started.resolve();
        return delayed.promise;
      });
    });
    expect(hook.result.current.attempt).toBe('running');
    await started.promise;
    await act(async () => {
      deadline.abort(new DOMException('timeout', 'TimeoutError'));
      await running;
    });
    expect(hook.result.current.surface?.analysis.status).toBe('unavailable');
    timeout.mockRestore();
    await act(() => hook.result.current.run(success));
    delayed.resolve(status(403));
    expect(hook.result.current.surface?.analysis.status).toBe('ready');
  } finally {
    vi.restoreAllMocks();
  }
});

it('aborts in-flight generation on close, ignores late results and coalesces duplicate clicks', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  const delayed = Promise.withResolvers<Response>();
  const start = Promise.withResolvers<AbortSignal>();
  let running!: Promise<void>;
  act(() => {
    running = hook.result.current.run(async (_data, signal) => {
      start.resolve(signal);
      return delayed.promise;
    });
  });
  const signal = await start.promise;
  const duplicate = vi.fn(success);
  await hook.result.current.run(duplicate);
  expect(duplicate).not.toHaveBeenCalled();
  act(() => hook.result.current.close());
  expect(signal.aborted).toBe(true);
  delayed.resolve(await success());
  await running;
  expect(hook.result.current.surface).toBeUndefined();
});

it('does not revive a closed view from a stale click handler', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  await act(() => hook.result.current.run(success));
  const { run, close, surface } = hook.result.current;
  expect(surface?.analysis.status).toBe('ready');
  act(() => close());
  await act(() => run(async () => status(503)));
  expect(hook.result.current.surface).toBeUndefined();
  expect(page.request).toHaveBeenCalledTimes(2);
});

it('cannot let late denial or an old callback affect a new authorization lifetime', async () => {
  const page = fixture();
  const hook = renderHook(useGeneratedUiAnalysis, { initialProps: page });
  const delayed = Promise.withResolvers<Response>();
  page.request.mockReturnValueOnce(delayed.promise);
  const old = hook.result.current.run;
  let running!: Promise<void>;
  act(() => {
    running = old(success);
  });
  hook.rerender({ ...page, request: fixture().request });
  await act(() => hook.result.current.run(success));
  delayed.resolve(status(403));
  await running;
  await old(success);
  expect(hook.result.current.surface?.analysis.status).toBe('ready');
  expect(page.request).toHaveBeenCalledOnce();
});

it('clears the surface on changed selection, totals, generation, daemon or expiry', async () => {
  vi.useFakeTimers();
  const page = fixture();
  const hook = renderHook(useGeneratedUiAnalysis, { initialProps: page });
  for (const change of [
    { baseUrl: 'http://localhost:4222' },
    { workspace: { ...workspace, workspaceGeneration: 'two' } },
    { usage: { ...page.usage, range: 'month' as const } },
    {
      usage: {
        ...page.usage,
        dashboard: {
          ...page.usage.dashboard,
          summary: { ...page.usage.dashboard.summary, sessions: 3 },
        },
      },
    },
  ]) {
    await act(() => hook.result.current.run(success));
    expect(hook.result.current.surface).toBeDefined();
    hook.rerender({ ...page, ...change });
    expect(hook.result.current.surface).toBeUndefined();
    hook.rerender(page);
    expect(hook.result.current.surface).toBeUndefined();
  }
  await act(() => hook.result.current.run(success));
  expect(hook.result.current.surface).toBeDefined();
  act(() => {
    vi.advanceTimersByTime(300_000);
  });
  expect(hook.result.current.surface).toBeUndefined();
});
