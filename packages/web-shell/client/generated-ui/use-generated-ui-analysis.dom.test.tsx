/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { McpAppReadOnlyContext } from '../mcpAppHostContext';
import { useGeneratedUiAnalysis } from './use-generated-ui-analysis';
import {
  inspectUsageSnapshot,
  usageSnapshot,
  type UsageSelection,
} from './usage-snapshot';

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
const encoder = new TextEncoder();

interface PolicyStreamHandle {
  revoke(): void;
  close(): void;
  heartbeat(): void;
  signal?: AbortSignal;
}

function createPolicyStream(
  signal?: AbortSignal,
  sendReady = true,
): { response: Response; handle: PolicyStreamHandle } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    try {
      controller.close();
    } catch {
      // Already closed.
    }
  };
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
      if (sendReady) {
        ctrl.enqueue(encoder.encode('event: ready\ndata: {}\n\n'));
      }
      signal?.addEventListener('abort', finish, { once: true });
    },
    cancel() {
      closed = true;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }),
    handle: {
      signal,
      revoke() {
        if (closed) return;
        controller.enqueue(
          encoder.encode(
            'event: revoked\ndata: {"code":"generated_ui_unavailable"}\n\n',
          ),
        );
        finish();
      },
      close: finish,
      heartbeat() {
        if (closed) return;
        controller.enqueue(encoder.encode(': keepalive\n\n'));
      },
    },
  };
}

function fixture() {
  const streams: PolicyStreamHandle[] = [];
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.includes('/generated-ui/events')) {
      const { response, handle } = createPolicyStream(
        init?.signal ?? undefined,
      );
      streams.push(handle);
      return response;
    }
    return init?.method === 'HEAD' ? status(204) : Response.json(runtime);
  });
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
  return {
    baseUrl: 'http://localhost:4111',
    request,
    workspace,
    usage,
    streams,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('does not request or analyze when the workspace declares Generated UI unavailable', async () => {
  const base = fixture();
  const page = {
    ...base,
    workspace: { ...workspace, generatedUiAvailable: false },
  };
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  await act(() => hook.result.current.run(success));
  expect(page.request).not.toHaveBeenCalled();
  expect(hook.result.current.surface).toBeUndefined();
});

it('treats a missing workspace id as ineligible', async () => {
  const base = fixture();
  const page = {
    ...base,
    workspace: { ...workspace, id: undefined as unknown as string },
  };
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  await act(() => hook.result.current.run(success));
  expect(page.request).not.toHaveBeenCalled();
  expect(hook.result.current.surface).toBeUndefined();
});

it('composes cancellation signals when AbortSignal.any is unavailable', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  const original = AbortSignal.any;
  (AbortSignal as unknown as { any?: unknown }).any = undefined;
  try {
    await act(() => hook.result.current.run(success));
    expect(hook.result.current.surface?.analysis.status).toBe('ready');
    expect(page.streams).toHaveLength(1);
    await act(() =>
      hook.result.current.run(async (_data, signal) => {
        expect(signal.aborted).toBe(false);
        return success();
      }),
    );
    expect(hook.result.current.surface?.analysis.status).toBe('ready');
    act(() => hook.result.current.close());
    expect(hook.result.current.surface).toBeUndefined();
    expect(page.streams[0]?.signal?.aborted).toBe(true);
  } finally {
    (AbortSignal as unknown as { any?: unknown }).any = original;
  }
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
  expect(
    inspectUsageSnapshot({
      ...usage,
      dashboard: {
        ...dashboard,
        generatedAt: new Date(Date.now() - 300_000).toISOString(),
      },
    }),
  ).toEqual({ ok: false, reason: 'expired' });
  expect(
    inspectUsageSnapshot({
      ...usage,
      dashboard: {
        ...dashboard,
        generatedAt: new Date(Date.now() + 10_000).toISOString(),
      },
    }),
  ).toEqual({ ok: false, reason: 'clock-skew' });
  expect(
    inspectUsageSnapshot({
      ...usage,
      dashboard: {
        ...dashboard,
        generatedAt: new Date(Date.now() + 10_000).toISOString(),
        serverTime: 'not-a-date',
      },
    }),
  ).toEqual({ ok: false, reason: 'clock-skew' });
  expect(
    inspectUsageSnapshot({
      ...usage,
      dashboard: {
        ...dashboard,
        generatedAt: new Date(Date.now() - 1_000).toISOString(),
        serverTime: 'not-a-date',
      },
    }).ok,
  ).toBe(true);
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

it('uses daemon serverTime across device clock skew while capping local lifetime without rerender drift', () => {
  vi.useFakeTimers();
  const baseNow = Date.parse('2026-12-23T10:00:00.000Z');
  vi.setSystemTime(baseNow);
  const { usage } = fixture();
  const skewedDashboard = {
    ...usage.dashboard,
    // Daemon clock is 5s ahead of browser clock; snapshot is 20s old on daemon.
    generatedAt: new Date(baseNow + 5_000 - 20_000).toISOString(),
    serverTime: new Date(baseNow + 5_000).toISOString(),
  };
  const first = inspectUsageSnapshot({ ...usage, dashboard: skewedDashboard });
  expect(first.ok).toBe(true);
  if (first.ok) {
    expect(first.snapshot.expiresAt).toBe(baseNow + 280_000);
  }
  vi.advanceTimersByTime(60_000);
  const rerendered = inspectUsageSnapshot({
    ...usage,
    dashboard: skewedDashboard,
  });
  expect(rerendered.ok).toBe(true);
  if (rerendered.ok) {
    // Rerenders must not push the anchored local expiry forward.
    expect(rerendered.snapshot.expiresAt).toBe(baseNow + 280_000);
  }
  vi.advanceTimersByTime(220_000);
  expect(
    inspectUsageSnapshot({ ...usage, dashboard: skewedDashboard }),
  ).toEqual({ ok: false, reason: 'expired' });

  expect(
    inspectUsageSnapshot({
      ...usage,
      dashboard: {
        ...usage.dashboard,
        generatedAt: new Date(baseNow + 5_000).toISOString(),
        serverTime: new Date(baseNow).toISOString(),
      },
    }),
  ).toEqual({ ok: false, reason: 'clock-skew' });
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

it.each([
  [400, 'failed'],
  [404, 'failed'],
  [408, 'failed'],
  [401, 'revoked'],
  [403, 'revoked'],
  [409, 'revoked'],
] as const)(
  'classifies runtime access status %i as %s without dispatching analysis',
  async (code, expected) => {
    const page = fixture();
    page.request.mockResolvedValueOnce(status(code));
    const { result } = renderHook(() => useGeneratedUiAnalysis(page));
    const analyze = vi.fn(success);
    await act(() => result.current.run(analyze));
    expect(result.current.attempt).toBe(expected);
    expect(result.current.surface).toBeUndefined();
    expect(analyze).not.toHaveBeenCalled();
  },
);

it('uses only the previous in-scope view for transient failures, never authorization failures', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  await act(() => hook.result.current.run(success));
  const runtimeCalls = page.request.mock.calls
    .filter(([path]) => path.includes('/generated-ui/runtime'))
    .map(([path, init]) => [path, init?.method]);
  expect(runtimeCalls).toEqual(
    ['GET', 'HEAD'].map((method) => [
      '/workspaces/demo/generated-ui/runtime?workspaceGeneration=one',
      method,
    ]),
  );
  expect(page.streams).toHaveLength(1);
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
    page.request.mock.calls.filter(
      ([path, init]) =>
        path.includes('/generated-ui/runtime') && init?.method === 'GET',
    ),
  ).toHaveLength(1);
  // One policy stream stays attached across transient refresh failures.
  expect(page.streams).toHaveLength(1);
  page.request
    .mockResolvedValueOnce(status(204))
    .mockResolvedValueOnce(status(403));
  await act(() => hook.result.current.run(async () => status(503)));
  expect(hook.result.current.surface).toBeUndefined();
  expect(page.streams[0]?.signal?.aborted).toBe(true);
});

it('immediately tears down an idle live view and aborts in-flight work on policy revocation without auto-reopening', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  await act(() => hook.result.current.run(success));
  expect(hook.result.current.surface?.analysis.status).toBe('ready');
  await waitFor(() => expect(page.streams).toHaveLength(1));

  const delayed = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  let running!: Promise<void>;
  act(() => {
    running = hook.result.current.run(async (_data, signal) => {
      started.resolve(signal);
      return delayed.promise;
    });
  });
  const modelSignal = await started.promise;

  act(() => {
    page.streams[0]!.revoke();
  });
  await waitFor(() => {
    expect(hook.result.current.surface).toBeUndefined();
    expect(hook.result.current.attempt).toBe('revoked');
  });
  expect(modelSignal.aborted).toBe(true);
  delayed.resolve(await success());
  await running;
  expect(hook.result.current.surface).toBeUndefined();
  // Does not auto-reopen a stream or card after revocation.
  expect(page.streams).toHaveLength(1);
});

it('fails closed when the policy watch stream closes unexpectedly or rejects authorization', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  await act(() => hook.result.current.run(success));
  await waitFor(() => expect(page.streams).toHaveLength(1));
  act(() => {
    page.streams[0]!.close();
  });
  await waitFor(() => {
    expect(hook.result.current.surface).toBeUndefined();
    expect(hook.result.current.attempt).toBe('revoked');
  });

  // Next explicit attempt fails closed if policy events return 403.
  const originalImpl = page.request.getMockImplementation()!;
  page.request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.includes('/generated-ui/events')) return status(403);
    return originalImpl(path, init);
  });
  await act(() => hook.result.current.run(success));
  await waitFor(() => {
    expect(hook.result.current.surface).toBeUndefined();
    expect(hook.result.current.attempt).toBe('revoked');
  });
});

it.each([
  [403, 'operator_required', 'revoked'],
  [403, 'generated_ui_unavailable', 'revoked'],
  [409, 'workspace_generation_changed', 'revoked'],
  [403, 'usage_analysis_failed', 'failed'],
  [409, 'usage_model_unconfigured', 'failed'],
] as const)('classifies POST %i %s as %s', async (code, bodyCode, expected) => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  await act(() =>
    hook.result.current.run(async () =>
      Response.json({ code: bodyCode }, { status: code }),
    ),
  );
  expect(hook.result.current.attempt).toBe(expected);
  expect(hook.result.current.surface).toBeUndefined();
});

it('keeps the previous view when a 403/409 error body fails mid-read', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  await act(() => hook.result.current.run(success));
  const view = hook.result.current.surface?.analysis.view;
  for (const failure of [
    new TypeError('network'),
    new DOMException('timeout', 'TimeoutError'),
    new DOMException('network', 'NetworkError'),
  ]) {
    await act(() =>
      hook.result.current.run(
        async () =>
          ({
            status: 403,
            ok: false,
            json: () => Promise.reject(failure),
          }) as unknown as Response,
      ),
    );
    expect(hook.result.current.surface?.analysis).toEqual({
      status: 'unavailable',
      view,
    });
  }
});

it('fails closed when the policy stream goes idle after ready, but heartbeats reset the idle deadline', async () => {
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  const idles: AbortController[] = [];
  const original = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    if (ms !== 60_000) return original(ms);
    const controller = new AbortController();
    idles.push(controller);
    return controller.signal;
  });
  try {
    await act(() => hook.result.current.run(success));
    await waitFor(() => expect(page.streams).toHaveLength(1));
    await waitFor(() => expect(idles.length).toBeGreaterThanOrEqual(2));
    expect(hook.result.current.surface?.analysis.status).toBe('ready');

    const beforeHeartbeat = idles.length;
    act(() => page.streams[0]!.heartbeat());
    await waitFor(() => expect(idles.length).toBeGreaterThan(beforeHeartbeat));
    act(() => idles[0]!.abort(new DOMException('timeout', 'TimeoutError')));
    expect(hook.result.current.surface?.analysis.status).toBe('ready');

    await act(async () => {
      idles.at(-1)!.abort(new DOMException('timeout', 'TimeoutError'));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(hook.result.current.surface).toBeUndefined();
      expect(hook.result.current.attempt).toBe('revoked');
    });
  } finally {
    timeout.mockRestore();
  }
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
  const callsAfterOpen = page.request.mock.calls.length;
  act(() => close());
  await act(() => run(async () => status(503)));
  expect(hook.result.current.surface).toBeUndefined();
  expect(page.request).toHaveBeenCalledTimes(callsAfterOpen);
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

it('moves to expired instead of leaving an expired run stuck as running', async () => {
  vi.useFakeTimers();
  const start = Date.parse('2026-12-25T00:00:00.000Z');
  vi.setSystemTime(start);
  const page = fixture();
  const hook = renderHook(() => useGeneratedUiAnalysis(page));
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Response>();
  let running!: Promise<void>;
  act(() => {
    running = hook.result.current.run(async () => {
      started.resolve();
      return pending.promise;
    });
  });
  await started.promise;
  expect(hook.result.current.attempt).toBe('running');
  vi.setSystemTime(start + 300_001);
  pending.resolve(Response.json(result));
  await act(async () => {
    await running;
  });
  expect(hook.result.current.ready).toBe(false);
  expect(hook.result.current.snapshotIssue).toBe('expired');
  expect(hook.result.current.attempt).not.toBe('running');
  expect(hook.result.current.surface).toBeUndefined();
  act(() => hook.result.current.cancel());
  expect(hook.result.current.attempt).not.toBe('running');
});
