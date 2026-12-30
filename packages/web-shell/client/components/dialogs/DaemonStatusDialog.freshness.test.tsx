// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Freshness arbitration for disk-space AND load-admission. Fixtures live in
// daemon-status-freshness-fixtures.ts; clipboard/card arms live in the sibling
// DaemonStatusDialog.freshness.export.test.tsx.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { topBadgeText } from './daemon-status-test-fixtures';
import {
  baseReport,
  criticalDiskIssue,
  DISK_ISSUE_MESSAGE,
  fullWithCriticalDisk,
  fullWithLowDisk,
  GIB,
  healthyMount,
  healthyInodeMount,
  LOW_DISK_ISSUE_MESSAGE,
  lowMount,
  OVERLOAD_ISSUE_MESSAGE,
  overloadIssue,
  summaryWithDisk,
  type HookState,
} from './daemon-status-freshness-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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

  it('keeps a cached critical row when an incomplete tick only resolves a warning', () => {
    // A fresher, less-severe reading of the SAME mount cannot displace the
    // cached critical row until a complete sample lands.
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

  it.each([
    'daemon_fd_high',
    'daemon_fd_critical',
    'daemon_inotify_high',
    'daemon_inotify_critical',
    'daemon_process_tree_memory_high',
    'daemon_process_tree_memory_critical',
    'daemon_acp_rpc_timeouts_high',
  ])('replaces a cached %s row that the fresher summary re-derives', (code) => {
    const staleIssue = {
      code,
      severity: 'warning',
      message: `stale ${code} pressure row`,
    };
    const freshIssue = {
      code,
      severity: 'warning',
      message: `fresh ${code} pressure row`,
    };
    fullState = {
      report: {
        ...fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
        issues: [criticalDiskIssue, staleIssue],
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
        issues: [freshIssue],
      },
      loading: false,
      error: undefined,
    };

    mountDialog();

    const text = container!.textContent ?? '';
    expect(text).toContain(freshIssue.message);
    expect(text).not.toContain(staleIssue.message);
  });

  it('suppresses the cached warning row when an incomplete tick resolves the same severity', () => {
    // Equality side of the severity boundary: the localized warning card already
    // reports this filesystem, so the raw English row must not sit beside it.
    fullState = {
      report: fullWithLowDisk('2026-12-11T08:00:00.000Z'),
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

    expect(container!.textContent).not.toContain(LOW_DISK_ISSUE_MESSAGE);
    expect(container!.querySelector('[data-daemon-disk-card]')).not.toBeNull();
  });

  it('keeps the cached critical row when a later tick carried every device', () => {
    // sampledAtMs is a lifetime sentinel: a completed sample long ago must not
    // make THIS carried tick count as re-verification.
    fullState = {
      report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: {
        ...summaryWithDisk('2026-12-11T08:05:00.000Z', {
          enabled: true,
          level: 'warning',
          sampledAtMs: Date.parse('2026-12-11T08:00:00.000Z'),
          tickSampledAtMs: Date.parse('2026-12-11T08:05:00.000Z'),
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

  it('still clears the cached row when a genuine complete warning tick lands', () => {
    fullState = {
      report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
      loading: false,
      error: undefined,
    };
    const completeAt = Date.parse('2026-12-11T08:06:00.000Z');
    summaryState = {
      report: {
        ...summaryWithDisk('2026-12-11T08:06:00.000Z', {
          enabled: true,
          level: 'warning',
          sampledAtMs: completeAt,
          tickSampledAtMs: completeAt,
          mounts: [{ ...lowMount, sampledAtMs: completeAt }],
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

    expect(container!.textContent).not.toContain(DISK_ISSUE_MESSAGE);
  });

  it('keeps the cached critical row when an ok tick carried every mount', () => {
    // R1-8's guard: a completed sample once happened, but THIS tick carried.
    const t0 = Date.parse('2026-12-11T08:00:00.000Z');
    fullState = {
      report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: summaryWithDisk('2026-12-11T08:02:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: t0,
        tickSampledAtMs: t0 + 60_000,
        mounts: [{ ...healthyMount, sampledAtMs: t0 }],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).toContain(DISK_ISSUE_MESSAGE);
    expect(badge()).toBe('Error');
  });

  it('clears the cached row when every mount was re-read even if the sentinel is frozen', () => {
    // One target can never resolve, so the aggregate sentinel never advances;
    // the alerting device itself was re-read healthy on this tick.
    const t0 = Date.parse('2026-12-11T08:00:00.000Z');
    const tick = t0 + 60_000;
    fullState = {
      report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: summaryWithDisk('2026-12-11T08:02:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: t0,
        tickSampledAtMs: tick,
        mounts: [{ ...healthyMount, sampledAtMs: tick }],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).not.toContain(DISK_ISSUE_MESSAGE);
    expect(badge()).toBe('OK');
  });

  it('keeps the cached critical row when a bytes-only re-read carried the inode figures', () => {
    // `carryInodes` emits exactly this shape: bytes re-read this tick, inode
    // figures retained from t0 with their own older stamp, and an unresolved
    // sibling freezing the aggregate sentinel. Only the inode half of the
    // tick-fresh conjunct stands between this and clearing an inode alert
    // nothing re-verified.
    const t0 = Date.parse('2026-12-11T08:00:00.000Z');
    const tick = t0 + 60_000;
    fullState = {
      report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: summaryWithDisk('2026-12-11T08:02:00.000Z', {
        enabled: true,
        level: 'warning',
        sampledAtMs: t0,
        tickSampledAtMs: tick,
        mounts: [
          {
            ...healthyInodeMount,
            level: 'warning',
            reason: 'inodes',
            freeInodes: 20_000,
            freeInodeRatio: 20_000 / 2_000_000,
            sampledAtMs: tick,
            inodesSampledAtMs: t0,
          },
        ],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).toContain(DISK_ISSUE_MESSAGE);
    expect(badge()).toBe('Error');
  });

  it('clears the cached row once the carried inode figures are genuinely re-read', () => {
    // Same shape as above with the inode stamp moved onto this tick: now every
    // figure was re-read, so the tick is re-verification and the row clears.
    const t0 = Date.parse('2026-12-11T08:00:00.000Z');
    const tick = t0 + 60_000;
    fullState = {
      report: fullWithCriticalDisk('2026-12-11T08:00:00.000Z'),
      loading: false,
      error: undefined,
    };
    summaryState = {
      report: summaryWithDisk('2026-12-11T08:02:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: t0,
        tickSampledAtMs: tick,
        mounts: [
          {
            ...healthyInodeMount,
            sampledAtMs: tick,
            inodesSampledAtMs: tick,
          },
        ],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    expect(container!.textContent).not.toContain(DISK_ISSUE_MESSAGE);
    expect(badge()).toBe('OK');
  });

  it('accepts a producer-emittable ok reading between the entry and exit thresholds', () => {
    const t0 = Date.parse('2026-12-11T08:00:00.000Z');
    const betweenBands = { ...healthyMount, freeBytes: 5.5 * GIB };
    // The producer returns ok once freeBytes clears warnEnter (5 GiB).
    expect(() =>
      summaryWithDisk('2026-12-11T08:02:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: t0,
        mounts: [betweenBands],
      }),
    ).not.toThrow();
    // Below the entry threshold the guard must still reject the fixture.
    expect(() =>
      summaryWithDisk('2026-12-11T08:02:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: t0,
        mounts: [{ ...healthyMount, freeBytes: 4 * GIB }],
      }),
    ).toThrow();
    // The inode half is reachable with an inode-reporting healthy mount.
    expect(() =>
      summaryWithDisk('2026-12-11T08:02:00.000Z', {
        enabled: true,
        level: 'ok',
        sampledAtMs: t0,
        mounts: [healthyInodeMount],
      }),
    ).not.toThrow();
  });
});
