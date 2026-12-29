// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import { resolveSettingsCrossLinkGates } from '../../../hooks/use-settings-panel-navigation';

const overloadMock = {
  paused: false,
  pollOverloaded: false,
  loadAdmission: undefined,
  hostMemory: undefined,
  diskSpace: undefined,
  refusalMessage: undefined,
  healthStatus: 'ok' as 'ok' | 'warning' | 'error' | undefined,
  issueCount: 0,
  syncSummary: vi.fn(),
};

vi.mock('./useDaemonOverloadPause.js', () => ({
  useDaemonOverloadPause: () => overloadMock,
}));

const mockRequestRest = vi.fn();
const mockClient = { requestRest: mockRequestRest };
let mockBaseUrl = 'http://127.0.0.1:4170';
vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useOptionalDaemonWorkspace: () => ({
    baseUrl: mockBaseUrl,
    token: 'tok',
    client: mockClient,
  }),
}));

const { useAppDaemonHealth } = await import('./useAppDaemonHealth.js');

function makeErrorOps(): ManagedLocalOpsStatusResponse {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-15T00:00:20.000Z',
    overallStatus: 'error',
    dataDirectory: '/tmp/managed-local',
    java: {
      status: 'down',
      ready: false,
      httpStatus: 503,
      pid: 41001,
      pidAlive: true,
      actuatorStatus: 'DOWN',
      components: { db: 'DOWN' },
      checkedAt: '2026-12-15T00:00:20.000Z',
      latencyMs: 10,
    },
    harness: {
      status: 'ok',
      state: 'ACCEPTING',
      pollStatus: 'ok',
      pid: 41002,
      pidAlive: true,
      instanceId: 'managed-local',
      startedAt: '2026-12-15T00:00:00.000Z',
      lastPollAt: '2026-12-15T00:00:19.000Z',
      updatedAt: '2026-12-15T00:00:19.000Z',
      stale: false,
    },
    storage: {
      status: 'ok',
      dataDirectoryBytes: 1024,
      dataDirectoryBytesTruncated: false,
      databaseBytes: 512,
      logsBytes: 128,
      diskFreeBytes: 1024 * 1024,
      diskTotalBytes: 2 * 1024 * 1024,
      diskUsedPercent: 50,
    },
    workers: {
      status: 'ok',
      total: 0,
      alive: 0,
      ready: 0,
      retiring: 0,
      retired: 0,
      stale: 0,
      truncated: false,
      itemsTruncated: false,
      items: [],
    },
    takeover: {
      startedAt: '2026-12-15T00:00:00.000Z',
      uptimeMs: 90_000,
      writerLeaseDurationMs: 60_000,
      leaseTakeoverRemainingMs: 0,
      leaseTakeoverActive: false,
      phase: 'steady',
      adoptableWorkers: 0,
    },
    logs: { sources: [] },
  };
}

describe('managed local sidebar health & settings navigation gates', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mockBaseUrl = 'http://127.0.0.1:4170';
    mockRequestRest.mockReset();
  });

  afterEach(async () => {
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document
      .querySelectorAll('meta[name="qwen-managed-app"]')
      .forEach((node) => node.remove());
  });

  it('opens Settings -> Daemon Status gate in managedMode only when local managed app is active', () => {
    expect(
      resolveSettingsCrossLinkGates({
        settingsAvailable: true,
        managedMode: true,
        hostFooter: undefined,
        settingsPresentation: undefined,
      }).canOpenDaemonStatus,
    ).toBe(false);

    expect(
      resolveSettingsCrossLinkGates({
        settingsAvailable: true,
        managedMode: true,
        managedLocalOpsEnabled: true,
        hostFooter: undefined,
        settingsPresentation: undefined,
      }).canOpenDaemonStatus,
    ).toBe(true);

    expect(
      resolveSettingsCrossLinkGates({
        settingsAvailable: true,
        managedMode: true,
        managedLocalOpsEnabled: true,
        hostFooter: { items: ['settings'] },
        settingsPresentation: undefined,
      }).canOpenDaemonStatus,
    ).toBe(false);
  });

  it('surfaces managed local ops errors in sidebar health props during managedMode and clears when daemon is unavailable', async () => {
    mockRequestRest.mockResolvedValue(
      new Response(JSON.stringify(makeErrorOps()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    let latest: ReturnType<typeof useAppDaemonHealth> | undefined;
    function Harness(props: {
      daemonAvailable: boolean;
      managedMode: boolean;
      managedLocalOpsEnabled: boolean;
    }) {
      latest = useAppDaemonHealth({
        ...props,
        statusPanelOpen: false,
        mobileDrawerOpen: false,
        selectedLanguage: 'en',
        overloadRefusal: null,
        onOverloadRefusalExpired: () => {},
        t: (key) => key,
      });
      return null;
    }

    await act(async () => {
      root.render(
        <Harness
          daemonAvailable={true}
          managedMode={true}
          managedLocalOpsEnabled={true}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(latest?.sidebarDaemonHealthStatus).toBe('error');
    });
    expect(latest?.sidebarDaemonIssueCount).toBe(1);

    await act(async () => {
      root.render(
        <Harness
          daemonAvailable={false}
          managedMode={true}
          managedLocalOpsEnabled={true}
        />,
      );
    });
    expect(latest?.sidebarDaemonHealthStatus).toBeUndefined();
    expect(latest?.sidebarDaemonIssueCount).toBe(0);
  });

  it('halts polling after 404 across subsequent 15s ticks on the same baseUrl and resumes after switching daemon baseUrl', async () => {
    vi.useFakeTimers();
    mockRequestRest
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeErrorOps()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

    let latest: ReturnType<typeof useAppDaemonHealth> | undefined;
    function Harness({ tick }: { tick: number }) {
      void tick;
      latest = useAppDaemonHealth({
        daemonAvailable: true,
        managedMode: true,
        managedLocalOpsEnabled: true,
        statusPanelOpen: false,
        mobileDrawerOpen: false,
        selectedLanguage: 'en',
        overloadRefusal: null,
        onOverloadRefusalExpired: () => {},
        t: (key) => key,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness tick={1} />);
      await Promise.resolve();
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(1);
    expect(latest?.sidebarDaemonHealthStatus).toBeUndefined();

    // Advance >= 30s (two 15s intervals) on the same baseUrl: 404 must keep polling halted.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(1);

    mockBaseUrl = 'http://127.0.0.1:4171';
    await act(async () => {
      root.render(<Harness tick={2} />);
      await Promise.resolve();
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(2);
    expect(latest?.sidebarDaemonHealthStatus).toBe('error');
  });

  it('suppresses sidebar polling while DaemonStatusDialog is open and actively polling, then resumes when dialog polling pauses or closes', async () => {
    vi.useFakeTimers();
    mockRequestRest.mockImplementation(
      async () =>
        new Response(JSON.stringify(makeErrorOps()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    let latest: ReturnType<typeof useAppDaemonHealth> | undefined;
    function Harness({ statusPanelOpen }: { statusPanelOpen: boolean }) {
      latest = useAppDaemonHealth({
        daemonAvailable: true,
        managedMode: true,
        managedLocalOpsEnabled: true,
        statusPanelOpen,
        mobileDrawerOpen: false,
        selectedLanguage: 'en',
        overloadRefusal: null,
        onOverloadRefusalExpired: () => {},
        t: (key) => key,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness statusPanelOpen={true} />);
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(0);

    // Pausing the dialog's own poller lets the sidebar poller take over.
    await act(async () => {
      latest?.setStatusDialogPolling(false);
      await Promise.resolve();
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(1);
    expect(latest?.sidebarDaemonHealthStatus).toBe('error');

    // Re-activating dialog polling suppresses further sidebar intervals.
    await act(async () => {
      latest?.setStatusDialogPolling(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(1);

    // Closing the dialog resumes sidebar polling immediately.
    await act(async () => {
      root.render(<Harness statusPanelOpen={false} />);
      await Promise.resolve();
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(2);
  });

  it('suppresses sidebar polling while document.hidden is true and resumes immediately on visibilitychange', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    mockRequestRest.mockImplementation(
      async () =>
        new Response(JSON.stringify(makeErrorOps()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    let latest: ReturnType<typeof useAppDaemonHealth> | undefined;
    function Harness() {
      latest = useAppDaemonHealth({
        daemonAvailable: true,
        managedMode: true,
        managedLocalOpsEnabled: true,
        statusPanelOpen: false,
        mobileDrawerOpen: false,
        selectedLanguage: 'en',
        overloadRefusal: null,
        onOverloadRefusalExpired: () => {},
        t: (key) => key,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(0);
    expect(latest?.sidebarDaemonHealthStatus).toBeUndefined();

    // Tab becomes visible -> visibilitychange triggers immediate poll.
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(1);
    expect(latest?.sidebarDaemonHealthStatus).toBe('error');

    // Hiding the tab again suppresses subsequent interval ticks.
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(mockRequestRest).toHaveBeenCalledTimes(1);
  });
});
