// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Freshness arbitration for disk-space AND load-admission, split out of
// DaemonStatusDialog.test.tsx so that file stays under the diff-scoped
// test-size gate. Each pair of arms asks the same question: is this snapshot
// recovery evidence? A monitor that has not completed its first tick
// (sampledAtMs 0) must never clear a retained critical/overload row, while a
// completed sample — or an explicitly disabled monitor — must clear it. All
// fixtures keep the issue and its runtime snapshot reachable from one daemon
// payload; no arm invents a shape the producer cannot emit.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const GIB = 1024 ** 3;
const DISK_ISSUE_MESSAGE =
  'Disk space critically low on /home/dev (420 MB free).';
const OVERLOAD_ISSUE_MESSAGE =
  'System overloaded: host load ratio 2.5, event loop p99 400 ms.';
const overloadIssue = {
  code: 'system_overloaded',
  severity: 'warning',
  message: OVERLOAD_ISSUE_MESSAGE,
};

const baseRuntime = {
  sessions: { active: 0 },
  permissions: { pending: 0, policy: 'vote' },
  channel: { live: true },
  channelWorker: { enabled: false, state: 'disabled', channels: [] },
  transport: {
    restSseActive: 0,
    acp: {
      enabled: true,
      connections: 0,
      connectionStreams: 0,
      sessionStreams: 0,
      sseStreams: 0,
      wsStreams: 0,
      pendingClientRequests: 0,
    },
  },
  rateLimit: {
    enabled: true,
    rejectedSinceStart: { prompt: 0, mutation: 0, read: 0 },
  },
  process: {
    rss: 100 * 1024 * 1024,
    heapTotal: 60 * 1024 * 1024,
    heapUsed: 30 * 1024 * 1024,
  },
};

const baseReport = {
  v: 1,
  detail: 'summary',
  generatedAt: '2026-12-11T08:00:00.000Z',
  status: 'ok',
  issues: [],
  daemon: {
    pid: 4242,
    uptimeMs: 60_000,
    mode: 'http-bridge',
    workspaceCwd: '/work/demo',
    qwenCodeVersion: '0.9.0',
  },
  security: {
    tokenConfigured: true,
    requireAuth: false,
    loopbackBind: true,
    allowOriginConfigured: false,
    allowOriginMode: 'default',
    sessionShellCommandEnabled: false,
  },
  limits: {
    maxSessions: 8,
    maxPendingPromptsPerSession: 5,
    listenerMaxConnections: null,
    eventRingSize: 1024,
    eventRingMaxBytes: 8 * 1024 * 1024,
    promptDeadlineMs: 120_000,
    writerIdleTimeoutMs: null,
    channelIdleTimeoutMs: 60_000,
    sessionIdleTimeoutMs: 300_000,
    acpConnectionCap: null,
  },
  capabilities: {
    protocolVersions: { serve: 1 },
    features: ['daemon_status', 'session_events'],
  },
  runtime: baseRuntime,
};

// The only error in these fixtures is the disk reading itself, so the toolbar
// badge tracks disk freshness alone (no unrelated full-only issue to mask it).
const criticalDiskIssue = {
  code: 'daemon_disk_critical',
  severity: 'error',
  message: DISK_ISSUE_MESSAGE,
};

const criticalMount = {
  deviceKey: 'dev:1',
  probePath: '/home/dev',
  paths: ['/home/dev/.qwen'],
  roles: ['qwen_home'],
  level: 'critical',
  reason: 'bytes',
  freeBytes: 420 * 1024 ** 2,
  totalBytes: 200 * GIB,
  freeRatio: (420 * 1024 ** 2) / (200 * GIB),
  freeInodes: null,
  totalInodes: null,
  freeInodeRatio: null,
  warnEnterBytes: 5 * GIB,
  warnExitBytes: 6 * GIB,
  critEnterBytes: 1 * GIB,
  critExitBytes: 1.5 * GIB,
  warnEnterInodes: null,
  warnExitInodes: null,
  critEnterInodes: null,
  critExitInodes: null,
};

type HookState = {
  report: unknown;
  loading: boolean;
  error: Error | undefined;
};

let summaryState: HookState;
let fullState: HookState;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'http://localhost:4170',
    status: 'connected',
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
          ...fullState,
          data: fullState.report,
          reload: vi.fn(async () => undefined),
        }
      : {
          ...summaryState,
          data: summaryState.report,
          reload: vi.fn(async () => undefined),
        },
}));

vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

const { DaemonStatusDialog } = await import('./DaemonStatusDialog');
const { StandaloneContext } = await import('../../config/standalone');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mountDialog(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StandaloneContext.Provider value>
        <I18nProvider language="en">
          <DaemonStatusDialog />
        </I18nProvider>
      </StandaloneContext.Provider>,
    );
  });
}

function topBadgeText(): string | undefined {
  return Array.from(container!.querySelectorAll('span'))
    .map((s) => s.textContent?.trim() ?? '')
    .find(
      (label) => label === 'OK' || label === 'Warning' || label === 'Error',
    );
}

function fullWithCriticalDisk(generatedAt: string) {
  return {
    ...baseReport,
    detail: 'full',
    generatedAt,
    status: 'error',
    issues: [criticalDiskIssue],
    runtime: {
      ...baseRuntime,
      diskSpace: {
        enabled: true,
        level: 'critical',
        sampledAtMs: Date.parse('2026-12-11T08:00:00.000Z'),
        mounts: [criticalMount],
      },
    },
  };
}

function summaryWithDisk(
  generatedAt: string,
  diskSpace: Record<string, unknown>,
) {
  return {
    ...baseReport,
    generatedAt,
    runtime: { ...baseRuntime, diskSpace },
  };
}

beforeEach(() => {
  summaryState = { report: undefined, loading: false, error: undefined };
  fullState = { report: undefined, loading: false, error: undefined };
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('DaemonStatusDialog disk-space freshness arbitration', () => {
  it('keeps the critical row and Error badge while the fresher summary has never sampled', () => {
    fullState = {
      report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: summaryWithDisk('2026-12-11T08:01:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: 0,
        mounts: [],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    // An initial ok/0 snapshot is absence of evidence, not evidence of recovery.
    expect(container!.textContent).toContain(DISK_ISSUE_MESSAGE);
    expect(topBadgeText()).toBe('Error');
  });

  it('clears the row once a strictly fresher summary carries a completed sample', () => {
    fullState = {
      report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: summaryWithDisk('2026-12-11T08:02:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: Date.parse('2026-12-11T08:02:00.000Z'),
        mounts: [{ ...criticalMount, level: 'ok', reason: null }],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).not.toContain(DISK_ISSUE_MESSAGE);
    expect(topBadgeText()).toBe('OK');
  });

  it('clears only the disk row when the full report keeps an unrelated error', () => {
    // Recovery evidence must not launder other failures: the disk row goes
    // away, the retained full-only error keeps the badge at Error.
    const unrelatedError = {
      code: 'preflight_error',
      severity: 'error',
      section: 'workspace.preflight',
      message: 'preflight failed: node version too old',
    };
    fullState = {
      report: {
        ...fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
        issues: [criticalDiskIssue, unrelatedError],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: summaryWithDisk('2026-12-11T08:03:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: Date.parse('2026-12-11T08:03:00.000Z'),
        mounts: [{ ...criticalMount, level: 'ok', reason: null }],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).not.toContain(DISK_ISSUE_MESSAGE);
    expect(container!.textContent).toContain(unrelatedError.message);
    expect(topBadgeText()).toBe('Error');
  });

  it('keeps a stale overload row while the load monitor has not sampled yet', () => {
    // After a daemon restart the first summary reports overloaded:false with
    // sampledAtMs 0; that must not read as recovery against a retained
    // system_overloaded row from the previous process.
    fullState = {
      report: {
        ...baseReport,
        detail: 'full',
        generatedAt: '2026-12-11T08:00:00.000Z',
        status: 'warning',
        issues: [overloadIssue],
        runtime: {
          ...baseRuntime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.5,
            eventLoopLagP99Ms: 400,
            sampledAtMs: Date.parse('2026-12-11T07:00:00.000Z'),
          },
        },
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...baseReport,
        generatedAt: '2026-12-11T08:01:00.000Z',
        runtime: {
          ...baseRuntime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0,
            eventLoopLagP99Ms: 0,
            sampledAtMs: 0,
          },
        },
      },
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).toContain(OVERLOAD_ISSUE_MESSAGE);
    expect(topBadgeText()).toBe('Warning');
  });

  it('clears a stale overload row once the load monitor has sampled', () => {
    fullState = {
      report: {
        ...baseReport,
        detail: 'full',
        generatedAt: '2026-12-11T08:00:00.000Z',
        status: 'warning',
        issues: [overloadIssue],
        runtime: {
          ...baseRuntime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.5,
            eventLoopLagP99Ms: 400,
            sampledAtMs: Date.parse('2026-12-11T07:00:00.000Z'),
          },
        },
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...baseReport,
        generatedAt: '2026-12-11T08:02:00.000Z',
        runtime: {
          ...baseRuntime,
          loadAdmission: {
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.2,
            eventLoopLagP99Ms: 10,
            sampledAtMs: Date.parse('2026-12-11T08:02:00.000Z'),
          },
        },
      },
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).not.toContain(OVERLOAD_ISSUE_MESSAGE);
    expect(topBadgeText()).toBe('OK');
  });

  it('still clears a stale overload row when load admission is disabled', () => {
    fullState = {
      report: {
        ...baseReport,
        detail: 'full',
        generatedAt: '2026-12-11T08:00:00.000Z',
        status: 'warning',
        issues: [overloadIssue],
        runtime: {
          ...baseRuntime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.5,
            eventLoopLagP99Ms: 400,
            sampledAtMs: Date.parse('2026-12-11T07:00:00.000Z'),
          },
        },
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...baseReport,
        generatedAt: '2026-12-11T08:03:00.000Z',
        runtime: {
          ...baseRuntime,
          // DISABLED_LOAD_ADMISSION_SNAPSHOT also has sampledAtMs 0; the guard
          // must not require a sample to let this daemon clear its stale row.
          loadAdmission: {
            enabled: false,
            overloaded: false,
            reason: null,
            loadRatio: 0,
            eventLoopLagP99Ms: 0,
            sampledAtMs: 0,
          },
        },
      },
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).not.toContain(OVERLOAD_ISSUE_MESSAGE);
    expect(topBadgeText()).toBe('OK');
  });
});
