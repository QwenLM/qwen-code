// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../../i18n';
import { WebShellPortalRootContext } from '../../../portalRoot';
import type { ManagedAgentProvider } from '../managed-agent-provider';
import { JavaManagedAgentHttpError } from '../java-managed-agent-client';
import type {
  ManagedStatusProvider,
  ManagedStatusSummary,
  ManagedStatusUsageResponse,
} from './managed-status-types';
import { ManagedStatusDialog } from './ManagedStatusDialog';
import { ManagedStatusEmbeddedEntry } from './ManagedStatusLauncher';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('../../../utils/clipboard', () => ({
  writeClipboardText: vi.fn(async () => undefined),
  warnClipboardWriteFailure: vi.fn(),
}));

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function makeSummary(): ManagedStatusSummary {
  return {
    overallLevel: 'warning',
    tenantId: 'tenant-acme',
    actorId: 'alice',
    serverVersion: '0.30.8',
    contractGeneration: 2,
    capturedAt: 1_766_100_000_000,
    connectivity: {
      status: 'connected',
      activeSseStreams: 1,
      activeAcpStreams: 0,
      activeClientFilesBindings: 0,
    },
    quotas: {
      activeTurns: { used: 0, limit: 10 },
      activeRuntimes: { used: 0, limit: 4 },
      outputCaptureBytes: { used: 0, held: 0, limit: 1000 },
      extensionPackageBytes: { used: 0, limit: null },
      activeWorktrees: { used: 0, limit: 5 },
      rateLimitRejections1h: 0,
    },
    workspaces: [
      {
        workspaceId: 'ws-owner',
        displayName: 'Core Repo',
        role: 'OWNER',
        runtimeState: 'READY',
        storageState: 'REGISTERED',
        isolationLevel: 'CONTAINER',
        activeSessions: 0,
        runningTurns: 0,
        queuedMessages: 0,
      },
      {
        workspaceId: 'ws-other',
        displayName: 'Other Repo',
        role: 'OWNER',
        runtimeState: 'READY',
        storageState: 'REGISTERED',
        isolationLevel: 'CONTAINER',
        activeSessions: 0,
        runningTurns: 0,
        queuedMessages: 0,
      },
    ],
    channels: [
      {
        channelId: 'ch-gh',
        displayName: 'GitHub Bot',
        kind: 'github',
        workspaceId: 'ws-owner',
        role: 'OPERATOR',
        connected: true,
        state: 'degraded',
        pendingDeliveries: 0,
        failedDeliveries: 2,
        failedDeliveryIds: ['del-1', 'del-2'],
        canRetryDeliveries: true,
      },
      {
        channelId: 'ch-email',
        displayName: 'Email Bot',
        kind: 'email',
        workspaceId: 'ws-other',
        role: 'OPERATOR',
        connected: true,
        state: 'degraded',
        pendingDeliveries: 0,
        failedDeliveries: 2,
        failedDeliveryIds: ['del-3', 'del-4'],
        canRetryDeliveries: true,
      },
    ],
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
      failedDeliveries: 4,
      quotaPressured: 0,
      scheduleGateFailures: 0,
    },
  };
}

function summaryForWorkspace(workspaceId?: string): ManagedStatusSummary {
  const summary = makeSummary();
  if (!workspaceId) return summary;
  const workspaces = summary.workspaces.filter(
    (workspace) => workspace.workspaceId === workspaceId,
  );
  const channels = summary.channels.filter(
    (channel) => channel.workspaceId === workspaceId,
  );
  return {
    ...summary,
    workspaces,
    channels,
    attentionCounts: {
      ...summary.attentionCounts,
      failedDeliveries: channels.reduce(
        (total, channel) => total + channel.failedDeliveries,
        0,
      ),
    },
  };
}

function makeUsage(): ManagedStatusUsageResponse {
  return {
    range: 'today',
    capturedAt: 1_766_100_000_000,
    totals: {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      requests: 0,
      sessions: 0,
    },
    cacheCoverage: {
      knownRequests: 0,
      totalRequests: 0,
      knownPromptTokens: 0,
      totalPromptTokens: 0,
      cacheReadRate: null,
      cacheHitUnknown: true,
    },
    heatmap: [],
    heatmapDays: 365,
    byModel: [],
    byWorkspace: [],
    bySource: [],
    dailySeries: [],
  };
}

function createProvider() {
  const status = {
    getSummary: vi.fn(async (query?: { workspaceId?: string }) =>
      summaryForWorkspace(query?.workspaceId),
    ),
    queryUsage: vi.fn(async () => makeUsage()),
    queryPerformance: vi.fn(async () => ({
      window: '1h',
      capturedAt: 1_766_100_000_000,
      kpis: {
        queueAndProvisionAvgMs: 0,
        ttftAvgMs: 0,
        effectiveOutputTokPerSec: 0,
        retryRate: 0,
      },
      latencySeries: [],
      failureBreakdown: {
        rateLimited429: 0,
        server5xx: 0,
        timeout: 0,
        transport: 0,
      },
      asyncWorkloadCounts: {
        activeSideQueries: 0,
        activeWorktrees: 0,
        activeOutputCaptures: 0,
      },
      primaryAttributionCode: 'unknown',
    })),
    querySessions: vi.fn(async () => ({ items: [] })),
    queryIncidents: vi.fn(async () => ({ items: [] })),
    retryChannelDeliveries: vi.fn(async () => ({
      acceptedCount: 1,
      skippedCount: 0,
      replayed: false,
    })),
  };
  const provider = {
    storageKey: 'retry-persistence',
    canCancel: true,
    status: status as unknown as ManagedStatusProvider,
    cancel: vi.fn(),
    recovery: { query: vi.fn(), recheck: vi.fn() },
    userMessages: { query: vi.fn(), command: vi.fn() },
  } as unknown as ManagedAgentProvider;
  return { provider, status };
}

async function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <WebShellPortalRootContext.Provider value={host}>
        <I18nProvider language="en">{node}</I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

async function clickRetry(channelId = 'ch-gh') {
  const row = host!.querySelector(
    `[data-managed-status-channel="${channelId}"]`,
  )!;
  const button = Array.from(row.querySelectorAll('button')).find(
    (candidate) => candidate.textContent === 'Retry failed',
  );
  expect(button).toBeDefined();
  await act(async () => {
    button!.click();
  });
}

async function selectWorkspace(workspaceId: string) {
  const select = host!.querySelector(
    '[data-managed-status-workspace-select]',
  ) as HTMLSelectElement;
  await act(async () => {
    select.value = workspaceId;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  host = null;
  root = null;
});

describe('ManagedStatus retry idempotency across unmounts', () => {
  it('keeps the pending key when filtering directly to the channel workspace', async () => {
    const { provider, status } = createProvider();
    status.retryChannelDeliveries.mockRejectedValueOnce(
      new Error('request timed out'),
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-workspace-direct"
      />,
    );

    await clickRetry();
    const firstOptions = status.retryChannelDeliveries.mock.calls[0]![1];
    await selectWorkspace('ws-owner');
    await clickRetry();

    expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(2);
    expect(status.retryChannelDeliveries.mock.calls[1]![0]).toEqual(
      status.retryChannelDeliveries.mock.calls[0]![0],
    );
    expect(status.retryChannelDeliveries.mock.calls[1]![1].idempotencyKey).toBe(
      firstOptions.idempotencyKey,
    );
  });

  it('keeps the pending key when returning from another workspace to all workspaces', async () => {
    const { provider, status } = createProvider();
    status.retryChannelDeliveries.mockRejectedValueOnce(
      new Error('request timed out'),
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-workspace-all"
      />,
    );

    await clickRetry();
    const firstOptions = status.retryChannelDeliveries.mock.calls[0]![1];
    await selectWorkspace('ws-other');
    expect(
      host!.querySelector('[data-managed-status-channel="ch-gh"]'),
    ).toBeNull();
    await selectWorkspace('');
    await clickRetry();

    expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(2);
    expect(status.retryChannelDeliveries.mock.calls[1]![0]).toEqual(
      status.retryChannelDeliveries.mock.calls[0]![0],
    );
    expect(status.retryChannelDeliveries.mock.calls[1]![1].idempotencyKey).toBe(
      firstOptions.idempotencyKey,
    );
  });

  it('keeps the pending key after switching through another workspace and back', async () => {
    const { provider, status } = createProvider();
    status.retryChannelDeliveries.mockRejectedValueOnce(
      new Error('request timed out'),
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-workspace-roundtrip"
      />,
    );

    await clickRetry();
    const firstOptions = status.retryChannelDeliveries.mock.calls[0]![1];
    await selectWorkspace('ws-other');
    expect(
      host!.querySelector('[data-managed-status-channel="ch-gh"]'),
    ).toBeNull();
    await selectWorkspace('ws-owner');
    await clickRetry();

    expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(2);
    expect(status.retryChannelDeliveries.mock.calls[1]![0]).toEqual(
      status.retryChannelDeliveries.mock.calls[0]![0],
    );
    expect(status.retryChannelDeliveries.mock.calls[1]![1].idempotencyKey).toBe(
      firstOptions.idempotencyKey,
    );
  });

  it('keeps the same pending key and payload after switching tabs and back', async () => {
    const { provider, status } = createProvider();
    status.retryChannelDeliveries.mockRejectedValueOnce(
      new Error('request timed out'),
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-tabs"
      />,
    );

    await clickRetry();
    const firstOptions = status.retryChannelDeliveries.mock.calls[0]![1];

    const usageTab = host!.querySelector(
      '[data-managed-status-tab="usage"]',
    ) as HTMLButtonElement;
    await act(async () => usageTab.click());
    const overviewTab = host!.querySelector(
      '[data-managed-status-tab="overview"]',
    ) as HTMLButtonElement;
    await act(async () => overviewTab.click());

    await clickRetry();
    expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(2);
    expect(status.retryChannelDeliveries.mock.calls[1]![0]).toEqual(
      status.retryChannelDeliveries.mock.calls[0]![0],
    );
    expect(status.retryChannelDeliveries.mock.calls[1]![1].idempotencyKey).toBe(
      firstOptions.idempotencyKey,
    );
  });

  it('prunes a pending key after a complete summary reports the channel healed', async () => {
    const { provider, status } = createProvider();
    let healed = false;
    status.getSummary.mockImplementation(
      async (query?: { workspaceId?: string }) => {
        const base = summaryForWorkspace(query?.workspaceId);
        if (!healed) return base;
        return {
          ...base,
          channels: base.channels.map((channel) =>
            channel.channelId === 'ch-gh'
              ? {
                  ...channel,
                  failedDeliveries: 0,
                  failedDeliveryIds: [],
                  state: 'connected' as const,
                }
              : channel,
          ),
        };
      },
    );
    status.retryChannelDeliveries.mockRejectedValueOnce(
      new Error('request timed out'),
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-healed"
      />,
    );

    await clickRetry();
    const firstOptions = status.retryChannelDeliveries.mock.calls[0]![1];
    healed = true;
    await selectWorkspace('ws-owner');
    healed = false;
    await selectWorkspace('');
    await clickRetry();

    expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(2);
    expect(
      status.retryChannelDeliveries.mock.calls[1]![1].idempotencyKey,
    ).not.toBe(firstOptions.idempotencyKey);
  });

  it('prunes a pending key when a complete summary confirms the channel was removed', async () => {
    const { provider, status } = createProvider();
    let omitChannel = false;
    status.getSummary.mockImplementation(
      async (query?: { workspaceId?: string }) => {
        const base = summaryForWorkspace(query?.workspaceId);
        if (!omitChannel) return base;
        const channels = base.channels.filter(
          (channel) => channel.channelId !== 'ch-gh',
        );
        return {
          ...base,
          channels,
          attentionCounts: {
            ...base.attentionCounts,
            failedDeliveries: channels.reduce(
              (total, channel) => total + channel.failedDeliveries,
              0,
            ),
          },
        };
      },
    );
    status.retryChannelDeliveries.mockRejectedValueOnce(
      new Error('request timed out'),
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-removed"
      />,
    );

    await clickRetry();
    const firstOptions = status.retryChannelDeliveries.mock.calls[0]![1];
    omitChannel = true;
    await selectWorkspace('ws-other');
    await selectWorkspace('');
    omitChannel = false;
    await selectWorkspace('ws-other');
    await selectWorkspace('');
    await clickRetry();

    expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(2);
    expect(
      status.retryChannelDeliveries.mock.calls[1]![1].idempotencyKey,
    ).not.toBe(firstOptions.idempotencyKey);
  });

  for (const staleMode of ['healed', 'removed'] as const) {
    it(`keeps the pending key when stale sidebar cache is ${staleMode} while all-scope refresh is pending`, async () => {
      const { provider, status } = createProvider();
      const baseStale = makeSummary();
      let staleSummary: ManagedStatusSummary;
      if (staleMode === 'healed') {
        staleSummary = {
          ...baseStale,
          channels: baseStale.channels.map((channel) =>
            channel.channelId === 'ch-gh'
              ? {
                  ...channel,
                  failedDeliveries: 0,
                  failedDeliveryIds: [],
                  state: 'connected' as const,
                }
              : channel,
          ),
        };
      } else {
        const channels = baseStale.channels.filter(
          (channel) => channel.channelId !== 'ch-gh',
        );
        staleSummary = {
          ...baseStale,
          channels,
          attentionCounts: {
            ...baseStale.attentionCounts,
            failedDeliveries: channels.reduce(
              (total, channel) => total + channel.failedDeliveries,
              0,
            ),
          },
        };
      }

      let sidebarServed = false;
      let delayNextAll = false;
      let resolveDelayedAll: ((value: ManagedStatusSummary) => void) | null =
        null;
      status.getSummary.mockImplementation(
        async (query?: { workspaceId?: string }) => {
          const workspaceId = query?.workspaceId;
          if (workspaceId) return summaryForWorkspace(workspaceId);
          if (!sidebarServed) {
            sidebarServed = true;
            return staleSummary;
          }
          if (delayNextAll) {
            delayNextAll = false;
            return new Promise<ManagedStatusSummary>((resolve) => {
              resolveDelayedAll = resolve;
            });
          }
          return summaryForWorkspace(undefined);
        },
      );
      status.retryChannelDeliveries.mockRejectedValueOnce(
        new Error('request timed out'),
      );

      await mount(
        <ManagedStatusEmbeddedEntry
          provider={provider}
          clientId={`client-embedded-${staleMode}`}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const trigger = host!.querySelector(
        '[data-managed-status-trigger]',
      ) as HTMLButtonElement;
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger.click();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      await clickRetry();
      const firstOptions = status.retryChannelDeliveries.mock.calls[0]![1];
      await selectWorkspace('ws-other');
      delayNextAll = true;
      await selectWorkspace('');
      expect(resolveDelayedAll).not.toBeNull();
      await act(async () => {
        resolveDelayedAll!(summaryForWorkspace(undefined));
        resolveDelayedAll = null;
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      await clickRetry();

      expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(2);
      expect(status.retryChannelDeliveries.mock.calls[1]![0]).toEqual(
        status.retryChannelDeliveries.mock.calls[0]![0],
      );
      expect(
        status.retryChannelDeliveries.mock.calls[1]![1].idempotencyKey,
      ).toBe(firstOptions.idempotencyKey);
    });
  }

  it('shows switch-or-retry guidance when workspace_not_found is returned', async () => {
    const { provider, status } = createProvider();
    status.getSummary.mockImplementation(
      async (query?: { workspaceId?: string }) => {
        if (query?.workspaceId === 'ws-other') {
          throw new JavaManagedAgentHttpError(
            404,
            'workspace_not_found',
            'The requested workspace was not found.',
          );
        }
        return summaryForWorkspace(query?.workspaceId);
      },
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-workspace-404"
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await selectWorkspace('ws-other');
    await act(async () => {
      await Promise.resolve();
    });

    const text = host!.textContent ?? '';
    expect(text).toContain(
      'The selected workspace is unavailable. Choose another workspace or retry.',
    );
    expect(text).not.toContain('Loading service status');
    const retryButton = Array.from(host!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry',
    );
    expect(retryButton).toBeDefined();
    const callsBefore = status.getSummary.mock.calls.length;
    await act(async () => {
      retryButton!.click();
      await Promise.resolve();
    });
    expect(status.getSummary.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it('hides stale workspace actions when a later refresh returns workspace_not_found and restores on recovery', async () => {
    const { provider, status } = createProvider();
    let unavailable = false;
    status.getSummary.mockImplementation(
      async (query?: { workspaceId?: string }) => {
        if (query?.workspaceId === 'ws-other' && unavailable) {
          throw new JavaManagedAgentHttpError(
            404,
            'workspace_not_found',
            'The requested workspace was not found.',
          );
        }
        return summaryForWorkspace(query?.workspaceId);
      },
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-workspace-404-recovery"
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await selectWorkspace('ws-other');
    expect(
      host!.querySelector('[data-managed-status-channel="ch-email"]'),
    ).not.toBeNull();

    unavailable = true;
    const clickRefresh = async () => {
      const button = Array.from(host!.querySelectorAll('button')).find(
        (candidate) => candidate.textContent === 'Refresh',
      );
      expect(button).toBeDefined();
      await act(async () => {
        button!.click();
        await Promise.resolve();
      });
    };
    await clickRefresh();
    let text = host!.textContent ?? '';
    expect(text).toContain(
      'The selected workspace is unavailable. Choose another workspace or retry.',
    );
    expect(text).not.toContain('Email Bot');
    expect(
      host!.querySelector('[data-managed-status-channel="ch-email"]'),
    ).toBeNull();

    unavailable = false;
    await clickRefresh();
    text = host!.textContent ?? '';
    expect(text).not.toContain(
      'The selected workspace is unavailable. Choose another workspace or retry.',
    );
    expect(
      host!.querySelector('[data-managed-status-channel="ch-email"]'),
    ).not.toBeNull();
  });

  it('ends loading and shows unavailable when the status endpoint is unsupported', async () => {
    const { provider, status } = createProvider();
    status.getSummary.mockImplementation(
      async (query?: { workspaceId?: string }) => {
        if (query?.workspaceId === 'ws-other') {
          throw new JavaManagedAgentHttpError(404, 'not_found', 'Not Found');
        }
        return summaryForWorkspace(query?.workspaceId);
      },
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-unsupported-404"
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await selectWorkspace('ws-other');
    await act(async () => {
      await Promise.resolve();
    });

    const text = host!.textContent ?? '';
    expect(text).toContain('Unavailable');
    expect(text).not.toContain('Loading service status');
  });

  it('hides the cached sidebar summary when default scope becomes unsupported until refresh recovers', async () => {
    const { provider, status } = createProvider();
    status.getSummary.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(
        404,
        'not_found',
        'Unsupported status endpoint.',
      ),
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-unsupported-cached-summary"
        initialSummary={makeSummary()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(host!.textContent).toContain('Unavailable');
    expect(
      host!.querySelector('[data-managed-status-workspace="ws-owner"]'),
    ).toBeNull();
    expect(
      host!.querySelector('[data-managed-status-channel="ch-gh"]'),
    ).toBeNull();
    expect(
      Array.from(host!.querySelectorAll('button')).find(
        (button) => button.textContent === 'Retry failed',
      ),
    ).toBeUndefined();

    const refresh = Array.from(host!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Refresh',
    )!;
    await act(async () => refresh.click());
    await act(async () => {
      await Promise.resolve();
    });

    expect(host!.textContent).not.toContain('Unavailable');
    expect(
      host!.querySelector('[data-managed-status-workspace="ws-owner"]'),
    ).not.toBeNull();
    expect(
      host!.querySelector('[data-managed-status-channel="ch-gh"]'),
    ).not.toBeNull();
  });

  for (const failure of [
    { status: 404, code: 'not_found' },
    { status: 405, code: 'method_not_allowed' },
  ]) {
    it(`hides stale workspace actions when a later refresh returns unsupported ${failure.status}`, async () => {
      const { provider, status } = createProvider();
      let unsupported = false;
      status.getSummary.mockImplementation(
        async (query?: { workspaceId?: string }) => {
          if (query?.workspaceId === 'ws-other' && unsupported) {
            throw new JavaManagedAgentHttpError(
              failure.status,
              failure.code,
              'Unsupported status endpoint.',
            );
          }
          return summaryForWorkspace(query?.workspaceId);
        },
      );
      await mount(
        <ManagedStatusDialog
          open
          onOpenChange={vi.fn()}
          provider={provider}
          clientId={`client-unsupported-${failure.status}`}
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });
      await selectWorkspace('ws-other');
      expect(
        host!.querySelector('[data-managed-status-channel="ch-email"]'),
      ).not.toBeNull();

      unsupported = true;
      const refreshButton = Array.from(host!.querySelectorAll('button')).find(
        (button) => button.textContent === 'Refresh',
      );
      expect(refreshButton).toBeDefined();
      await act(async () => {
        refreshButton!.click();
        await Promise.resolve();
      });

      const text = host!.textContent ?? '';
      expect(text).toContain('Unavailable');
      expect(text).not.toContain('Loading service status');
      expect(text).not.toContain('Email Bot');
      expect(
        host!.querySelector('[data-managed-status-channel="ch-email"]'),
      ).toBeNull();
    });
  }

  it('keeps the same pending key and payload after closing and reopening the dialog', async () => {
    const { provider, status } = createProvider();
    status.retryChannelDeliveries.mockRejectedValueOnce(
      new Error('request timed out'),
    );

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" data-toggle-open onClick={() => setOpen(!open)}>
            toggle
          </button>
          <ManagedStatusDialog
            open={open}
            onOpenChange={setOpen}
            provider={provider}
            clientId="client-reopen"
          />
        </>
      );
    }

    await mount(<Harness />);
    await clickRetry();
    const firstOptions = status.retryChannelDeliveries.mock.calls[0]![1];

    const toggle = host!.querySelector(
      '[data-toggle-open]',
    ) as HTMLButtonElement;
    await act(async () => toggle.click());
    expect(host!.querySelector('[data-managed-status-dialog]')).toBeNull();
    await act(async () => toggle.click());
    expect(host!.querySelector('[data-managed-status-dialog]')).not.toBeNull();

    await clickRetry();
    expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(2);
    expect(status.retryChannelDeliveries.mock.calls[1]![0]).toEqual(
      status.retryChannelDeliveries.mock.calls[0]![0],
    );
    expect(status.retryChannelDeliveries.mock.calls[1]![1].idempotencyKey).toBe(
      firstOptions.idempotencyKey,
    );
  });
});
