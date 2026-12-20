// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonDiskSpaceSnapshot,
  DaemonHostMemorySnapshot,
  DaemonStatusReport,
} from '@qwen-code/sdk/daemon';

type LoadAdmissionSnapshot = NonNullable<
  DaemonStatusReport['runtime']['loadAdmission']
>;

const mocks = vi.hoisted(() => ({
  state: {
    paused: false,
    pollOverloaded: false,
    loadAdmission: undefined as LoadAdmissionSnapshot | undefined,
    hostMemory: undefined as DaemonHostMemorySnapshot | undefined,
    diskSpace: undefined as DaemonDiskSpaceSnapshot | undefined,
    refusalMessage: undefined as string | undefined,
    healthStatus: 'ok' as 'ok' | 'warning' | 'error' | undefined,
    issueCount: 0,
    issues:
      [] as readonly import('@qwen-code/sdk/daemon').DaemonStatusReportIssue[],
    syncSummary: () => {},
  },
}));

vi.mock('./useDaemonOverloadPause.js', () => ({
  useDaemonOverloadPause: () => mocks.state,
}));

const { useAppDaemonHealth } = await import('./useAppDaemonHealth.js');

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let latest: ReturnType<typeof useAppDaemonHealth> | undefined;

function Harness({ managedMode }: { managedMode: boolean }): ReactNode {
  latest = useAppDaemonHealth({
    daemonAvailable: true,
    statusPanelOpen: false,
    managedMode,
    mobileDrawerOpen: false,
    selectedLanguage: 'en',
    overloadRefusal: null,
    onOverloadRefusalExpired: () => {},
    t: (key) => key,
  });
  return null;
}

function renderHook(managedMode: boolean) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<Harness managedMode={managedMode} />);
  });
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  latest = undefined;
  mocks.state.issues = [];
});

describe('useAppDaemonHealth', () => {
  const loadAdmission: LoadAdmissionSnapshot = {
    enabled: true,
    overloaded: false,
    reason: null,
    loadRatio: 0.5,
    eventLoopLagP99Ms: 12,
    sampledAtMs: 1_000,
  };
  const hostMemory: DaemonHostMemorySnapshot = {
    enabled: true,
    level: 'warning',
    source: 'meminfo',
    scope: 'host',
    usedBytes: 56 * 1024 ** 3,
    availableBytes: 8 * 1024 ** 3,
    totalBytes: 64 * 1024 ** 3,
    usedRatio: 0.875,
    sampledAtMs: 1_000,
  };
  const diskSpace: DaemonDiskSpaceSnapshot = {
    enabled: true,
    level: 'ok',
    sampledAtMs: 1_000,
    mounts: [],
  };

  it('suppresses local resource snapshots and mobile alerts in managed mode', () => {
    mocks.state.loadAdmission = loadAdmission;
    mocks.state.hostMemory = hostMemory;
    mocks.state.diskSpace = diskSpace;

    renderHook(true);
    expect(latest?.activeLoadAdmission).toBeUndefined();
    expect(latest?.activeHostMemory).toBeUndefined();
    expect(latest?.activeDiskSpace).toBeUndefined();
    expect(latest?.activeResourceHealth).toBeUndefined();
    expect(latest?.mobileMenuAlert).toEqual({
      severity: undefined,
      ariaLabel: 'sidebar.toggleMenu',
    });
  });

  it('passes local resource snapshots through and derives the mobile alert outside managed mode', () => {
    const issue = {
      code: 'channel_restore_failed',
      severity: 'error' as const,
      message: 'GitHub rate limit exceeded',
      section: 'channels' as const,
    };
    mocks.state.loadAdmission = loadAdmission;
    mocks.state.hostMemory = hostMemory;
    mocks.state.diskSpace = diskSpace;
    mocks.state.issues = [issue];

    renderHook(false);
    expect(latest?.activeLoadAdmission).toEqual(loadAdmission);
    expect(latest?.activeHostMemory).toEqual(hostMemory);
    expect(latest?.activeDiskSpace).toEqual(diskSpace);
    expect(latest?.activeResourceHealth).toEqual({
      loadAdmission,
      hostMemory,
      diskSpace,
    });
    expect(latest?.daemonIssues).toEqual([issue]);
    expect(latest?.mobileMenuAlert.severity).toBe('warning');
  });
});
