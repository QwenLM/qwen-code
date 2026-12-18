// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonRuntimeStopOptions,
  DaemonStatusReport,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';
import { formatDaemonDiagnosticsSummary } from './daemon-status-export';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type HookState = {
  report: DaemonStatusReport | undefined;
  loading: boolean;
  error: Error | undefined;
};

const summaryReload = vi.fn(async () => undefined);
const fullReload = vi.fn(async () => undefined);
const runtimeStopOptionsMock = vi.fn<() => Promise<DaemonRuntimeStopOptions>>();
const stopRuntimeMock = vi.fn();

let summaryState: HookState = {
  report: undefined,
  loading: false,
  error: undefined,
};
let fullState: HookState = {
  report: undefined,
  loading: false,
  error: undefined,
};

const workspaceActionsState = {
  loadUsageDashboard: vi.fn(async () => undefined),
};

const workspaceState = {
  baseUrl: 'http://localhost:4170',
  status: 'connected' as const,
  client: {
    runtimeStopOptions: runtimeStopOptionsMock,
    workspaceById: () => ({ stopRuntime: stopRuntimeMock }),
  },
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspaceState,
  useWorkspaceActions: () => workspaceActionsState,
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
  useStatusReport: (options: { detail?: string } = {}) => {
    if (options.detail === 'full') {
      return { ...fullState, data: fullState.report, reload: fullReload };
    }
    return {
      ...summaryState,
      data: summaryState.report,
      reload: summaryReload,
    };
  },
}));

vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

const { DaemonStatusDialog } = await import('./DaemonStatusDialog');
const { StandaloneContext } = await import('../../config/standalone');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mountDialog(): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <DaemonAvailabilityContext.Provider value="available">
        <StandaloneContext.Provider value={true}>
          <I18nProvider language="en">
            <DaemonStatusDialog />
          </I18nProvider>
        </StandaloneContext.Provider>
      </DaemonAvailabilityContext.Provider>,
    );
  });
  return container;
}

describe('DaemonStatusDialog wiring for tree pressure, perf card, and workspace stop', () => {
  beforeEach(() => {
    summaryReload.mockClear();
    fullReload.mockClear();
    runtimeStopOptionsMock.mockReset();
    stopRuntimeMock.mockReset();
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  it('aligns MemoryPressureCard tree pressure with a fresher full report and matches diagnostics export', () => {
    const olderSummary = makeDaemonStatusReport({
      generatedAt: '2026-12-18T08:00:00.000Z',
      runtime: {
        ...makeDaemonStatusReport().runtime,
        memory: {
          registeredWorkspaces: 2,
          activeAcpChildren: 3,
          children: { rssBytes: 120 * 1024 * 1024, sampled: 1 },
          pressure: {
            level: 'normal',
            ratio: 0.18,
            source: 'rss',
            mode: 'observe',
            rssBytes: 180 * 1024 * 1024,
            rssRatio: 0.18,
            availableBytes: 1024 * 1024 * 1024,
            heapUsedBytes: 60 * 1024 * 1024,
            heapRatio: 0.06,
            heapLimitBytes: 1024 * 1024 * 1024,
          },
          treePressure: {
            level: 'normal',
            ratio: 0.3,
            source: 'rss',
            treeRssBytes: 300 * 1024 * 1024,
            rootRssBytes: 180 * 1024 * 1024,
            childrenRssBytes: 120 * 1024 * 1024,
            treeRssRatio: 0.3,
            availableBytes: 1024 * 1024 * 1024,
            availableMemorySource: 'host',
            childrenSampled: 1,
            activeAcpChildren: 3,
            coverageComplete: false,
          },
        },
      },
    });

    const fresherFull = makeDaemonStatusReport({
      detail: 'full',
      generatedAt: '2026-12-18T08:01:00.000Z',
      runtime: {
        ...olderSummary.runtime,
        process: {
          rss: 420 * 1024 * 1024,
          heapUsed: 210 * 1024 * 1024,
          heapTotal: 256 * 1024 * 1024,
        },
        memory: {
          ...olderSummary.runtime.memory!,
          children: { rssBytes: 720 * 1024 * 1024, sampled: 3 },
          treePressure: {
            level: 'critical',
            ratio: 0.9,
            source: 'rss',
            treeRssBytes: 900 * 1024 * 1024,
            rootRssBytes: 180 * 1024 * 1024,
            childrenRssBytes: 720 * 1024 * 1024,
            treeRssRatio: 0.9,
            availableBytes: 1024 * 1024 * 1024,
            availableMemorySource: 'host',
            childrenSampled: 3,
            activeAcpChildren: 3,
            coverageComplete: true,
          },
        },
      },
      full: {
        sessions: [],
        acpConnections: [],
        workspace: {},
        auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
      },
    });

    summaryState = { report: olderSummary, loading: false, error: undefined };
    fullState = { report: fresherFull, loading: false, error: undefined };

    const el = mountDialog();
    const memoryCard = el.querySelector('[data-daemon-section="memory"]');
    expect(memoryCard).not.toBeNull();
    expect(memoryCard!.textContent).toContain('Critical');
    expect(memoryCard!.textContent).toContain('90.0%');
    expect(memoryCard!.textContent).toContain('420.0 MB');
    expect(memoryCard!.querySelector('[data-daemon-tree-partial]')).toBeNull();

    const exported = formatDaemonDiagnosticsSummary({
      report: olderSummary,
      fullReport: fresherFull,
      effectiveStatus: fresherFull.status,
      issues: fresherFull.issues,
    });
    expect(exported).toContain('Process: rss=420.0 MiB');
    expect(exported).toContain(
      'Tree pressure: level=critical (source=rss, ratio=0.90',
    );
    expect(exported).toContain('coverage=complete');
  });

  it('keeps MemoryPressureCard on the fresher summary while a newer full report belongs to another diagnostics workspace target', () => {
    const workspaces = [
      {
        id: 'ws-primary',
        cwd: '/work/primary',
        displayName: 'primary',
        primary: true,
        trusted: true,
      },
      {
        id: 'ws-sec',
        cwd: '/work/secondary',
        displayName: 'secondary',
        primary: false,
        trusted: true,
      },
    ];
    const summary = makeDaemonStatusReport({
      generatedAt: '2026-12-18T08:05:00.000Z',
      workspaces,
      runtime: {
        ...makeDaemonStatusReport().runtime,
        process: {
          rss: 180 * 1024 * 1024,
          heapUsed: 60 * 1024 * 1024,
          heapTotal: 80 * 1024 * 1024,
        },
        memory: {
          registeredWorkspaces: 2,
          activeAcpChildren: 2,
          children: { rssBytes: 60 * 1024 * 1024, sampled: 1 },
          pressure: {
            level: 'normal',
            ratio: 0.18,
            source: 'rss',
            mode: 'observe',
            rssBytes: 180 * 1024 * 1024,
            rssRatio: 0.18,
            availableBytes: 1024 * 1024 * 1024,
            heapUsedBytes: 60 * 1024 * 1024,
            heapRatio: 0.06,
            heapLimitBytes: 1024 * 1024 * 1024,
          },
          treePressure: {
            level: 'normal',
            ratio: 0.3,
            source: 'rss',
            treeRssBytes: 300 * 1024 * 1024,
            rootRssBytes: 180 * 1024 * 1024,
            childrenRssBytes: 60 * 1024 * 1024,
            treeRssRatio: 0.3,
            availableBytes: 1024 * 1024 * 1024,
            availableMemorySource: 'host',
            childrenSampled: 1,
            activeAcpChildren: 2,
            coverageComplete: false,
          },
        },
      },
    });
    const otherTargetFull = makeDaemonStatusReport({
      detail: 'full',
      generatedAt: '2026-12-18T08:06:00.000Z',
      workspaces,
      runtime: {
        ...summary.runtime,
        process: {
          rss: 420 * 1024 * 1024,
          heapUsed: 200 * 1024 * 1024,
          heapTotal: 256 * 1024 * 1024,
        },
        memory: {
          ...summary.runtime.memory!,
          treePressure: {
            ...summary.runtime.memory!.treePressure!,
            level: 'critical',
            ratio: 0.9,
            treeRssBytes: 900 * 1024 * 1024,
            childrenRssBytes: 720 * 1024 * 1024,
            childrenSampled: 3,
            activeAcpChildren: 3,
            coverageComplete: true,
          },
        },
      },
      full: {
        sessions: [],
        acpConnections: [],
        workspace: {},
        workspaceTarget: {
          id: 'ws-sec',
          cwd: '/work/secondary',
          displayName: 'secondary',
          primary: false,
        },
        auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
      },
    });

    summaryState = { report: summary, loading: false, error: undefined };
    fullState = { report: otherTargetFull, loading: false, error: undefined };

    const el = mountDialog();
    const memoryCard = el.querySelector('[data-daemon-section="memory"]');
    expect(memoryCard).not.toBeNull();
    expect(memoryCard!.textContent).toContain('Normal');
    expect(memoryCard!.textContent).toContain('30.0%');
    expect(memoryCard!.textContent).not.toContain('Critical');
    expect(memoryCard!.textContent).toContain('180.0 MB');

    const exported = formatDaemonDiagnosticsSummary({
      report: summary,
      fullReport: undefined,
      effectiveStatus: summary.status,
      issues: summary.issues,
    });
    expect(exported).toContain('Tree pressure: level=normal');
    expect(exported).toContain('Process: rss=180.0 MiB');
  });

  it('keeps live load admission on the fresher summary when a newer full report belongs to another diagnostics workspace target', () => {
    const workspaces = [
      {
        id: 'ws-primary',
        cwd: '/work/primary',
        displayName: 'primary',
        primary: true,
        trusted: true,
      },
      {
        id: 'ws-sec',
        cwd: '/work/secondary',
        displayName: 'secondary',
        primary: false,
        trusted: true,
      },
    ];
    const summary = makeDaemonStatusReport({
      generatedAt: '2026-12-18T08:05:00.000Z',
      workspaces,
      runtime: {
        ...makeDaemonStatusReport().runtime,
        loadAdmission: {
          enabled: true,
          overloaded: false,
          reason: null,
          loadRatio: 0.2,
          eventLoopLagP99Ms: 10,
          sampledAtMs: 1000,
        },
      },
    });
    const otherTargetFull = makeDaemonStatusReport({
      detail: 'full',
      generatedAt: '2026-12-18T08:06:00.000Z',
      workspaces,
      runtime: {
        ...summary.runtime,
        loadAdmission: {
          enabled: true,
          overloaded: true,
          reason: 'cpu_load',
          loadRatio: 0.95,
          eventLoopLagP99Ms: 120,
          sampledAtMs: 2000,
        },
      },
      full: {
        sessions: [],
        acpConnections: [],
        workspace: {},
        workspaceTarget: {
          id: 'ws-sec',
          cwd: '/work/secondary',
          displayName: 'secondary',
          primary: false,
        },
        auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
      },
    });

    summaryState = { report: summary, loading: false, error: undefined };
    fullState = { report: otherTargetFull, loading: false, error: undefined };

    const el = mountDialog();
    expect(
      el.querySelector('[data-web-shell-overload-diagnostics]'),
    ).toBeNull();
    expect(el.textContent).toContain('Load admission');
    expect(el.textContent).toContain('Healthy (0.20 · 10 ms)');
    expect(el.textContent).not.toContain('Overloaded (cpu_load)');
  });

  it('wires runtimeStopClient to WorkspacesCard and mounts DaemonPerfSummaryCard on the Metrics tab', () => {
    const report = makeDaemonStatusReport({
      generatedAt: '2026-12-18T08:02:00.000Z',
      workspaces: [
        {
          id: 'ws-primary',
          cwd: '/work/primary',
          displayName: 'primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'ws-sec',
          cwd: '/work/secondary',
          displayName: 'secondary',
          primary: false,
          trusted: true,
        },
      ],
      runtime: {
        ...makeDaemonStatusReport().runtime,
        perf: {
          eventLoop: { meanMs: 4.2, p50Ms: 3.1, p99Ms: 18.6, maxMs: 41.2 },
          promptQueueWait: {
            count: 1234,
            meanMs: 14.5,
            maxMs: 92,
            lastMs: null,
          },
          pipe: {
            inbound: { count: 100, totalBytes: 2048, maxBytes: 512 },
            outbound: { count: 120, totalBytes: 4096, maxBytes: 1024 },
          },
        },
      },
    });

    summaryState = { report, loading: false, error: undefined };
    fullState = { report: undefined, loading: false, error: undefined };

    const el = mountDialog();

    // Overview wires runtimeStopClient for non-primary trusted workspace only
    expect(
      el.querySelector('[data-workspace-stop-trigger="ws-sec"]'),
    ).not.toBeNull();
    expect(
      el.querySelector('[data-workspace-stop-trigger="ws-primary"]'),
    ).toBeNull();

    // Switch to Metrics tab and verify DaemonPerfSummaryCard is mounted
    const metricsTab = el.querySelector<HTMLButtonElement>(
      '#daemon-tab-metrics',
    );
    expect(metricsTab).not.toBeNull();
    act(() => {
      metricsTab!.click();
    });

    const perfCard = el.querySelector('[data-daemon-perf-summary]');
    expect(perfCard).not.toBeNull();
    expect(perfCard!.textContent).toContain('1,234');
    expect(perfCard!.textContent).toContain('19 ms');
  });
});
