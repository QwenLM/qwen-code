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
import type {
  DaemonDiskSpaceMountSnapshot,
  DaemonDiskSpaceSnapshot,
  DaemonStatusReport,
} from '@qwen-code/web-shell';
import { I18nProvider } from '../../i18n';
import {
  makeDaemonStatusReport,
  topBadgeText,
} from './daemon-status-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const baseReport = makeDaemonStatusReport();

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

// The only error in these fixtures is the disk reading itself, so the toolbar
// badge tracks disk freshness alone (no unrelated full-only issue to mask it).
const criticalDiskIssue = {
  code: 'daemon_disk_critical',
  severity: 'error',
  message: DISK_ISSUE_MESSAGE,
};

const criticalMount: DaemonDiskSpaceMountSnapshot = {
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

// Warning-level reading on the same mount: inside [critExit, warnEnter), which
// is what the producer emits alongside a `daemon_disk_low` row.
const lowMount: DaemonDiskSpaceMountSnapshot = {
  ...criticalMount,
  level: 'warning',
  reason: 'bytes',
  freeBytes: 2.1 * GIB,
  freeRatio: (2.1 * GIB) / (200 * GIB),
};

const LOW_DISK_ISSUE_MESSAGE = 'Disk space low on /home/dev (2.1 GB free).';

// Post-recovery reading above warnExitBytes (6 GiB) on the same 200 GiB mount,
// matching what the real disk-space monitor emits once free space recovers.
const healthyMount: DaemonDiskSpaceMountSnapshot = {
  ...criticalMount,
  level: 'ok',
  reason: null,
  freeBytes: 20 * GIB,
  freeRatio: (20 * GIB) / (200 * GIB),
};

type HookState = {
  report: DaemonStatusReport | undefined;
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

function badge(): string | undefined {
  return topBadgeText(container!);
}

function fullWithCriticalDisk(generatedAt: string) {
  return {
    ...baseReport,
    detail: 'full',
    generatedAt,
    status: 'error',
    issues: [criticalDiskIssue],
    runtime: {
      ...baseReport.runtime,
      diskSpace: {
        enabled: true,
        level: 'critical',
        sampledAtMs: Date.parse('2026-12-11T08:00:00.000Z'),
        mounts: [criticalMount],
      },
    },
  };
}

// A full report whose warning row and warning snapshot come from one reading,
// so the pair is one the producer can actually emit.
function fullWithLowDisk(generatedAt: string) {
  return {
    ...baseReport,
    detail: 'full',
    generatedAt,
    status: 'warning',
    issues: [
      {
        code: 'daemon_disk_low',
        severity: 'warning',
        message: LOW_DISK_ISSUE_MESSAGE,
      },
    ],
    runtime: {
      ...baseReport.runtime,
      diskSpace: {
        enabled: true,
        level: 'warning',
        sampledAtMs: Date.parse('2026-12-11T08:00:00.000Z'),
        mounts: [lowMount],
      },
    },
  };
}

function summaryWithDisk(
  generatedAt: string,
  diskSpace: DaemonDiskSpaceSnapshot,
) {
  for (const mount of diskSpace.mounts) {
    if (mount.level === 'ok') {
      // Pin fixture fidelity: a producer-emitted `ok` reading after recovery
      // must clear the byte (and measured inode) hysteresis exit thresholds.
      expect(mount.freeBytes).toBeGreaterThanOrEqual(mount.warnExitBytes);
      if (mount.freeInodes !== null && mount.warnExitInodes !== null) {
        expect(mount.freeInodes).toBeGreaterThanOrEqual(mount.warnExitInodes);
      }
    }
  }
  return {
    ...baseReport,
    generatedAt,
    runtime: { ...baseReport.runtime, diskSpace },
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
    expect(badge()).toBe('Error');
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
        mounts: [healthyMount],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).not.toContain(DISK_ISSUE_MESSAGE);
    expect(badge()).toBe('OK');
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
        mounts: [healthyMount],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).not.toContain(DISK_ISSUE_MESSAGE);
    expect(container!.textContent).toContain(unrelatedError.message);
    expect(badge()).toBe('Error');
  });

  it('still clears a stale disk row when the daemon reports no disk monitor', async () => {
    const writeText = vi.fn(async () => undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      fullState = {
        report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
        loading: false,
        error: undefined,
      };
      // A daemon without a disk monitor omits `runtime.diskSpace` entirely; a
      // live monitor always reports `enabled: true`. This is the shape the
      // producer actually emits, so treating "absent" as retain would red here.
      const runtimeWithoutDisk = { ...baseReport.runtime };
      delete runtimeWithoutDisk.diskSpace;
      expect('diskSpace' in runtimeWithoutDisk).toBe(false);
      summaryState = {
        report: {
          ...baseReport,
          generatedAt: '2026-12-11T08:04:00.000Z',
          runtime: runtimeWithoutDisk,
        },
        loading: false,
        error: undefined,
      };

      mountDialog();

      expect(container!.textContent).not.toContain(DISK_ISSUE_MESSAGE);
      expect(badge()).toBe('OK');

      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
          .click();
        await Promise.resolve();
      });
      const copied = (writeText.mock.calls[0] as unknown as [string])[0];
      expect(copied).not.toContain(DISK_ISSUE_MESSAGE);
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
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
          ...baseReport.runtime,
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
          ...baseReport.runtime,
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
    expect(badge()).toBe('Warning');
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
          ...baseReport.runtime,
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
          ...baseReport.runtime,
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
    expect(badge()).toBe('OK');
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
          ...baseReport.runtime,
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
          ...baseReport.runtime,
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
    expect(badge()).toBe('OK');
  });

  it('retains unsampled disk and overload alerts in clipboard diagnostics export too', async () => {
    const writeText = vi.fn(async () => undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      fullState = {
        report: {
          ...fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
          issues: [criticalDiskIssue, overloadIssue],
          runtime: {
            ...fullWithCriticalDisk('2026-12-11T08:00:00.000Z').runtime,
            loadAdmission: {
              enabled: true,
              overloaded: true,
              reason: 'cpu_load',
              loadRatio: 2.5,
              eventLoopLagP99Ms: 400,
              sampledAtMs: Date.parse('2026-12-11T07:59:00.000Z'),
            },
          },
        },
        loading: false,
        error: undefined,
      };
      const unsampledSummary = summaryWithDisk('2026-12-11T08:01:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: 0,
        mounts: [],
      });
      summaryState = {
        report: {
          ...unsampledSummary,
          runtime: {
            ...unsampledSummary.runtime,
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
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
          .click();
        await Promise.resolve();
      });
      const copied = (writeText.mock.calls[0] as unknown as [string])[0];
      expect(copied).toContain(DISK_ISSUE_MESSAGE);
      expect(copied).toContain(OVERLOAD_ISSUE_MESSAGE);

      // When the partial-tick summary already carries a live disk alert
      // (sampledAtMs 0, level critical), do not also keep an older full-report
      // warning row with a different disk code.
      act(() => root!.unmount());
      root = null;
      container?.remove();
      container = null;
      writeText.mockClear();

      const partialCritMessage =
        'Disk space critically low on /home/dev (420 MB free).';
      fullState = {
        report: fullWithLowDisk('2026-12-11T08:00:00.000Z'),
        loading: false,
        error: undefined,
      };
      summaryState = {
        report: {
          ...summaryWithDisk('2026-12-11T08:01:00.000Z', {
            enabled: true,
            level: 'critical',
            sampledAtMs: 0,
            mounts: [criticalMount],
          }),
          status: 'error',
          issues: [
            {
              code: 'daemon_disk_critical',
              severity: 'error',
              message: partialCritMessage,
            },
          ],
        },
        loading: false,
        error: undefined,
      };
      mountDialog();
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
          .click();
        await Promise.resolve();
      });
      const partialCopied = (writeText.mock.calls[0] as unknown as [string])[0];
      expect(partialCopied).toContain(partialCritMessage);
      expect(partialCopied).not.toContain(LOW_DISK_ISSUE_MESSAGE);
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('keeps a cached critical row when an incomplete tick only resolves a warning', () => {
    // The first tick read /tmp (warning) but never re-read the critical device.
    // Which mount happened to be read first must not downgrade the alert.
    fullState = {
      report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryWithDisk('2026-12-11T08:01:00.000Z', {
          enabled: true,
          level: 'warning',
          sampledAtMs: 0,
          mounts: [lowMount],
        }),
        status: 'warning',
        issues: [
          {
            code: 'daemon_disk_low',
            severity: 'warning',
            message: LOW_DISK_ISSUE_MESSAGE,
          },
        ],
      },
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).toContain(DISK_ISSUE_MESSAGE);
    expect(badge()).toBe('Error');
  });

  it('does not duplicate a cached non-disk row that the fresher summary re-derives', () => {
    // Only disk rows survive an unsampled disk snapshot; every other
    // summary-rederived row must still be replaced, not kept alongside its
    // fresher counterpart.
    const stalePermissions = {
      code: 'pending_permissions',
      severity: 'warning',
      message: '9 permission requests waiting',
    };
    const freshPermissions = {
      code: 'pending_permissions',
      severity: 'warning',
      message: '1 permission request waiting',
    };
    fullState = {
      report: {
        ...fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
        issues: [criticalDiskIssue, stalePermissions],
      },
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryWithDisk('2026-12-11T08:01:00.000Z', {
          enabled: true,
          level: 'ok',
          sampledAtMs: 0,
          mounts: [],
        }),
        issues: [freshPermissions],
      },
      loading: false,
      error: undefined,
    };

    mountDialog();

    const text = container!.textContent ?? '';
    expect(text).toContain(DISK_ISSUE_MESSAGE);
    expect(text).toContain(freshPermissions.message);
    expect(text).not.toContain(stalePermissions.message);
  });

  it('drops a resolved overload row from the export when load admission is disabled', async () => {
    const writeText = vi.fn(async () => undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      fullState = {
        report: {
          ...fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
          issues: [criticalDiskIssue, overloadIssue],
        },
        loading: false,
        error: undefined,
      };
      summaryState = {
        report: {
          ...summaryWithDisk('2026-12-11T08:01:00.000Z', {
            enabled: true,
            level: 'ok',
            sampledAtMs: 0,
            mounts: [],
          }),
          runtime: {
            ...baseReport.runtime,
            diskSpace: {
              enabled: true,
              level: 'ok',
              sampledAtMs: 0,
              mounts: [],
            },
            // Opted out: sampledAtMs stays 0 forever, yet this IS recovery
            // evidence for the retained overload row.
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
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
          .click();
        await Promise.resolve();
      });
      const copied = (writeText.mock.calls[0] as unknown as [string])[0];
      expect(copied).not.toContain(OVERLOAD_ISSUE_MESSAGE);
      // The unsampled disk row is still retained by the same export gate.
      expect(copied).toContain(DISK_ISSUE_MESSAGE);
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });
});
