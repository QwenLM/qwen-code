// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';
import {
  flush,
  mockWorkspace,
  overloadPauseStub,
  renderApp,
  testState,
} from './test/app-fixture';
import { offlineDaemon } from './daemon/availability.test-fixtures.js';

const GiB = 1024 ** 3;

const sidebarSetting = (
  key: string,
  effective: boolean,
): DaemonSettingDescriptor => ({
  key,
  type: 'boolean',
  label: key,
  category: 'UI',
  requiresRestart: false,
  default: true,
  values: { effective },
});

const managedProviderFixture = () => ({
  storageKey: 'managed-resource-strip-test',
  canCancel: true,
  listSessions: vi.fn(),
  getSession: vi.fn(),
  getTranscript: vi.fn(),
  createSession: vi.fn(),
  submitPrompt: vi.fn(),
  cancel: vi.fn(),
  queryCancelOperation: vi.fn(),
  async *subscribeEvents() {
    yield* [];
  },
});

const healthyLoadAdmission = {
  enabled: true,
  overloaded: false,
  reason: null,
  loadRatio: 0.6,
  eventLoopLagP99Ms: 10,
  sampledAtMs: 5_000,
};

const warningHostMemory = {
  enabled: true,
  level: 'warning' as const,
  source: 'meminfo' as const,
  scope: 'host' as const,
  usedBytes: 56 * GiB,
  availableBytes: 8 * GiB,
  totalBytes: 64 * GiB,
  usedRatio: 0.875,
  sampledAtMs: 5_000,
};

const warningDiskSpace = {
  enabled: true,
  level: 'warning' as const,
  sampledAtMs: 5_000,
  mounts: [],
};

describe('App daemon health wiring', () => {
  it('forwards daemon health summary to WebShellSidebar, wires syncSummary, and suspends outer polling only while DaemonStatusDialog is actively polling', async () => {
    const issues = [
      {
        code: 'channel_restore_failed',
        severity: 'error' as const,
        message: 'GitHub rate limit exceeded',
        section: 'channels' as const,
      },
      {
        code: 'disk_low',
        severity: 'warning' as const,
        message: 'Low disk space',
      },
    ];
    overloadPauseStub.healthStatus = 'warning';
    overloadPauseStub.issueCount = 2;
    overloadPauseStub.issues = issues;
    const { container } = renderApp();
    await flush();

    expect(overloadPauseStub.lastSuspended).toBe(false);
    const statusButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-daemon-status"]',
    );
    expect(statusButton).not.toBeNull();
    expect(statusButton!.getAttribute('data-daemon-health')).toBe('warning');
    expect(statusButton!.getAttribute('data-daemon-issue-count')).toBe('2');
    expect(statusButton!.getAttribute('data-daemon-issues')).toBe(
      JSON.stringify(issues),
    );

    act(() => {
      statusButton!.click();
    });
    await flush();

    expect(overloadPauseStub.lastSuspended).toBe(true);
    const dialog = container.querySelector(
      '[data-testid="daemon-status-dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('data-summary-sync-wired')).toBe('true');

    // Invoking the dialog's onSummarySync prop reaches the exact syncSummary hook callback.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="mock-dialog-sync-summary"]',
        )!
        .click();
    });
    expect(overloadPauseStub.syncSummary).toHaveBeenCalledWith({
      report: { status: 'error', issues: [] },
      error: undefined,
    });

    // Pausing dialog auto-refresh (or ErrorBoundary cleanup) resumes outer lightweight polling.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="mock-dialog-pause-poll"]',
        )!
        .click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(false);

    // Resuming dialog auto-refresh re-suspends outer polling.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="mock-dialog-resume-poll"]',
        )!
        .click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(true);

    // Closing DaemonStatusDialog by opening another panel resumes outer polling.
    const channelsButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-channels"]',
    );
    expect(channelsButton).not.toBeNull();
    act(() => {
      channelsButton!.click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(false);
  });

  it('suppresses local daemon health indicators in managed mode but still forwards Event Inbox daemon issues', async () => {
    const issue = {
      code: 'channel_restore_failed',
      severity: 'error' as const,
      message: 'GitHub rate limit exceeded',
      section: 'channels' as const,
    };
    overloadPauseStub.healthStatus = 'warning';
    overloadPauseStub.issueCount = 2;
    overloadPauseStub.issues = [issue];
    const { container } = renderApp({
      managedAgentProvider: {
        storageKey: 'managed-health-gate-test',
        canCancel: true,
        listSessions: vi.fn(),
        getSession: vi.fn(),
        getTranscript: vi.fn(),
        createSession: vi.fn(),
        submitPrompt: vi.fn(),
        cancel: vi.fn(),
        queryCancelOperation: vi.fn(),
        async *subscribeEvents() {
          yield* [];
        },
      },
      language: 'en',
    });
    await flush();
    const managedBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((node) => node.textContent === 'Managed history');
    expect(managedBtn).toBeTruthy();
    act(() => {
      managedBtn!.click();
    });
    await flush();

    const statusButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-daemon-status"]',
    );
    expect(statusButton).not.toBeNull();
    expect(statusButton!.getAttribute('data-daemon-health')).toBe('');
    expect(statusButton!.getAttribute('data-daemon-issue-count')).toBe('0');
    // EventInboxPanel reconciles these same issues in managed mode, so the
    // badge has to keep counting them or the two surfaces disagree.
    expect(statusButton!.getAttribute('data-daemon-issues')).toBe(
      JSON.stringify([issue]),
    );
  });

  it('re-arms dialog-aware suspension after pause -> close -> reopen so reopening never doubles the poll', async () => {
    const { container } = renderApp();
    await flush();

    const openStatus = () => {
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="open-daemon-status"]',
      );
      expect(btn).not.toBeNull();
      act(() => btn!.click());
    };

    openStatus();
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(true);

    // Pause inside the dialog: the outer lightweight poll takes over.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="mock-dialog-pause-poll"]',
        )!
        .click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(false);

    // Leave the status pane, then reopen it. The reset effect must re-arm the
    // flag, otherwise the outer poll autoLoads beside the dialog's own fetch.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-channels"]')!
        .click();
    });
    await flush();
    openStatus();
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(true);
  });

  it('re-arms suspension after leaving the status pane while the dialog poller is still active', async () => {
    // Leaving an active (unpaused) dialog fires its unmount cleanup (`false`)
    // before the parent `useEffect` reset (`true`); reopening must still
    // suspend immediately (goes red if the parent reset uses useLayoutEffect).
    const { container } = renderApp();
    await flush();

    const openStatus = () => {
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-daemon-status"]',
          )!
          .click();
      });
    };

    openStatus();
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(true);

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-channels"]')!
        .click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(false);

    // Every render of the reopened status pane must suspend immediately — if
    // the parent reset ran before child unmount cleanup (e.g. useLayoutEffect),
    // `statusDialogPolling` would stay false and the first render on reopen
    // would pass `suspended: false`.
    overloadPauseStub.suspendedHistory = [];
    openStatus();
    await flush();
    expect(overloadPauseStub.suspendedHistory.length).toBeGreaterThan(0);
    expect(overloadPauseStub.suspendedHistory[0]).toBe(true);
    expect(overloadPauseStub.lastSuspended).toBe(true);
  });

  it.each([
    [undefined, false, false],
    [false, false, false],
    [true, false, true],
    [false, true, false],
    [true, true, false],
  ] as const)(
    'gates model health requests for effective=%s, managed=%s',
    async (effective, managed, enabled) => {
      const loadDaemonModelHealth = vi.fn().mockResolvedValue({ routes: [] });
      const actions = { ...mockWorkspace.actions, loadDaemonModelHealth };
      testState.workspaceRuntime = { ...mockWorkspace, actions };
      testState.settings =
        effective === undefined
          ? []
          : [
              {
                ...sidebarSetting('ui.showModelHealth', effective),
                default: false,
              },
            ];
      const rendered = renderApp(
        managed ? { managedAgentProvider: managedProviderFixture() } : {},
      );
      await flush();
      expect(loadDaemonModelHealth).toHaveBeenCalledTimes(enabled ? 1 : 0);
      if (managed) {
        const managedView = rendered.container.querySelector(
          '[data-testid="managed-conversation"]',
        );
        expect(managedView?.getAttribute('data-model-health-enabled')).toBe(
          String(effective === true),
        );
      }
    },
  );

  it('keeps the sidebar resource strip off by default and gates resource pass-through in managed mode', async () => {
    overloadPauseStub.loadAdmission = healthyLoadAdmission;
    overloadPauseStub.hostMemory = warningHostMemory;
    overloadPauseStub.diskSpace = warningDiskSpace;

    const unset = renderApp();
    await flush();
    const unsetSidebar = unset.container.querySelector(
      '[data-testid="sidebar"]',
    )!;
    expect(unsetSidebar.getAttribute('data-show-resource-strip')).toBe('false');
    expect(unsetSidebar.getAttribute('data-host-memory-level')).toBe('warning');
    expect(unsetSidebar.getAttribute('data-has-load-admission')).toBe('true');
    expect(unsetSidebar.getAttribute('data-disk-space-level')).toBe('warning');
    unset.unmount();

    testState.settings = [sidebarSetting('ui.sidebar.showResourceStrip', true)];
    const enabledView = renderApp();
    await flush();
    expect(
      enabledView.container
        .querySelector('[data-testid="sidebar"]')!
        .getAttribute('data-show-resource-strip'),
    ).toBe('true');
    enabledView.unmount();

    testState.settings = [
      sidebarSetting('ui.sidebar.showResourceStrip', false),
    ];
    const disabledView = renderApp();
    await flush();
    expect(
      disabledView.container
        .querySelector('[data-testid="sidebar"]')!
        .getAttribute('data-show-resource-strip'),
    ).toBe('false');
    disabledView.unmount();

    testState.settings = [sidebarSetting('ui.sidebar.showResourceStrip', true)];
    const managed = renderApp({
      managedAgentProvider: managedProviderFixture(),
      language: 'en',
    });
    await flush();
    const managedSidebar = managed.container.querySelector(
      '[data-testid="sidebar"]',
    )!;
    expect(managedSidebar.getAttribute('data-host-memory-level')).toBe('');
    expect(managedSidebar.getAttribute('data-has-load-admission')).toBe(
      'false',
    );
    expect(managedSidebar.getAttribute('data-disk-space-level')).toBe('');
  });

  it('forwards resourceHealth and the inspect handler to SessionOverviewPanel and suppresses them in managed mode', async () => {
    overloadPauseStub.loadAdmission = healthyLoadAdmission;
    overloadPauseStub.hostMemory = warningHostMemory;
    overloadPauseStub.diskSpace = warningDiskSpace;

    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )!
        .click();
    });
    await flush();
    expect(testState.latestSessionOverviewProps?.resourceHealth).toEqual({
      loadAdmission: healthyLoadAdmission,
      hostMemory: warningHostMemory,
      diskSpace: warningDiskSpace,
    });
    expect(
      typeof testState.latestSessionOverviewProps?.onInspectDaemonResource,
    ).toBe('function');
    act(() => {
      testState.latestSessionOverviewProps?.onInspectDaemonResource?.(
        'overview',
      );
    });
    await flush();
    const dialog = container.querySelector(
      '[data-testid="daemon-status-dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('data-initial-tab')).toBe('overview');

    const managed = renderApp({
      managedAgentProvider: managedProviderFixture(),
      language: 'en',
    });
    await flush();
    act(() => {
      managed.container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )!
        .click();
    });
    await flush();
    expect(testState.latestSessionOverviewProps).not.toBeNull();
    expect(
      testState.latestSessionOverviewProps?.resourceHealth,
    ).toBeUndefined();
  });

  it('clears sidebar daemon health props when the daemon is unavailable', async () => {
    const issue = {
      code: 'channel_restore_failed',
      severity: 'error' as const,
      message: 'GitHub rate limit exceeded',
      section: 'channels' as const,
    };
    overloadPauseStub.healthStatus = 'warning';
    overloadPauseStub.issueCount = 2;
    overloadPauseStub.issues = [issue];
    const { availability } = offlineDaemon();
    const { container } = renderApp({}, undefined, false, false, availability);
    await flush();

    const statusButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-daemon-status"]',
    );
    expect(statusButton).not.toBeNull();
    expect(statusButton!.getAttribute('data-daemon-health')).toBe('warning');
    expect(statusButton!.getAttribute('data-daemon-issues')).toBe(
      JSON.stringify([issue]),
    );

    await act(async () => availability.check(true));
    await flush();
    expect(statusButton!.getAttribute('data-daemon-health')).toBe('');
    expect(statusButton!.getAttribute('data-daemon-issue-count')).toBe('0');
    expect(statusButton!.getAttribute('data-daemon-issues')).toBe('[]');
  });
});
