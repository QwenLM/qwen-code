// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JavaManagedAgentHttpError } from '../java-managed-agent-client';
import { createJavaManagedAgentProvider } from '../java-managed-agent-provider';
import type {
  ManagedStatusProvider,
  ManagedStatusSummary,
} from './managed-status-types';
import {
  MANAGED_STATUS_SUMMARY_POLL_MS,
  useManagedStatusDiagnostics,
  useManagedStatusPerformance,
  useManagedStatusSummary,
  useManagedStatusUsage,
  type ManagedStatusSummaryState,
} from './use-managed-status';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeSummary(
  overrides: Partial<ManagedStatusSummary> = {},
): ManagedStatusSummary {
  return {
    overallLevel: 'ok',
    tenantId: 'tenant-demo',
    serverVersion: '0.30.6',
    contractGeneration: 1,
    capturedAt: 1_766_100_000_000,
    connectivity: {
      status: 'connected',
      activeSseStreams: 2,
      activeAcpStreams: 1,
      activeClientFilesBindings: 1,
    },
    quotas: {
      activeTurns: { used: 1, limit: 10 },
      activeRuntimes: { used: 1, limit: 4 },
      outputCaptureBytes: { used: 1024, limit: 1048576 },
      extensionPackageBytes: { used: 2048, limit: null },
      activeWorktrees: { used: 0, limit: 5 },
      rateLimitRejections1h: 0,
    },
    workspaces: [],
    channels: [],
    schedulesSummary: {
      enabledCount: 0,
      blockedCount: 0,
      succeeded24h: 0,
      failed24h: 0,
      missed24h: 0,
      gateFailures24h: 0,
    },
    prWatchSummary: { activeBindings: 0 },
    attentionCounts: {
      pendingApprovals: 0,
      recoveryBlocked: 0,
      failedDeliveries: 0,
      quotaPressured: 0,
      scheduleGateFailures: 0,
    },
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let hiddenValue = false;

beforeEach(() => {
  hiddenValue = false;
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hiddenValue,
  });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hiddenValue ? 'hidden' : 'visible'),
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setDocumentHidden(hidden: boolean) {
  hiddenValue = hidden;
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('useManagedStatusSummary polling discipline', () => {
  it('polls every 20s when open-closed, pauses when document.hidden, and resumes on visibility restore', async () => {
    vi.useFakeTimers();
    const getSummary = vi.fn(async () => makeSummary());
    const statusProvider = { getSummary } as unknown as ManagedStatusProvider;

    let latest: ManagedStatusSummaryState | undefined;
    function Harness({ suspended }: { suspended: boolean }) {
      latest = useManagedStatusSummary({
        statusProvider,
        clientId: 'client-1',
        enabled: true,
        suspended,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness suspended={false} />);
    });
    expect(getSummary).toHaveBeenCalledTimes(1);
    expect(latest?.summary?.tenantId).toBe('tenant-demo');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS);
    });
    expect(getSummary).toHaveBeenCalledTimes(2);

    // Hide tab: no polls while hidden.
    await act(async () => {
      setDocumentHidden(true);
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS * 3);
    });
    expect(getSummary).toHaveBeenCalledTimes(2);

    // Restore visibility: immediate poll resumes.
    await act(async () => {
      setDocumentHidden(false);
    });
    expect(getSummary).toHaveBeenCalledTimes(3);

    // Suspend (dialog open): stops outer background timer.
    await act(async () => {
      root!.render(<Harness suspended={true} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS * 2);
    });
    expect(getSummary).toHaveBeenCalledTimes(3);
  });

  it('deduplicates overlapping in-flight summary requests', async () => {
    vi.useFakeTimers();
    let resolveFirst!: (value: ManagedStatusSummary) => void;
    const getSummary = vi.fn(
      () =>
        new Promise<ManagedStatusSummary>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const statusProvider = { getSummary } as unknown as ManagedStatusProvider;

    function Harness() {
      useManagedStatusSummary({
        statusProvider,
        clientId: 'client-1',
        enabled: true,
        suspended: false,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness />);
    });
    expect(getSummary).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS * 2);
    });
    // Still only 1 request because the first has not settled.
    expect(getSummary).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst(makeSummary());
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS);
    });
    expect(getSummary).toHaveBeenCalledTimes(2);
  });

  it('keeps in-flight deduplication intact when an aborted prior scope request settles late', async () => {
    vi.useFakeTimers();
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: ManagedStatusSummary) => void;
    let callCount = 0;
    const getSummary = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<ManagedStatusSummary>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise<ManagedStatusSummary>((resolve) => {
        resolveSecond = resolve;
      });
    });
    const statusProvider = { getSummary } as unknown as ManagedStatusProvider;

    function Harness({ workspaceId }: { workspaceId: string }) {
      useManagedStatusSummary({
        statusProvider,
        clientId: 'client-1',
        workspaceId,
        enabled: true,
        suspended: false,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness workspaceId="ws-1" />);
    });
    expect(getSummary).toHaveBeenCalledTimes(1);

    // Switching workspace aborts request 1 and starts request 2.
    await act(async () => {
      root!.render(<Harness workspaceId="ws-2" />);
    });
    expect(getSummary).toHaveBeenCalledTimes(2);

    // Late rejection of aborted request 1 must not clear request 2's inFlight guard.
    await act(async () => {
      rejectFirst(new DOMException('Aborted', 'AbortError'));
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS * 2);
    });
    expect(getSummary).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond(makeSummary());
      await Promise.resolve();
    });
  });

  it('marks unsupported and stops polling cleanly when server responds 404', async () => {
    vi.useFakeTimers();
    const getSummary = vi.fn(async () => {
      throw new JavaManagedAgentHttpError(404, 'Not Found', 'not_found');
    });
    const statusProvider = { getSummary } as unknown as ManagedStatusProvider;

    let latest: ManagedStatusSummaryState | undefined;
    function Harness() {
      latest = useManagedStatusSummary({
        statusProvider,
        clientId: 'client-1',
        enabled: true,
        suspended: false,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness />);
    });
    expect(latest?.unsupported).toBe(true);
    expect(latest?.error).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS * 3);
    });
    expect(getSummary).toHaveBeenCalledTimes(1);
  });

  it('surfaces workspace_not_found as an error and keeps polling', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const getSummary = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw new JavaManagedAgentHttpError(
          404,
          'workspace_not_found',
          'The requested workspace was not found.',
        );
      }
      return makeSummary();
    });
    const statusProvider = { getSummary } as unknown as ManagedStatusProvider;

    let latest: ManagedStatusSummaryState | undefined;
    function Harness() {
      latest = useManagedStatusSummary({
        statusProvider,
        clientId: 'client-1',
        enabled: true,
        suspended: false,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness />);
    });
    expect(latest?.unsupported).toBe(false);
    expect(latest?.error).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS);
    });
    expect(getSummary).toHaveBeenCalledTimes(2);
    expect(latest?.error).toBeNull();
    expect(latest?.summary).toBeDefined();
  });

  it('clears a loaded summary on later workspace_not_found and restores on recovery', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const getSummary = vi.fn(async () => {
      calls += 1;
      if (calls === 2) {
        throw new JavaManagedAgentHttpError(
          404,
          'workspace_not_found',
          'The requested workspace was not found.',
        );
      }
      return makeSummary();
    });
    const statusProvider = { getSummary } as unknown as ManagedStatusProvider;

    let latest: ManagedStatusSummaryState | undefined;
    function Harness() {
      latest = useManagedStatusSummary({
        statusProvider,
        clientId: 'client-1',
        workspaceId: 'ws-1',
        enabled: true,
        suspended: false,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness />);
    });
    expect(latest?.summary).toBeDefined();
    expect(latest?.summaryScope).toBe('ws-1');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS);
    });
    expect(getSummary).toHaveBeenCalledTimes(2);
    expect(latest?.summary).toBeUndefined();
    expect(latest?.summaryScope).toBeUndefined();
    expect(latest?.error).not.toBeNull();
    expect(latest?.unsupported).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS);
    });
    expect(getSummary).toHaveBeenCalledTimes(3);
    expect(latest?.summary).toBeDefined();
    expect(latest?.summaryScope).toBe('ws-1');
    expect(latest?.error).toBeNull();
  });

  for (const failure of [
    { status: 404, code: 'not_found' },
    { status: 405, code: 'method_not_allowed' },
  ]) {
    it(`clears a loaded summary on later unsupported ${failure.status} and stops polling`, async () => {
      vi.useFakeTimers();
      let calls = 0;
      const getSummary = vi.fn(async () => {
        calls += 1;
        if (calls === 2) {
          throw new JavaManagedAgentHttpError(
            failure.status,
            failure.code,
            'Unsupported status endpoint.',
          );
        }
        return makeSummary();
      });
      const statusProvider = {
        getSummary,
      } as unknown as ManagedStatusProvider;

      let latest: ManagedStatusSummaryState | undefined;
      function Harness() {
        latest = useManagedStatusSummary({
          statusProvider,
          clientId: 'client-1',
          workspaceId: 'ws-1',
          enabled: true,
          suspended: false,
        });
        return null;
      }

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root!.render(<Harness />);
      });
      expect(latest?.summary).toBeDefined();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS);
      });
      expect(getSummary).toHaveBeenCalledTimes(2);
      expect(latest?.summary).toBeUndefined();
      expect(latest?.summaryScope).toBeUndefined();
      expect(latest?.unsupported).toBe(true);
      expect(latest?.error).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS * 2);
      });
      expect(getSummary).toHaveBeenCalledTimes(2);
    });
  }

  it('treats workspace_not_found code on a non-404 status as an ordinary error', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const getSummary = vi.fn(async () => {
      calls += 1;
      if (calls === 2) {
        throw new JavaManagedAgentHttpError(
          500,
          'workspace_not_found',
          'Unexpected status for workspace_not_found.',
        );
      }
      return makeSummary();
    });
    const statusProvider = { getSummary } as unknown as ManagedStatusProvider;

    let latest: ManagedStatusSummaryState | undefined;
    function Harness() {
      latest = useManagedStatusSummary({
        statusProvider,
        clientId: 'client-1',
        workspaceId: 'ws-1',
        enabled: true,
        suspended: false,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS);
    });
    expect(getSummary).toHaveBeenCalledTimes(2);
    expect(latest?.error).not.toBeNull();
    expect(latest?.unsupported).toBe(false);
    expect(latest?.summary).toBeDefined();
    expect(latest?.summaryScope).toBe('ws-1');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_STATUS_SUMMARY_POLL_MS);
    });
    expect(getSummary).toHaveBeenCalledTimes(3);
    expect(latest?.error).toBeNull();
    expect(latest?.summary).toBeDefined();
  });
});

describe('useManagedStatus late settlement in-flight guards', () => {
  it('usage hook ignores a late aborted scope settlement', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    let calls = 0;
    const queryUsage = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });
    const statusProvider = { queryUsage } as unknown as ManagedStatusProvider;
    let latest: ReturnType<typeof useManagedStatusUsage> | undefined;
    function Harness({ workspaceId }: { workspaceId: string }) {
      latest = useManagedStatusUsage({
        statusProvider,
        clientId: 'client-1',
        workspaceId,
        range: 'today',
        heatmapDays: 365,
        active: true,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness workspaceId="ws-1" />);
    });
    expect(queryUsage).toHaveBeenCalledTimes(1);
    await act(async () => {
      root!.render(<Harness workspaceId="ws-2" />);
    });
    expect(queryUsage).toHaveBeenCalledTimes(2);

    await act(async () => {
      rejectFirst(new DOMException('Aborted', 'AbortError'));
      await Promise.resolve();
    });
    await act(async () => {
      await latest!.reload();
    });
    expect(queryUsage).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveSecond({} as never);
      await Promise.resolve();
    });
  });

  it('performance hook ignores a late aborted scope settlement', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    let calls = 0;
    const queryPerformance = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });
    const statusProvider = {
      queryPerformance,
    } as unknown as ManagedStatusProvider;
    let latest: ReturnType<typeof useManagedStatusPerformance> | undefined;
    function Harness({ workspaceId }: { workspaceId: string }) {
      latest = useManagedStatusPerformance({
        statusProvider,
        clientId: 'client-1',
        workspaceId,
        window: '1h',
        active: true,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness workspaceId="ws-1" />);
    });
    expect(queryPerformance).toHaveBeenCalledTimes(1);
    await act(async () => {
      root!.render(<Harness workspaceId="ws-2" />);
    });
    expect(queryPerformance).toHaveBeenCalledTimes(2);

    await act(async () => {
      rejectFirst(new DOMException('Aborted', 'AbortError'));
      await Promise.resolve();
    });
    await act(async () => {
      await latest!.reload();
    });
    expect(queryPerformance).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveSecond({} as never);
      await Promise.resolve();
    });
  });

  it('diagnostics hook ignores a late aborted scope settlement', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    let sessionCalls = 0;
    const querySessions = vi.fn(() => {
      sessionCalls += 1;
      if (sessionCalls === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });
    const queryIncidents = vi.fn(async () => ({ items: [] }));
    const statusProvider = {
      querySessions,
      queryIncidents,
    } as unknown as ManagedStatusProvider;
    let latest: ReturnType<typeof useManagedStatusDiagnostics> | undefined;
    function Harness({ workspaceId }: { workspaceId: string }) {
      latest = useManagedStatusDiagnostics({
        statusProvider,
        clientId: 'client-1',
        workspaceId,
        filter: 'all',
        active: true,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness workspaceId="ws-1" />);
    });
    expect(querySessions).toHaveBeenCalledTimes(1);
    await act(async () => {
      root!.render(<Harness workspaceId="ws-2" />);
    });
    expect(querySessions).toHaveBeenCalledTimes(2);

    await act(async () => {
      rejectFirst(new DOMException('Aborted', 'AbortError'));
      await Promise.resolve();
    });
    await act(async () => {
      await latest!.reload();
    });
    expect(querySessions).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveSecond({ items: [] } as never);
      await Promise.resolve();
    });
  });
});

describe('JavaManagedAgentProvider.status wire bindings', () => {
  it('posts to all six /api/agent/web-shell/v1/status/* routes with headers and idempotencyKey', async () => {
    const calls: Array<{
      url: string;
      method: string;
      auth: string | null;
      body: unknown;
    }> = [];
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        auth: headers.get('Authorization'),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json({ ok: true });
    });

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://managed.example.com',
      productScope: 'scope-a',
      agentId: 'agent-1',
      getHeaders: () => ({ Authorization: 'Bearer test-token' }),
    });

    expect(provider.status).toBeDefined();
    await provider.status!.getSummary(
      { workspaceId: 'ws-1' },
      { clientId: 'c1' },
    );
    await provider.status!.queryUsage(
      { range: 'week', workspaceId: 'ws-1', heatmapDays: 365 },
      { clientId: 'c1' },
    );
    await provider.status!.queryPerformance(
      { window: '6h', workspaceId: 'ws-1' },
      { clientId: 'c1' },
    );
    await provider.status!.querySessions(
      { workspaceId: 'ws-1', filter: 'approval', limit: 25 },
      { clientId: 'c1' },
    );
    await provider.status!.queryIncidents(
      { workspaceId: 'ws-1', limit: 20 },
      { clientId: 'c1' },
    );
    await provider.status!.retryChannelDeliveries(
      { channelId: 'ch-1', deliveryIds: ['d-1'] },
      { clientId: 'c1', idempotencyKey: 'idem-1' },
    );

    expect(calls.map((c) => c.url)).toEqual([
      'https://managed.example.com/api/agent/web-shell/v1/status/summary',
      'https://managed.example.com/api/agent/web-shell/v1/status/usage/query',
      'https://managed.example.com/api/agent/web-shell/v1/status/performance/query',
      'https://managed.example.com/api/agent/web-shell/v1/status/sessions/query',
      'https://managed.example.com/api/agent/web-shell/v1/status/incidents/query',
      'https://managed.example.com/api/agent/web-shell/v1/status/channel-deliveries/retry',
    ]);
    expect(calls.every((c) => c.method === 'POST')).toBe(true);
    expect(calls.every((c) => c.auth === 'Bearer test-token')).toBe(true);
    expect(calls[5]!.body).toEqual({
      channelId: 'ch-1',
      deliveryIds: ['d-1'],
      idempotencyKey: 'idem-1',
    });
  });

  it('aborts promptly when caller signal is aborted', async () => {
    const controller = new AbortController();
    controller.abort(new DOMException('Cancelled by caller', 'AbortError'));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://managed.example.com',
      productScope: 'scope-a',
      agentId: 'agent-1',
    });

    await expect(
      provider.status!.getSummary(
        {},
        { clientId: 'c1', signal: controller.signal },
      ),
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
