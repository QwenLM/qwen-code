// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../../i18n';
import { DaemonAvailabilityContext } from '../../../daemon/availability-context.js';
import { makeDaemonStatusReport } from '../daemon-status-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const {
  summaryReload,
  fullReload,
  cancelMock,
  closeSessionMock,
  restartWorkspaceChannelByCwd,
  workspaceByCwdMock,
  invalidateWorkspaceMock,
  workspaceClient,
  stateRef,
} = vi.hoisted(() => {
  const summaryReload = vi.fn(async () => undefined);
  const fullReload = vi.fn(async () => undefined);
  const cancelMock = vi.fn(async () => undefined);
  const closeSessionMock = vi.fn(async () => undefined);
  const restartWorkspaceChannelByCwd = new Map<
    string,
    ReturnType<typeof vi.fn>
  >();
  const workspaceByCwdMock = vi.fn((cwd: string) => {
    let restart = restartWorkspaceChannelByCwd.get(cwd);
    if (!restart) {
      restart = vi.fn(async () => ({ restarted: true }));
      restartWorkspaceChannelByCwd.set(cwd, restart);
    }
    return {
      restartWorkspaceChannel: restart,
      workspaceChannels: vi.fn(async () => ({
        revision: 'rev-1',
        instances: {},
      })),
    };
  });
  const invalidateWorkspaceMock = vi.fn();
  const stateRef: {
    summaryReport: unknown;
    fullReport: unknown;
    baseUrl: string;
  } = {
    summaryReport: null,
    fullReport: null,
    baseUrl: 'http://localhost:4170',
  };
  const workspaceClient = {
    cancel: cancelMock,
    closeSession: closeSessionMock,
    capabilities: vi.fn(async () => ({ sessionCloseRequireIdle: true })),
    daemonStatus: vi.fn(async () => stateRef.fullReport),
    workspaceByCwd: workspaceByCwdMock,
  };
  return {
    summaryReload,
    fullReload,
    cancelMock,
    closeSessionMock,
    restartWorkspaceChannelByCwd,
    workspaceByCwdMock,
    invalidateWorkspaceMock,
    workspaceClient,
    stateRef,
  };
});

vi.mock('../../../session-catalog/session-catalog-store.js', () => ({
  getSessionCatalogStore: () => ({
    invalidateWorkspace: invalidateWorkspaceMock,
  }),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: stateRef.baseUrl,
    status: 'connected' as const,
    client: workspaceClient,
  }),
  useWorkspaceActions: () => ({
    loadUsageDashboard: vi.fn(async () => undefined),
  }),
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
  useStatusReport: (options: { detail?: string } = {}) =>
    options.detail === 'full'
      ? {
          report: stateRef.fullReport,
          data: stateRef.fullReport,
          loading: false,
          error: undefined,
          reload: fullReload,
        }
      : {
          report: stateRef.summaryReport,
          data: stateRef.summaryReport,
          loading: false,
          error: undefined,
          reload: summaryReload,
        },
}));

vi.mock('../../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

const { DaemonStatusDialog } = await import('../DaemonStatusDialog');

let container: HTMLDivElement;
let root: Root;

function buildReports() {
  const now = Date.now();
  const base = makeDaemonStatusReport({
    generatedAt: new Date(now).toISOString(),
    status: 'warning',
    issues: [
      {
        code: 'channel_restore_failed',
        severity: 'warning',
        message:
          'serve.channels for workspace /work/secondary were not restored: github (403 rate limit).',
      },
      {
        code: 'channel_worker_exited',
        severity: 'error',
        section: 'runtime.channelWorkers',
        message:
          'Channel worker for workspace /work/secondary is exited (code=1).',
      },
    ],
    runtime: {
      ...makeDaemonStatusReport().runtime,
      channelWorkers: [
        {
          workspaceId: 'ws-primary',
          workspaceCwd: '/work/primary',
          primary: true,
          enabled: true,
          state: 'running',
          channels: ['slack'],
          requestedChannels: ['slack'],
        },
        {
          workspaceId: 'ws-secondary',
          workspaceCwd: '/work/secondary',
          primary: false,
          enabled: true,
          state: 'exited',
          channels: [],
          requestedChannels: ['github'],
          error: 'rate limit exceeded',
        },
      ],
    },
  });

  const full = {
    ...base,
    detail: 'full',
    full: {
      sessions: [
        {
          sessionId: 'sess-running',
          workspaceCwd: '/work/secondary',
          createdAt: new Date(now - 8 * 60 * 60 * 1000).toISOString(),
          displayName: 'Heavy PR batch',
          clientCount: 1,
          subscriberCount: 1,
          attachCount: 1,
          pendingPromptCount: 3,
          pendingPermissionCount: 1,
          hasActivePrompt: true,
          lastEventId: 900,
          eventRingCount: 500,
          eventRingBytes: 120_000,
          eventRingEvictedEvents: 17,
          lastSeenAt: now - 10_000,
        },
        {
          sessionId: 'sess-idle-secondary',
          workspaceCwd: '/work/secondary',
          createdAt: new Date(now - 4 * 60 * 60 * 1000).toISOString(),
          displayName: 'Idle review session',
          clientCount: 0,
          subscriberCount: 0,
          attachCount: 0,
          pendingPromptCount: 0,
          pendingPermissionCount: 0,
          hasActivePrompt: false,
          lastEventId: 42,
          lastSeenAt: now - 3 * 60 * 60 * 1000,
        },
        {
          sessionId: 'sess-current',
          workspaceCwd: '/work/primary',
          createdAt: new Date(now - 15 * 60 * 1000).toISOString(),
          displayName: 'Current active tab',
          clientCount: 1,
          subscriberCount: 1,
          attachCount: 1,
          pendingPromptCount: 0,
          pendingPermissionCount: 0,
          hasActivePrompt: false,
          lastEventId: 12,
          lastSeenAt: now - 5_000,
        },
      ],
      acpConnections: [{ connectionId: 'conn-1' }],
      workspace: {},
      auth: {
        supportedDeviceFlowProviders: ['qwen'],
        pendingDeviceFlowCount: 0,
      },
    },
  };

  return { summary: base, full };
}

function mount(
  opts: {
    language?: 'en' | 'zh-CN';
    initialTab?: 'overview' | 'diagnostics';
    onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
    currentSessionId?: string;
    strictMode?: boolean;
  } = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const tree = (
    <DaemonAvailabilityContext.Provider value="available">
      <I18nProvider language={opts.language ?? 'en'}>
        <DaemonStatusDialog
          initialTab={opts.initialTab ?? 'overview'}
          onOpenSession={opts.onOpenSession}
          currentSessionId={opts.currentSessionId}
        />
      </I18nProvider>
    </DaemonAvailabilityContext.Provider>
  );
  act(() => {
    root.render(opts.strictMode ? <StrictMode>{tree}</StrictMode> : tree);
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  const reports = buildReports();
  stateRef.summaryReport = reports.summary;
  stateRef.fullReport = reports.full;
  stateRef.baseUrl = 'http://localhost:4170';
  restartWorkspaceChannelByCwd.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('DaemonStatusDialog operational controls', () => {
  it('filters Diagnostics sessions, highlights risks, jumps with workspaceCwd, and enforces current-session guard', () => {
    const onOpenSession = vi.fn();
    mount({
      initialTab: 'diagnostics',
      onOpenSession,
      currentSessionId: 'sess-current',
    });

    expect(
      container.querySelector('[data-testid="diagnostics-session-filter-all"]')
        ?.textContent,
    ).toContain('3');
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-filter-running"]',
      )?.textContent,
    ).toContain('1');
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-filter-evicted"]',
      )?.textContent,
    ).toContain('1');
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-filter-releasable"]',
      )?.textContent,
    ).toContain('1');

    const runningRow = container.querySelector(
      '[data-testid="diagnostics-session-row-sess-running"]',
    )!;
    expect(runningRow.textContent).toContain('Evicted 17');
    expect(runningRow.textContent).toContain('Queued 3');
    expect(runningRow.textContent).toContain('Long-held');

    // Click session title to jump with owning workspaceCwd.
    const jumpBtn = runningRow.querySelector<HTMLButtonElement>(
      'button[aria-label="Open session Heavy PR batch"]',
    )!;
    act(() => jumpBtn.click());
    expect(onOpenSession).toHaveBeenCalledWith(
      'sess-running',
      '/work/secondary',
    );

    // Current tab's Release button must be disabled.
    const currentRow = container.querySelector(
      '[data-testid="diagnostics-session-row-sess-current"]',
    )!;
    expect(currentRow.textContent).toContain('Current tab');
    const currentReleaseBtn = Array.from(
      currentRow.querySelectorAll('button'),
    ).find((b) => b.textContent === 'Release');
    expect(currentReleaseBtn?.disabled).toBe(true);

    // Filter to releasable only -> shows only sess-idle-secondary.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="diagnostics-session-filter-releasable"]',
        )!
        .click();
    });
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-row-sess-idle-secondary"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-row-sess-running"]',
      ),
    ).toBeNull();
  });

  it('cancels a running turn and releases an idle secondary session with workspace-scoped catalog invalidation', async () => {
    mount({
      initialTab: 'diagnostics',
      currentSessionId: 'sess-current',
    });

    // Cancel running session via inline confirm.
    const runningRow = container.querySelector(
      '[data-testid="diagnostics-session-row-sess-running"]',
    )!;
    const stopBtn = Array.from(runningRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Stop turn',
    )!;
    act(() => stopBtn.click());

    const confirmCancelBtn = Array.from(
      runningRow.querySelectorAll('button'),
    ).find((b) => b.textContent === 'Confirm stop')!;
    await act(async () => {
      confirmCancelBtn.click();
    });
    await flush();

    expect(cancelMock).toHaveBeenCalledWith('sess-running', undefined, {
      cancelReason: 'user',
    });
    expect(runningRow.textContent).toContain('Turn cancellation requested.');
    expect(fullReload).toHaveBeenCalled();

    // Release idle secondary session -> invalidates ONLY /work/secondary, not /work/primary.
    const idleRow = container.querySelector(
      '[data-testid="diagnostics-session-row-sess-idle-secondary"]',
    )!;
    const releaseBtn = Array.from(idleRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Release',
    )!;
    act(() => releaseBtn.click());

    const confirmReleaseBtn = Array.from(
      idleRow.querySelectorAll('button'),
    ).find((b) => b.textContent === 'Confirm release')!;
    await act(async () => {
      confirmReleaseBtn.click();
    });
    await flush();

    expect(closeSessionMock).toHaveBeenCalledWith(
      'sess-idle-secondary',
      undefined,
      { requireIdle: true },
    );
    expect(invalidateWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(invalidateWorkspaceMock).toHaveBeenCalledWith('/work/secondary');
    expect(idleRow.textContent).toContain('Session unloaded from memory.');
  });

  it('retries channel_restore_failed on the exact secondary workspace and surfaces failure alerts on error', async () => {
    mount({ initialTab: 'overview' });

    const issueRecovery = container.querySelector(
      '[data-testid="channel-recovery-issue:channel_restore_failed:/work/secondary"]',
    )!;
    const retryBtn = issueRecovery.querySelector('button')!;
    await act(async () => {
      retryBtn.click();
    });
    await flush();

    expect(workspaceByCwdMock).toHaveBeenCalledWith('/work/secondary');
    expect(workspaceByCwdMock).not.toHaveBeenCalledWith('/work/primary');
    expect(
      restartWorkspaceChannelByCwd.get('/work/secondary'),
    ).toHaveBeenCalledWith('github');
    expect(issueRecovery.textContent).toContain('Restarted: github');
    expect(summaryReload).toHaveBeenCalled();

    // Now simulate failure on ChannelWorkersCard retry for /work/secondary.
    restartWorkspaceChannelByCwd
      .get('/work/secondary')!
      .mockRejectedValueOnce(new Error('403 API quota exhausted'));

    const workerRecovery = container.querySelector(
      '[data-testid="channel-recovery-worker:/work/secondary"]',
    )!;
    await act(async () => {
      workerRecovery.querySelector('button')!.click();
    });
    await flush();

    expect(workerRecovery.textContent).toContain(
      'Channel restart failed: github: 403 API quota exhausted',
    );
  });

  it('renders localized zh-CN Diagnostics controls and channel recovery labels', () => {
    mount({
      language: 'zh-CN',
      initialTab: 'overview',
      onOpenSession: vi.fn(),
      currentSessionId: 'sess-current',
    });
    expect(container.textContent).toContain('重试频道');
    expect(container.textContent).toContain('重启频道');

    // Switch to Diagnostics tab.
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    act(() => tabs[tabs.length - 1]!.click());

    expect(container.textContent).toContain('空闲可释放');
    expect(container.textContent).toContain('已驱逐 17');
    expect(container.textContent).toContain('中止回合');
    expect(container.textContent).toContain('释放加载态');
  });

  it('dismisses a stale inline release confirmation if the session becomes active before confirmation', () => {
    mount({
      initialTab: 'diagnostics',
      currentSessionId: 'sess-current',
    });

    const idleRow = container.querySelector(
      '[data-testid="diagnostics-session-row-sess-idle-secondary"]',
    )!;
    const releaseBtn = Array.from(idleRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Release',
    )!;
    act(() => releaseBtn.click());
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-confirm-sess-idle-secondary"]',
      ),
    ).not.toBeNull();

    // Simulate a poll update where sess-idle-secondary starts running a prompt.
    const nextReports = buildReports();
    const flipped = nextReports.full.full.sessions.find(
      (s) => s.sessionId === 'sess-idle-secondary',
    )!;
    flipped.hasActivePrompt = true;
    flipped.pendingPromptCount = 1;
    stateRef.fullReport = nextReports.full;

    act(() => {
      root.render(
        <DaemonAvailabilityContext.Provider value="available">
          <I18nProvider language="en">
            <DaemonStatusDialog
              initialTab="diagnostics"
              currentSessionId="sess-current"
            />
          </I18nProvider>
        </DaemonAvailabilityContext.Provider>,
      );
    });

    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-confirm-sess-idle-secondary"]',
      ),
    ).toBeNull();

    // Returning to idle must not resurrect the cleared confirmation.
    stateRef.fullReport = buildReports().full;
    act(() => {
      root.render(
        <DaemonAvailabilityContext.Provider value="available">
          <I18nProvider language="en">
            <DaemonStatusDialog
              initialTab="diagnostics"
              currentSessionId="sess-current"
            />
          </I18nProvider>
        </DaemonAvailabilityContext.Provider>,
      );
    });
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-confirm-sess-idle-secondary"]',
      ),
    ).toBeNull();
  });

  it('clears a cancellation confirmation when the turn stops and does not rearm it when it resumes', () => {
    mount({
      initialTab: 'diagnostics',
      currentSessionId: 'sess-current',
    });

    const runningRow = container.querySelector(
      '[data-testid="diagnostics-session-row-sess-running"]',
    )!;
    act(() => {
      Array.from(runningRow.querySelectorAll('button'))
        .find((b) => b.textContent === 'Stop turn')!
        .click();
    });
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-confirm-sess-running"]',
      ),
    ).not.toBeNull();

    const idleReport = buildReports();
    const idleSession = idleReport.full.full.sessions.find(
      (s) => s.sessionId === 'sess-running',
    )!;
    idleSession.hasActivePrompt = false;
    idleSession.pendingPromptCount = 0;
    stateRef.fullReport = idleReport.full;
    act(() => {
      root.render(
        <DaemonAvailabilityContext.Provider value="available">
          <I18nProvider language="en">
            <DaemonStatusDialog
              initialTab="diagnostics"
              currentSessionId="sess-current"
            />
          </I18nProvider>
        </DaemonAvailabilityContext.Provider>,
      );
    });
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-confirm-sess-running"]',
      ),
    ).toBeNull();

    stateRef.fullReport = buildReports().full;
    act(() => {
      root.render(
        <DaemonAvailabilityContext.Provider value="available">
          <I18nProvider language="en">
            <DaemonStatusDialog
              initialTab="diagnostics"
              currentSessionId="sess-current"
            />
          </I18nProvider>
        </DaemonAvailabilityContext.Provider>,
      );
    });
    expect(
      container.querySelector(
        '[data-testid="diagnostics-session-confirm-sess-running"]',
      ),
    ).toBeNull();
  });

  // The standalone Web Shell entry wraps the app in React.StrictMode, which
  // replays mount→unmount→mount without re-running useRef initializers. A
  // mounted guard that only clears on cleanup would stick at false and swallow
  // every async result below.
  it('still reports a channel restart result under React.StrictMode', async () => {
    mount({ initialTab: 'overview', strictMode: true });

    const recovery = container.querySelector(
      '[data-testid="channel-recovery-issue:channel_restore_failed:/work/secondary"]',
    )!;
    await act(async () => {
      recovery.querySelector('button')!.click();
    });
    await flush();

    expect(recovery.textContent).toContain('Restarted: github');
  });

  it('still reports a session release result under React.StrictMode', async () => {
    mount({
      initialTab: 'diagnostics',
      currentSessionId: 'sess-current',
      strictMode: true,
    });

    const idleRow = container.querySelector(
      '[data-testid="diagnostics-session-row-sess-idle-secondary"]',
    )!;
    const releaseBtn = Array.from(idleRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Release',
    )!;
    act(() => releaseBtn.click());

    const confirmBtn = Array.from(idleRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Confirm release',
    )!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();

    expect(closeSessionMock).toHaveBeenCalledWith(
      'sess-idle-secondary',
      undefined,
      { requireIdle: true },
    );
    expect(idleRow.textContent).toContain('Session unloaded from memory.');
  });

  it('drops an in-flight channel restart result after the workspace baseUrl changes', async () => {
    const deferred = () => {
      let resolve!: (value: { restarted: boolean }) => void;
      const promise = new Promise<{ restarted: boolean }>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const first = deferred();
    const second = deferred();
    const firstRestart = vi.fn(() => first.promise);
    const secondRestart = vi.fn(() => second.promise);
    const workspaceChannels = vi.fn(async () => ({
      revision: 'rev-1',
      instances: {},
    }));
    workspaceByCwdMock
      .mockImplementationOnce(() => ({
        restartWorkspaceChannel: firstRestart,
        workspaceChannels,
      }))
      .mockImplementationOnce(() => ({
        restartWorkspaceChannel: secondRestart,
        workspaceChannels,
      }));

    mount({ initialTab: 'overview' });
    const recovery = () =>
      container.querySelector(
        '[data-testid="channel-recovery-issue:channel_restore_failed:/work/secondary"]',
      )!;

    act(() => {
      recovery().querySelector('button')!.click();
    });
    expect(firstRestart).toHaveBeenCalledWith('github');

    stateRef.baseUrl = 'http://localhost:5174';
    act(() => {
      root.render(
        <DaemonAvailabilityContext.Provider value="available">
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" />
          </I18nProvider>
        </DaemonAvailabilityContext.Provider>,
      );
    });
    act(() => {
      recovery().querySelector('button')!.click();
    });
    expect(secondRestart).toHaveBeenCalledWith('github');

    await act(async () => {
      first.resolve({ restarted: true });
      await first.promise;
    });
    await flush();
    expect(recovery().textContent).not.toContain('Restarted: github');
    expect(recovery().textContent).toContain('Restarting');

    await act(async () => {
      second.resolve({ restarted: true });
      await second.promise;
    });
    await flush();
    expect(recovery().textContent).toContain('Restarted: github');
  });

  it('releases a session once when confirm is activated twice in the same tick', async () => {
    mount({ initialTab: 'diagnostics', currentSessionId: 'sess-current' });

    const idleRow = container.querySelector(
      '[data-testid="diagnostics-session-row-sess-idle-secondary"]',
    )!;
    act(() => {
      Array.from(idleRow.querySelectorAll('button'))
        .find((b) => b.textContent === 'Release')!
        .click();
    });
    const confirmBtn = Array.from(idleRow.querySelectorAll('button')).find(
      (b) => b.textContent === 'Confirm release',
    )!;
    await act(async () => {
      confirmBtn.click();
      confirmBtn.click();
    });
    await flush();

    expect(closeSessionMock.mock.calls).toEqual([
      ['sess-idle-secondary', undefined, { requireIdle: true }],
    ]);
  });
});
