// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Clipboard-export and rendered-card arms of the freshness arbitration suite.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  baseReport,
  criticalDiskIssue,
  criticalMount,
  DISK_ISSUE_MESSAGE,
  fullWithCriticalDisk,
  fullWithLowDisk,
  GIB,
  LOW_DISK_ISSUE_MESSAGE,
  lowMount,
  OVERLOAD_ISSUE_MESSAGE,
  overloadIssue,
  summaryWithDisk,
  type HookState,
} from './daemon-status-freshness-fixtures';
import { topBadgeText } from './daemon-status-test-fixtures';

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
describe('DaemonStatusDialog freshness export and card surfaces', () => {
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

  it('keeps the critical row and drops the weaker duplicate in copied diagnostics', async () => {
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
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
          .click();
        await Promise.resolve();
      });
      const copied = (writeText.mock.calls[0] as unknown as [string])[0];
      expect(copied).toContain(DISK_ISSUE_MESSAGE);
      expect(copied).not.toContain(LOW_DISK_ISSUE_MESSAGE);
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('renders the freshness evidence on the card, not only in its copied text', () => {
    const t0 = Date.parse('2026-12-11T08:00:00.000Z');
    fullState = { report: undefined, loading: false, error: undefined };
    summaryState = {
      report: summaryWithDisk('2026-12-11T08:05:00.000Z', {
        enabled: true,
        level: 'warning',
        sampledAtMs: t0,
        tickSampledAtMs: t0 + 6 * 3600 * 1000,
        mounts: [{ ...lowMount, sampledAtMs: t0 }],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    const card = container!.querySelector('[data-daemon-disk-card]');
    expect(card).not.toBeNull();
    expect(
      card!
        .querySelector('[data-disk-freshness]')
        ?.getAttribute('data-disk-freshness'),
    ).toBe('stalled');
    expect(card!.querySelector('[data-disk-mount-stale]')).not.toBeNull();
    expect(card!.textContent).toContain('no reading since');
  });

  it('renders both qualifiers on a card for a host that never completed a sample', () => {
    // The localized card path has its own formatter: a stalled host that never
    // completed a sample must keep the partial qualifier there too.
    const t0 = Date.parse('2026-12-11T08:00:00.000Z');
    fullState = { report: undefined, loading: false, error: undefined };
    summaryState = {
      report: summaryWithDisk('2026-12-11T08:05:00.000Z', {
        enabled: true,
        level: 'warning',
        sampledAtMs: 0,
        tickSampledAtMs: t0 + 30_000,
        mounts: [{ ...lowMount, sampledAtMs: t0 }],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    const card = container!.querySelector('[data-daemon-disk-card]');
    expect(card).not.toBeNull();
    expect(
      card!
        .querySelector('[data-disk-freshness]')
        ?.getAttribute('data-disk-freshness'),
    ).toBe('stalledPartial');
    const text = card!.textContent ?? '';
    expect(text).toContain('partial sample');
    expect(text).toContain('no reading since');
  });

  it('marks carried inode figures on the card even when the bytes were re-read', () => {
    const t0 = Date.parse('2026-12-11T08:00:00.000Z');
    const tick = t0 + 6 * 3600 * 1000;
    fullState = { report: undefined, loading: false, error: undefined };
    summaryState = {
      report: summaryWithDisk('2026-12-11T14:00:00.000Z', {
        enabled: true,
        level: 'warning',
        sampledAtMs: tick,
        tickSampledAtMs: tick,
        mounts: [
          {
            ...lowMount,
            sampledAtMs: tick,
            inodesSampledAtMs: t0,
            freeInodes: 20_000,
            totalInodes: 2_000_000,
            freeInodeRatio: 0.01,
            warnEnterInodes: 50_000,
            warnExitInodes: 60_000,
            critEnterInodes: 10_000,
            critExitInodes: 15_000,
            reason: 'inodes',
          },
        ],
      }),
      loading: false,
      error: undefined,
    };

    mountDialog();

    const card = container!.querySelector('[data-daemon-disk-card]');
    expect(card).not.toBeNull();
    // Bytes are fresh, so the byte marker must NOT fire...
    expect(card!.querySelector('[data-disk-mount-stale]')).toBeNull();
    // ...but the carried inode figures must be marked.
    const inodeMarker = card!.querySelector('[data-disk-mount-inodes-stale]');
    expect(inodeMarker).not.toBeNull();
    expect(inodeMarker!.textContent).toContain('2026-12-11T08:00:00.000Z');
  });

  it.each([
    {
      label: 'an unsampled daemon-tree snapshot',
      unrevalidated: {
        enabled: true,
        level: 'ok' as const,
        source: 'daemon_tree' as const,
        scope: 'daemon_tree' as const,
        usedBytes: 0,
        availableBytes: 0,
        totalBytes: 0,
        usedRatio: 0,
        sampledAtMs: 0,
      },
    },
    {
      label: 'an enabled but unsampled host snapshot',
      unrevalidated: {
        enabled: true,
        level: 'ok' as const,
        source: 'meminfo' as const,
        scope: 'host' as const,
        usedBytes: 0,
        availableBytes: 0,
        totalBytes: 0,
        usedRatio: 0,
        sampledAtMs: 0,
      },
    },
  ])(
    'retains a cached host-memory alert while the fresher summary only has $label',
    async ({ unrevalidated }) => {
      const writeText = vi.fn(async () => undefined);
      const originalClipboard = navigator.clipboard;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      const hostIssue = {
        code: 'daemon_host_memory_critical' as const,
        severity: 'error' as const,
        message:
          'Host memory is critically low (94% used, 4.0 GB available of 64.0 GB).',
      };
      fullState = {
        report: {
          ...baseReport,
          detail: 'full',
          generatedAt: '2026-12-11T08:00:00.000Z',
          status: 'error',
          issues: [hostIssue],
        },
        loading: false,
        error: undefined,
      };
      const summaryWithHost = (
        hostMemory: NonNullable<typeof baseReport.runtime.hostMemory>,
      ) => ({
        ...baseReport,
        generatedAt: '2026-12-11T08:05:00.000Z',
        status: 'ok' as const,
        issues: [],
        runtime: { ...baseReport.runtime, hostMemory },
      });
      summaryState = {
        report: summaryWithHost(unrevalidated),
        loading: false,
        error: undefined,
      };
      try {
        mountDialog();
        expect(container!.textContent).toContain(hostIssue.message);
        expect(topBadgeText(container!)).toBe('Error');
        await act(async () => {
          container!
            .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
            .click();
          await Promise.resolve();
        });
        expect((writeText.mock.calls[0] as unknown as [string])[0]).toContain(
          'daemon_host_memory_critical',
        );

        act(() => root!.unmount());
        root = null;
        container?.remove();
        container = null;
        summaryState = {
          report: summaryWithHost({
            enabled: true,
            level: 'ok',
            source: 'meminfo',
            scope: 'host',
            usedBytes: 32 * GIB,
            availableBytes: 32 * GIB,
            totalBytes: 64 * GIB,
            usedRatio: 0.5,
            sampledAtMs: 5_000,
          }),
          loading: false,
          error: undefined,
        };
        mountDialog();
        expect(container!.textContent).not.toContain(hostIssue.message);
        await act(async () => {
          container!
            .querySelector<HTMLButtonElement>('[data-daemon-copy-diagnostics]')!
            .click();
          await Promise.resolve();
        });
        expect(
          (writeText.mock.calls[1] as unknown as [string])[0],
        ).not.toContain('daemon_host_memory_critical');
      } finally {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: originalClipboard,
        });
      }
    },
  );
});
