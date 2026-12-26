// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../../i18n';
import { WebShellPortalRootContext } from '../../../portalRoot';
import type { ManagedAgentProvider } from '../managed-agent-provider';
import {
  buildManagedUsageCsv,
  buildSanitizedSupportBundle,
} from './managed-status-format';
import type {
  ManagedStatusIncidentsResponse,
  ManagedStatusPerformanceResponse,
  ManagedStatusProvider,
  ManagedStatusSessionsResponse,
  ManagedStatusSummary,
  ManagedStatusUsageResponse,
} from './managed-status-types';
import { ManagedStatusDialog } from './ManagedStatusDialog';
import { useManagedStatusLauncher } from './ManagedStatusLauncher';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const writeClipboardMock = vi.fn<(text: string) => Promise<void>>(
  async () => undefined,
);
vi.mock('../../../utils/clipboard', () => ({
  writeClipboardText: (...args: [string]) => writeClipboardMock(...args),
  warnClipboardWriteFailure: vi.fn(),
}));

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function makeSummary(
  overrides: Partial<ManagedStatusSummary> = {},
): ManagedStatusSummary {
  return {
    overallLevel: 'warning',
    tenantId: 'tenant-acme',
    actorId: 'alice',
    serverVersion: '0.30.6',
    contractGeneration: 2,
    capturedAt: 1_766_100_000_000,
    connectivity: {
      status: 'connected',
      activeSseStreams: 3,
      activeAcpStreams: 1,
      activeClientFilesBindings: 2,
      nearestClientFilesExpiryAt: 1_766_103_600_000,
    },
    quotas: {
      activeTurns: { used: 3, limit: 10 },
      activeRuntimes: { used: 2, limit: 4 },
      outputCaptureBytes: { used: 524_288, held: 1024, limit: 10_485_760 },
      extensionPackageBytes: { used: 204_800, limit: null },
      activeWorktrees: { used: 1, limit: 5 },
      rateLimitRejections1h: 2,
    },
    workspaces: [
      {
        workspaceId: 'ws-owner',
        displayName: 'Core Repo',
        role: 'OWNER',
        runtimeState: 'RECOVERY_BLOCKED',
        storageState: 'REGISTERED',
        isolationLevel: 'CONTAINER',
        logicalNodeName: 'pool-eu-a',
        activeSessions: 2,
        runningTurns: 1,
        queuedMessages: 1,
        lastHealthAt: 1_766_099_990_000,
        recoverySessionId: 'sess-rec',
        recoveryTurnId: 'turn-rec',
        canRecheckRecovery: true,
      },
      {
        workspaceId: 'ws-reader',
        displayName: 'Shared Docs',
        role: 'READER',
        runtimeState: 'RECOVERY_BLOCKED',
        storageState: 'REGISTERED',
        activeSessions: 1,
        runningTurns: 1,
        queuedMessages: 0,
        recoverySessionId: 'sess-doc',
        recoveryTurnId: 'turn-doc',
        canRecheckRecovery: true,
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
        pendingDeliveries: 1,
        failedDeliveries: 2,
        failedDeliveryIds: ['del-1', 'del-2'],
        canRetryDeliveries: true,
      },
      {
        channelId: 'ch-readonly',
        displayName: 'Read-only Feed',
        kind: 'email',
        workspaceId: 'ws-reader',
        role: 'READER',
        connected: true,
        state: 'degraded',
        pendingDeliveries: 0,
        failedDeliveries: 1,
      },
    ],
    schedulesSummary: {
      enabledCount: 4,
      blockedCount: 1,
      succeeded24h: 10,
      failed24h: 1,
      missed24h: 0,
      gateFailures24h: 1,
    },
    prWatchSummary: { activeBindings: 3 },
    attentionCounts: {
      pendingApprovals: 2,
      recoveryBlocked: 1,
      failedDeliveries: 3,
      quotaPressured: 0,
      scheduleGateFailures: 1,
    },
    ...overrides,
  };
}

function makeUsage(): ManagedStatusUsageResponse {
  return {
    range: 'today',
    capturedAt: 1_766_100_000_000,
    totals: {
      totalTokens: 15_000_000,
      inputTokens: 12_000_000,
      outputTokens: 3_000_000,
      cachedTokens: 6_000_000,
      requests: 100,
      sessions: 12,
    },
    cacheCoverage: {
      knownRequests: 60,
      totalRequests: 100,
      knownPromptTokens: 8_000_000,
      totalPromptTokens: 12_000_000,
      cacheReadRate: 0.75,
      cacheHitUnknown: false,
    },
    heatmap: [{ date: '2026-12-19', tokens: 15_000_000, cacheReadRate: 0.75 }],
    heatmapDays: 183,
    byModel: [
      {
        key: 'qwen3-coder',
        label: 'qwen3-coder',
        totalTokens: 9_000_000,
        requests: 60,
        share: 0.6,
        cacheReadRate: 0.75,
        cacheHitUnknown: false,
      },
      {
        key: 'legacy-unknown-model',
        label: 'legacy-unknown-model',
        totalTokens: 6_000_000,
        requests: 40,
        share: 0.4,
        cacheReadRate: null,
        cacheHitUnknown: true,
      },
    ],
    byWorkspace: [
      {
        key: 'ws-owner',
        label: 'Core Repo',
        totalTokens: 15_000_000,
        requests: 100,
        share: 1,
        cacheReadRate: 0.75,
      },
    ],
    bySource: [
      {
        key: 'child_agent',
        totalTokens: 4_000_000,
        requests: 25,
        share: 0.27,
        cacheReadRate: null,
        cacheHitUnknown: true,
      },
    ],
    dailySeries: [
      { date: '2026-12-18', tokens: 10_000_000, sessions: 8 },
      { date: '2026-12-19', tokens: 15_000_000, sessions: 12 },
    ],
  };
}

function makePerformance(): ManagedStatusPerformanceResponse {
  return {
    window: '1h',
    capturedAt: 1_766_100_000_000,
    kpis: {
      queueAndProvisionAvgMs: 2400,
      ttftAvgMs: 850,
      effectiveOutputTokPerSec: 64.5,
      retryRate: 0.042,
    },
    latencySeries: [
      {
        timestamp: 1_766_096_400_000,
        runtimeProvisionMs: 1200,
        claimWaitMs: 300,
        ttftMs: 700,
      },
      {
        timestamp: 1_766_100_000_000,
        runtimeProvisionMs: 1800,
        claimWaitMs: 400,
        ttftMs: 850,
      },
    ],
    failureBreakdown: {
      rateLimited429: 3,
      server5xx: 1,
      timeout: 0,
      transport: 2,
    },
    asyncWorkloadCounts: {
      activeSideQueries: 2,
      activeWorktrees: 1,
      activeOutputCaptures: 4,
    },
    primaryAttributionCode: 'runtime_provision',
  };
}

function makeSessions(): ManagedStatusSessionsResponse {
  return {
    items: [
      {
        sessionId: 'sess-op',
        title: 'Deploy API Fix',
        workspaceId: 'ws-owner',
        workspaceName: 'Core Repo',
        role: 'OPERATOR',
        isOwnSession: false,
        canMutate: true,
        phase: 'running',
        activeTurnId: 'turn-op-1',
        startedAt: 1_766_099_000_000,
        queuedCount: 2,
        queuePaused: false,
        pendingApprovalCount: 1,
        retryCount: 1,
        subSessionCount: 2,
        hasActiveTerminal: true,
      },
      {
        sessionId: 'sess-reader-other',
        title: 'Teammate Review',
        workspaceId: 'ws-reader',
        workspaceName: 'Shared Docs',
        role: 'READER',
        isOwnSession: false,
        canMutate: true, // Even if a buggy flag says true, client enforces READER cannot mutate others' session.
        phase: 'running',
        activeTurnId: 'turn-other-1',
        startedAt: 1_766_099_100_000,
        queuedCount: 1,
        queuePaused: false,
        pendingApprovalCount: 0,
        retryCount: 0,
        subSessionCount: 0,
        hasActiveTerminal: false,
      },
      {
        sessionId: 'sess-reader-own',
        title: 'My Reader Note',
        workspaceId: 'ws-reader',
        workspaceName: 'Shared Docs',
        role: 'READER',
        isOwnSession: true,
        canMutate: true,
        phase: 'running',
        activeTurnId: 'turn-own-1',
        startedAt: 1_766_099_200_000,
        queuedCount: 1,
        queuePaused: true,
        pendingApprovalCount: 0,
        retryCount: 0,
        subSessionCount: 0,
        hasActiveTerminal: false,
      },
    ],
  };
}

function makeIncidents(): ManagedStatusIncidentsResponse {
  return {
    items: [
      {
        incidentId: 'inc-1',
        kind: 'delivery_failed',
        workspaceId: 'ws-owner',
        workspaceName: 'Core Repo',
        sessionId: 'sess-op',
        errorCode: 'channel_webhook_502',
        remediationKey: 'retry_channel_delivery',
        requestId: 'req-abc-123',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        occurredAt: 1_766_099_500_000,
      },
    ],
  };
}

function createMockProvider(summaryOverride?: Partial<ManagedStatusSummary>): {
  provider: ManagedAgentProvider;
  status: {
    getSummary: ReturnType<typeof vi.fn>;
    queryUsage: ReturnType<typeof vi.fn>;
    queryPerformance: ReturnType<typeof vi.fn>;
    querySessions: ReturnType<typeof vi.fn>;
    queryIncidents: ReturnType<typeof vi.fn>;
    retryChannelDeliveries: ReturnType<typeof vi.fn>;
  };
  cancel: ReturnType<typeof vi.fn>;
  recheck: ReturnType<typeof vi.fn>;
  queueCommand: ReturnType<typeof vi.fn>;
} {
  const status = {
    getSummary: vi.fn(async () => makeSummary(summaryOverride)),
    queryUsage: vi.fn(async () => makeUsage()),
    queryPerformance: vi.fn(async () => makePerformance()),
    querySessions: vi.fn(async () => makeSessions()),
    queryIncidents: vi.fn(async () => makeIncidents()),
    retryChannelDeliveries: vi.fn(async () => ({
      acceptedCount: 2,
      skippedCount: 0,
      replayed: false,
    })),
  };
  const cancel = vi.fn(async (sessionId: string, turnId: string) => ({
    sessionId,
    turnId,
    operationId: `op-${turnId}`,
  }));
  const recheck = vi.fn(async () => ({ status: 'pending' }));
  const queueCommand = vi.fn(async () => ({ paused: true, messages: [] }));

  const provider = {
    storageKey: 'test-managed',
    canCancel: true,
    status: status as unknown as ManagedStatusProvider,
    cancel,
    recovery: {
      query: vi.fn(),
      recheck,
    },
    userMessages: {
      query: vi.fn(),
      command: queueCommand,
    },
  } as unknown as ManagedAgentProvider;

  return { provider, status, cancel, recheck, queueCommand };
}

async function mount(node: React.ReactNode, language: WebShellLanguage = 'en') {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <WebShellPortalRootContext.Provider value={host}>
        <I18nProvider language={language}>{node}</I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  host = null;
  root = null;
  writeClipboardMock.mockClear();
});

describe('ManagedStatusDialog', () => {
  it('localizes workspace and session role pills in non-English locales', async () => {
    const { provider } = createMockProvider();
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
      'zh-CN',
    );

    const ownerRow = host!.querySelector(
      '[data-managed-status-workspace="ws-owner"]',
    )!;
    expect(ownerRow.textContent).toContain('所有者');
    expect(ownerRow.textContent).not.toContain('OWNER');

    const diagTab = host!.querySelector<HTMLButtonElement>(
      '[data-managed-status-tab="diagnostics"]',
    )!;
    await act(async () => diagTab.click());
    const sessionRow = host!.querySelector(
      '[data-managed-status-session="sess-op"]',
    )!;
    expect(sessionRow.textContent).toContain('操作员');
    expect(sessionRow.textContent).not.toContain('OPERATOR');
  });

  it('renders Overview with role-gated recovery recheck, channel retry, and honest unlimited quotas', async () => {
    const { provider, status, recheck } = createMockProvider();
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );

    expect(host!.textContent).toContain('tenant-acme');
    expect(host!.textContent).toContain('Unlimited');
    expect(host!.textContent).toContain('Core Repo');
    expect(host!.textContent).toContain('Shared Docs');

    // OWNER workspace has Recheck recovery button; READER workspace does NOT.
    const ownerRow = host!.querySelector(
      '[data-managed-status-workspace="ws-owner"]',
    )!;
    const readerRow = host!.querySelector(
      '[data-managed-status-workspace="ws-reader"]',
    )!;
    const recheckBtn = Array.from(ownerRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Recheck recovery',
    );
    expect(recheckBtn).toBeDefined();
    expect(
      Array.from(readerRow.querySelectorAll('button')).find(
        (b) => b.textContent === 'Recheck recovery',
      ),
    ).toBeUndefined();

    await act(async () => recheckBtn!.click());
    expect(recheck).toHaveBeenCalledWith('sess-rec', 'turn-rec', {
      clientId: 'client-1',
    });

    // OPERATOR channel has Retry failed button; READER channel does NOT.
    const ghRow = host!.querySelector('[data-managed-status-channel="ch-gh"]')!;
    const roRow = host!.querySelector(
      '[data-managed-status-channel="ch-readonly"]',
    )!;
    const retryBtn = Array.from(ghRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Retry failed',
    );
    expect(retryBtn).toBeDefined();
    expect(
      Array.from(roRow.querySelectorAll('button')).find(
        (b) => b.textContent === 'Retry failed',
      ),
    ).toBeUndefined();

    await act(async () => retryBtn!.click());
    expect(status.retryChannelDeliveries).toHaveBeenCalledWith(
      { channelId: 'ch-gh', deliveryIds: ['del-1', 'del-2'] },
      expect.objectContaining({
        clientId: 'client-1',
        idempotencyKey: expect.any(String),
      }),
    );
  });

  it('reuses the same idempotency key and target payload after an uncertain retry failure', async () => {
    const { provider, status } = createMockProvider();
    status.retryChannelDeliveries.mockRejectedValueOnce(
      new Error('request timed out'),
    );
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );

    const clickRetry = async () => {
      const row = host!.querySelector('[data-managed-status-channel="ch-gh"]')!;
      const btn = Array.from(row.querySelectorAll('button')).find(
        (b) => b.textContent === 'Retry failed',
      );
      await act(async () => btn!.click());
    };

    await clickRetry();
    await clickRetry();
    expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(2);
    const firstRequest = status.retryChannelDeliveries.mock.calls[0]![0];
    const firstOptions = status.retryChannelDeliveries.mock.calls[0]![1];
    const secondRequest = status.retryChannelDeliveries.mock.calls[1]![0];
    const secondOptions = status.retryChannelDeliveries.mock.calls[1]![1];
    expect(secondRequest).toEqual(firstRequest);
    expect(secondOptions.idempotencyKey).toBe(firstOptions.idempotencyKey);

    await clickRetry();
    expect(status.retryChannelDeliveries).toHaveBeenCalledTimes(3);
    const thirdOptions = status.retryChannelDeliveries.mock.calls[2]![1];
    expect(thirdOptions.idempotencyKey).not.toBe(firstOptions.idempotencyKey);
  });

  it('switches to Usage tab with honest cache-unknown reporting, dimension switcher, and CSV safety', async () => {
    const { provider } = createMockProvider();
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );

    const usageTab = host!.querySelector<HTMLButtonElement>(
      '[data-managed-status-tab="usage"]',
    )!;
    await act(async () => usageTab.click());

    expect(host!.textContent).toContain('qwen3-coder');
    expect(host!.textContent).toContain('legacy-unknown-model');
    // Managed usage rollups do not track session counts; sessions metrics stay hidden.
    const sessionStatLabels = Array.from(
      host!.querySelectorAll('[role="dialog"] div, [role="dialog"] span'),
    ).filter((el) => el.textContent?.trim() === 'Sessions');
    expect(sessionStatLabels).toHaveLength(0);
    expect(host!.textContent).toContain('Cache: unavailable');
    expect(
      host!.querySelector('[data-managed-usage-cache-notice]')?.textContent,
    ).toContain('60 of 100');

    // Switch dimension to By Source and verify localized source label.
    const bySource = Array.from(host!.querySelectorAll('button')).find(
      (b) => b.textContent === 'By Source',
    )!;
    await act(async () => bySource.click());
    expect(host!.textContent).toContain('Child agents');

    // Formula injection escaping + unavailable rate honesty in CSV builder.
    const csv = buildManagedUsageCsv({
      ...makeUsage(),
      byModel: [
        {
          key: '=CMD()',
          label: '+Injected',
          totalTokens: 100,
          requests: 1,
          share: 1,
          cacheReadRate: null,
          cacheHitUnknown: true,
        },
      ],
    });
    expect(csv).toContain("'=CMD()");
    expect(csv).toContain("'+Injected");
    expect(csv).toContain('unavailable');
  });

  it('passes unknown heatmap cache rates through as unavailable instead of 0%', async () => {
    const { provider, status } = createMockProvider();
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    status.queryUsage.mockResolvedValue({
      ...makeUsage(),
      heatmap: [{ date: todayKey, tokens: 15_000_000, cacheReadRate: null }],
    });
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );
    await act(async () =>
      host!
        .querySelector<HTMLButtonElement>('[data-managed-status-tab="usage"]')!
        .click(),
    );
    const cell = host!.querySelector(`[data-date="${todayKey}"]`);
    expect(cell).not.toBeNull();
    expect(cell!.getAttribute('data-cache')).toBeNull();
    await act(async () => {
      cell!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(host!.textContent).toContain('Cache: —');
    expect(host!.textContent).not.toContain('Cache: 0%');
  });

  it('renders Performance tab with 4 KPI cards, inline SVG breakdown chart, and attribution', async () => {
    const { provider, status } = createMockProvider();
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );

    await act(async () =>
      host!
        .querySelector<HTMLButtonElement>(
          '[data-managed-status-tab="performance"]',
        )!
        .click(),
    );

    const kpis = host!.querySelector('[data-managed-perf-kpis]')!;
    expect(kpis.textContent).toContain('2.4s');
    expect(kpis.textContent).toContain('850ms');
    expect(kpis.textContent).toContain('64.5 tok/s');
    expect(kpis.textContent).toContain('4.2%');
    expect(host!.querySelector('svg[role="img"]')).not.toBeNull();
    expect(host!.textContent).toContain(
      'Dominated by runtime provisioning / cold start',
    );

    const btn24h = Array.from(host!.querySelectorAll('button')).find(
      (b) => b.textContent === '24H',
    )!;
    await act(async () => btn24h.click());
    expect(status.queryPerformance).toHaveBeenLastCalledWith(
      { window: '24h' },
      expect.anything(),
    );
  });

  it('localizes adapter-synthesized performance attribution codes', async () => {
    const { provider, status } = createMockProvider();
    status.queryPerformance.mockResolvedValue({
      ...makePerformance(),
      primaryAttributionCode: 'upstream_rate_limited',
    });
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );

    await act(async () =>
      host!
        .querySelector<HTMLButtonElement>(
          '[data-managed-status-tab="performance"]',
        )!
        .click(),
    );

    expect(host!.textContent).toContain(
      'Dominated by upstream rate limiting (HTTP 429)',
    );
    expect(host!.textContent).not.toContain('upstream_rate_limited');
  });

  it('enforces RBAC, inline two-step cancel confirmation, batch cancel, and queue controls in Diagnostics tab', async () => {
    const { provider, cancel, queueCommand } = createMockProvider();
    const onSelectSession = vi.fn();
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
        onSelectSession={onSelectSession}
      />,
    );

    await act(async () =>
      host!
        .querySelector<HTMLButtonElement>(
          '[data-managed-status-tab="diagnostics"]',
        )!
        .click(),
    );

    // READER on teammate's session cannot cancel or pause queue.
    const otherRow = host!.querySelector(
      '[data-managed-status-session="sess-reader-other"]',
    )!;
    expect(otherRow.textContent).toContain('Read-only role');
    expect(otherRow.querySelector('input[type="checkbox"]')).toBeNull();
    expect(
      Array.from(otherRow.querySelectorAll('button')).find(
        (b) => b.textContent === 'Cancel turn',
      ),
    ).toBeUndefined();

    // OPERATOR session has inline two-step Cancel confirmation and Pause queue.
    const opRow = host!.querySelector(
      '[data-managed-status-session="sess-op"]',
    )!;
    const cancelTrigger = Array.from(opRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Cancel turn',
    )!;
    await act(async () => cancelTrigger.click());
    expect(cancel).not.toHaveBeenCalled();

    const confirmBtn = Array.from(
      opRow.querySelectorAll('[data-session-cancel-confirm] button'),
    ).find((b) => b.textContent === 'Confirm')!;
    await act(async () => confirmBtn.click());
    expect(cancel).toHaveBeenCalledWith(
      'sess-op',
      'turn-op-1',
      expect.objectContaining({
        clientId: 'client-1',
        idempotencyKey: expect.any(String),
      }),
    );

    // READER workspace sessions are read-only even when the caller owns them.
    const ownRow = host!.querySelector(
      '[data-managed-status-session="sess-reader-own"]',
    )!;
    expect(ownRow.textContent).toContain('Read-only role');
    expect(ownRow.querySelector('input[type="checkbox"]')).toBeNull();
    for (const label of ['Resume queue', 'Pause queue', 'Cancel turn']) {
      expect(
        Array.from(ownRow.querySelectorAll('button')).find(
          (b) => b.textContent === label,
        ),
      ).toBeUndefined();
    }
    expect(queueCommand).not.toHaveBeenCalled();

    // Batch cancel selects the only eligible session and requires inline confirmation.
    cancel.mockClear();
    const checkboxes = Array.from(
      host!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    expect(checkboxes).toHaveLength(1);
    await act(async () => {
      checkboxes[0]!.click();
    });
    const batchBtn = Array.from(host!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Cancel selected (1)'),
    )!;
    await act(async () => batchBtn.click());
    expect(cancel).not.toHaveBeenCalled();

    const batchConfirm = Array.from(
      host!.querySelectorAll('[data-batch-cancel-confirm] button'),
    ).find((b) => b.textContent === 'Confirm')!;
    await act(async () => batchConfirm.click());
    expect(cancel).toHaveBeenCalledTimes(1);

    // Controlled incident feed displays errorCode + requestId + traceparent.
    const incident = host!.querySelector('[data-managed-status-incident]')!;
    expect(incident.textContent).toContain('channel_webhook_502');
    expect(incident.textContent).toContain('req-abc-123');
  });

  it('guards the batch cancel confirmation against double submit while pending', async () => {
    const { provider, cancel } = createMockProvider();
    let releaseCancel!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    cancel.mockImplementation(async (sessionId: string, turnId: string) => {
      await pending;
      return { sessionId, turnId, operationId: `op-${turnId}` };
    });
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );
    await act(async () =>
      host!
        .querySelector<HTMLButtonElement>(
          '[data-managed-status-tab="diagnostics"]',
        )!
        .click(),
    );
    const checkbox = host!.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )!;
    await act(async () => checkbox.click());
    const batchBtn = Array.from(host!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Cancel selected (1)'),
    )!;
    await act(async () => batchBtn.click());
    const confirm = Array.from(
      host!.querySelectorAll<HTMLButtonElement>(
        '[data-batch-cancel-confirm] button',
      ),
    ).find((b) => b.textContent === 'Confirm')!;
    await act(async () => confirm.click());
    expect(confirm.disabled).toBe(true);
    await act(async () => confirm.click());
    expect(cancel).toHaveBeenCalledTimes(1);
    await act(async () => {
      releaseCancel();
      await pending;
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('moves DOM focus with tab arrow keys and ignores modified key combos', async () => {
    const { provider } = createMockProvider();
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );
    const overview = host!.querySelector<HTMLButtonElement>(
      '[data-managed-status-tab="overview"]',
    )!;
    const usage = host!.querySelector<HTMLButtonElement>(
      '[data-managed-status-tab="usage"]',
    )!;
    overview.focus();
    expect(document.activeElement).toBe(overview);
    await act(async () => {
      overview.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(usage);
    expect(usage.getAttribute('aria-selected')).toBe('true');
    expect(usage.getAttribute('tabindex')).toBe('0');
    expect(overview.getAttribute('tabindex')).toBe('-1');

    await act(async () => {
      usage.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowLeft',
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(usage);
    expect(usage.getAttribute('aria-selected')).toBe('true');
  });

  it('invalidates pending single and batch cancel confirmations when the active turn changes', async () => {
    const { provider, status, cancel } = createMockProvider();
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );
    await act(async () =>
      host!
        .querySelector<HTMLButtonElement>(
          '[data-managed-status-tab="diagnostics"]',
        )!
        .click(),
    );

    const refreshDiagnostics = async () => {
      const refreshButtons = Array.from(
        host!.querySelectorAll<HTMLButtonElement>('button'),
      ).filter((b) => b.textContent === 'Refresh');
      await act(async () => refreshButtons.at(-1)!.click());
    };

    const opRow = host!.querySelector(
      '[data-managed-status-session="sess-op"]',
    )!;
    const cancelTrigger = Array.from(opRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Cancel turn',
    )!;
    await act(async () => cancelTrigger.click());
    expect(opRow.querySelector('[data-session-cancel-confirm]')).not.toBeNull();

    const changedSingle = makeSessions();
    changedSingle.items[0]!.activeTurnId = 'turn-op-2';
    status.querySessions.mockResolvedValue(changedSingle);
    await refreshDiagnostics();

    expect(host!.querySelector('[data-session-cancel-confirm]')).toBeNull();
    expect(cancel).not.toHaveBeenCalled();

    const changedBatch = makeSessions();
    status.querySessions.mockResolvedValue(changedBatch);
    await refreshDiagnostics();
    const refreshedRow = host!.querySelector(
      '[data-managed-status-session="sess-op"]',
    )!;
    const checkbox = refreshedRow.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )!;
    await act(async () => checkbox.click());
    const batchBtn = Array.from(host!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Cancel selected (1)'),
    )!;
    await act(async () => batchBtn.click());
    expect(host!.querySelector('[data-batch-cancel-confirm]')).not.toBeNull();

    const changedAgain = makeSessions();
    changedAgain.items[0]!.activeTurnId = 'turn-op-3';
    status.querySessions.mockResolvedValue(changedAgain);
    await refreshDiagnostics();

    expect(host!.querySelector('[data-batch-cancel-confirm]')).toBeNull();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('produces a strictly sanitized Support Bundle with zero physical topology fields', async () => {
    // Inject forbidden physical fields onto raw payload to verify whitelist stripping.
    const poisonedSummary = {
      ...makeSummary(),
      pid: 99123,
      bootId: 'boot-secret',
      runtime_endpoint: 'http://10.0.0.5:9090',
      workspaces: [
        {
          ...makeSummary().workspaces[0]!,
          hostPath: '/var/lib/qwen/secret',
          bindingId: 'bind-internal-99',
        },
      ],
    } as unknown as ManagedStatusSummary;

    const bundle = buildSanitizedSupportBundle({
      summary: poisonedSummary,
      incidents: [
        {
          ...makeIncidents().items[0]!,
          stackTrace: 'java.lang.RuntimeException at secret',
        } as unknown as ManagedStatusIncidentsResponse['items'][number],
      ],
    });
    const raw = JSON.stringify(bundle);
    expect(raw).not.toContain('99123');
    expect(raw).not.toContain('boot-secret');
    expect(raw).not.toContain('10.0.0.5');
    expect(raw).not.toContain('/var/lib/qwen/secret');
    expect(raw).not.toContain('bind-internal-99');
    expect(raw).not.toContain('RuntimeException');
    expect(bundle.tenantId).toBe('tenant-acme');

    const { provider } = createMockProvider();
    await mount(
      <ManagedStatusDialog
        open
        onOpenChange={vi.fn()}
        provider={provider}
        clientId="client-1"
      />,
    );
    const previewBtn = Array.from(host!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Support Bundle',
    )!;
    await act(async () => previewBtn.click());
    expect(host!.querySelector('[data-managed-support-bundle]')).not.toBeNull();

    const copyBtn = Array.from(host!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Copy Support Bundle',
    )!;
    await act(async () => copyBtn.click());
    expect(writeClipboardMock).toHaveBeenCalledTimes(1);
    expect(writeClipboardMock.mock.calls[0]![0]).toContain(
      'qwen-managed-status-support-bundle/v1',
    );
  });

  it.each([
    ['en', 'Service Status', 'Overview'],
    ['zh-CN', '运行状态', '概览'],
    ['zh-TW', '運行狀態', '概覽'],
    ['ru', 'Состояние сервиса', 'Обзор'],
    ['ar', 'حالة الخدمة', 'نظرة عامة'],
  ] as const)(
    'localizes dialog header and tabs in %s',
    async (language, title, overview) => {
      const { provider } = createMockProvider();
      await mount(
        <ManagedStatusDialog
          open
          onOpenChange={vi.fn()}
          provider={provider}
          clientId="client-1"
        />,
        language,
      );
      expect(host!.textContent).toContain(title);
      expect(host!.textContent).toContain(overview);
    },
  );
});

describe('useManagedStatusLauncher sidebar entry and abnormal alert bar', () => {
  it('hides entry when provider.status is undefined', async () => {
    const provider = {
      storageKey: 'no-status',
      canCancel: true,
    } as unknown as ManagedAgentProvider;

    function Harness() {
      const slot = useManagedStatusLauncher({
        enabled: true,
        provider,
        clientId: 'c1',
      });
      return <div data-has-slot={slot ? 'yes' : 'no'}>{slot?.footer}</div>;
    }

    await mount(<Harness />);
    expect(host!.querySelector('[data-has-slot="no"]')).not.toBeNull();
    expect(host!.querySelector('[data-managed-status-trigger]')).toBeNull();
  });

  it('shows compact trigger without alert bar when healthy, and clickable single-line alert bar jumping directly to diagnostics when pending approvals exist', async () => {
    const healthy = createMockProvider({
      overallLevel: 'ok',
      workspaces: [],
      channels: [],
      quotas: {
        activeTurns: { used: 1, limit: 10 },
        activeRuntimes: { used: 1, limit: 4 },
        outputCaptureBytes: { used: 0, limit: 1000 },
        extensionPackageBytes: { used: 0, limit: null },
        activeWorktrees: { used: 0, limit: 5 },
        rateLimitRejections1h: 0,
      },
      schedulesSummary: {
        enabledCount: 1,
        blockedCount: 0,
        succeeded24h: 1,
        failed24h: 0,
        missed24h: 0,
        gateFailures24h: 0,
      },
      attentionCounts: {
        pendingApprovals: 0,
        recoveryBlocked: 0,
        failedDeliveries: 0,
        quotaPressured: 0,
        scheduleGateFailures: 0,
      },
    });

    function Harness({ provider }: { provider: ManagedAgentProvider }) {
      const slot = useManagedStatusLauncher({
        enabled: true,
        provider,
        clientId: 'c1',
      });
      return (
        <div>
          {slot?.footer}
          {slot?.dialog}
        </div>
      );
    }

    await mount(<Harness provider={healthy.provider} />);
    expect(host!.querySelector('[data-managed-status-trigger]')).not.toBeNull();
    expect(host!.querySelector('[data-managed-status-alert-bar]')).toBeNull();

    // Switch to abnormal with pending approvals -> alert bar jumps directly to diagnostics tab.
    const abnormal = createMockProvider({
      overallLevel: 'warning',
      workspaces: [],
      channels: [],
      quotas: {
        activeTurns: { used: 2, limit: 10 },
        activeRuntimes: { used: 1, limit: 4 },
        outputCaptureBytes: { used: 0, limit: 1000 },
        extensionPackageBytes: { used: 0, limit: null },
        activeWorktrees: { used: 0, limit: 5 },
        rateLimitRejections1h: 0,
      },
      schedulesSummary: {
        enabledCount: 1,
        blockedCount: 0,
        succeeded24h: 1,
        failed24h: 0,
        missed24h: 0,
        gateFailures24h: 0,
      },
      attentionCounts: {
        pendingApprovals: 2,
        recoveryBlocked: 0,
        failedDeliveries: 0,
        quotaPressured: 0,
        scheduleGateFailures: 0,
      },
    });
    await act(async () => {
      root!.render(
        <WebShellPortalRootContext.Provider value={host}>
          <I18nProvider language="en">
            <Harness provider={abnormal.provider} />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    const alertBar = host!.querySelector<HTMLButtonElement>(
      '[data-managed-status-alert-bar="diagnostics"]',
    )!;
    expect(alertBar).not.toBeNull();
    await act(async () => alertBar.click());

    const diagTab = host!.querySelector(
      '[data-managed-status-tab="diagnostics"]',
    );
    expect(diagTab?.getAttribute('aria-selected')).toBe('true');
  });
});
