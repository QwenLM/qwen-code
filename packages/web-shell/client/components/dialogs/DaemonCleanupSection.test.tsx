// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonCleanupReport,
  DaemonCleanupRunRequest,
  DaemonCleanupRunResponse,
  DaemonCleanupSnapshot,
  DaemonCleanupStatusResponse,
  DaemonDiskSpaceSnapshot,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  DaemonCleanupSection,
  type DaemonCleanupClient,
} from './DaemonCleanupSection';
import { DiskSpaceDiagnosticsCard } from './DiskSpaceDiagnosticsCard';
import { getDaemonDiskCopy } from './daemon-disk-copy';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const baseCleanup: DaemonCleanupSnapshot = {
  enabled: true,
  running: false,
  intervalMs: 86_400_000,
  lastRun: {
    reason: 'scheduled',
    startedAt: '2026-12-16T00:00:00.000Z',
    finishedAt: '2026-12-16T00:00:05.000Z',
    durationMs: 5000,
    totalRemoved: 12,
    totalReclaimedBytes: 3 * 1024 * 1024,
    totalErrors: 0,
  },
};

const allCategories = ['tool-results', 'updates', 'agent-worktrees'] as const;

function makePreviewReport(): DaemonCleanupReport {
  return {
    dryRun: true,
    reason: 'manual',
    startedAt: '2026-12-17T00:00:00.000Z',
    finishedAt: '2026-12-17T00:00:01.000Z',
    durationMs: 1000,
    totalRemoved: 2,
    totalReclaimedBytes: 2 * 1024 * 1024,
    totalErrors: 1,
    categories: [
      {
        category: 'tool-results',
        removed: 2,
        reclaimedBytes: 2 * 1024 * 1024,
        errors: 1,
      },
      {
        category: 'updates',
        removed: 0,
        reclaimedBytes: 0,
        errors: 0,
        skipped: true,
        skipReason: 'not configured',
      },
    ],
  };
}

function makeResultReport(): DaemonCleanupReport {
  return {
    ...makePreviewReport(),
    dryRun: false,
    totalRemoved: 5,
    totalReclaimedBytes: 5 * 1024 * 1024,
    totalErrors: 0,
    categories: [
      {
        category: 'agent-worktrees',
        removed: 5,
        reclaimedBytes: 5 * 1024 * 1024,
        errors: 0,
      },
    ],
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: ReactNode): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function button(selector: string): HTMLButtonElement {
  const el = container!.querySelector<HTMLButtonElement>(selector);
  if (!el) throw new Error(`Missing button: ${selector}`);
  return el;
}

beforeEach(() => {
  container = null;
  root = null;
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('DaemonCleanupSection status display', () => {
  it('shows automatic cleanup status and last-run summary', () => {
    mount(<DaemonCleanupSection cleanup={baseCleanup} />);
    const text = container!.textContent ?? '';
    expect(text).toContain('Automatic cleanup');
    expect(text).toContain('Enabled');
    expect(text).toContain('Idle');
    expect(text).toContain('1d 0h 0m');
    expect(text).toContain('Scheduled · 2026-12-16T00:00:05.000Z');
    expect(text).toContain('Removed12');
    expect(text).toContain('Reclaimed3.0 MB');
    expect(text).toContain('Errors0');
    expect(
      container!.querySelector('[data-daemon-cleanup-dry-run]'),
    ).toBeNull();
  });

  it('renders nothing and skips the status request when older daemons omit runtime.cleanup', () => {
    const getDaemonCleanupStatus = vi.fn();
    mount(
      <DaemonCleanupSection
        client={{ getDaemonCleanupStatus, runDaemonCleanup: vi.fn() }}
      />,
    );
    expect(container!.textContent).toBe('');
    expect(getDaemonCleanupStatus).not.toHaveBeenCalled();
  });

  it('shows never-run state when cleanup has no last run', () => {
    mount(
      <DaemonCleanupSection
        cleanup={{
          enabled: false,
          running: true,
          intervalMs: 3_600_000,
          lastRun: null,
        }}
      />,
    );
    const text = container!.textContent ?? '';
    expect(text).toContain('Disabled');
    expect(text).toContain('Running');
    expect(text).toContain('Never');
    expect(text).toContain('1h 0m 0s');
  });
});

describe('DaemonCleanupSection manual controls', () => {
  function makeClient(status: DaemonCleanupStatusResponse) {
    const runDaemonCleanup = vi.fn(
      async (
        request?: DaemonCleanupRunRequest,
      ): Promise<DaemonCleanupRunResponse> => {
        const cleanup =
          request?.dryRun === true ? makePreviewReport() : makeResultReport();
        return {
          cleanup,
          cleanupStatus: { ...baseCleanup, running: false },
        };
      },
    );
    const getDaemonCleanupStatus = vi.fn(async () => status);
    const client: DaemonCleanupClient = {
      getDaemonCleanupStatus,
      runDaemonCleanup,
    };
    return { client, getDaemonCleanupStatus, runDaemonCleanup };
  }

  it('defaults to all server categories, previews with dry run, and requires confirmation after showing the preview estimate', async () => {
    const status: DaemonCleanupStatusResponse = {
      categories: [...allCategories],
      cleanupStatus: baseCleanup,
    };
    const { client, runDaemonCleanup } = makeClient(status);
    const onComplete = vi.fn();
    mount(
      <DaemonCleanupSection
        cleanup={baseCleanup}
        client={client}
        onCleanupComplete={onComplete}
      />,
    );
    await flush();

    const boxes = Array.from(
      container!.querySelectorAll<HTMLInputElement>(
        '[data-daemon-cleanup-category]',
      ),
    );
    expect(boxes.map((box) => box.dataset['daemonCleanupCategory'])).toEqual([
      'tool-results',
      'updates',
      'agent-worktrees',
    ]);
    expect(boxes.every((box) => box.checked)).toBe(true);

    act(() => button('[data-daemon-cleanup-dry-run]').click());
    await flush();
    expect(runDaemonCleanup).toHaveBeenCalledTimes(1);
    expect(runDaemonCleanup.mock.calls[0]?.[0]).toEqual({
      dryRun: true,
      categories: [...allCategories],
    });
    let text = container!.textContent ?? '';
    expect(text).toContain('Dry-run preview');
    expect(text).toContain('2 removed · 2.0 MB reclaimed · 1 errors');
    expect(text).toContain('Skipped: not configured');
    expect(onComplete).not.toHaveBeenCalled();

    act(() => button('[data-daemon-cleanup-run]').click());
    expect(runDaemonCleanup).toHaveBeenCalledTimes(1);
    text = container!.textContent ?? '';
    expect(text).toContain('Confirm cleanup');
    expect(text).toContain(
      'Last dry run estimated 2.0 MB reclaimable across 2 item(s).',
    );

    act(() => button('[data-daemon-cleanup-confirm-run]').click());
    await flush();
    expect(runDaemonCleanup).toHaveBeenCalledTimes(2);
    expect(runDaemonCleanup.mock.calls[1]?.[0]).toEqual({
      dryRun: false,
      categories: [...allCategories],
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    text = container!.textContent ?? '';
    expect(text).toContain('Cleanup result');
    expect(text).toContain('5 removed · 5.0 MB reclaimed · 0 errors');
    expect(
      container!.querySelector('[data-daemon-cleanup-confirm]'),
    ).toBeNull();
    expect(
      container!.querySelector(
        '[data-daemon-cleanup-report][data-dry-run="true"]',
      ),
    ).toBeNull();
  });

  it('uses only the categories declared by the daemon and drops unchecked ones from the request', async () => {
    const status: DaemonCleanupStatusResponse = {
      categories: ['updates', 'tool-results'],
      cleanupStatus: baseCleanup,
    };
    const { client, runDaemonCleanup } = makeClient(status);
    mount(<DaemonCleanupSection cleanup={baseCleanup} client={client} />);
    await flush();

    const boxes = Array.from(
      container!.querySelectorAll<HTMLInputElement>(
        '[data-daemon-cleanup-category]',
      ),
    );
    expect(boxes.map((box) => box.dataset['daemonCleanupCategory'])).toEqual([
      'updates',
      'tool-results',
    ]);
    act(() => boxes[1]!.click());
    await flush();
    act(() => button('[data-daemon-cleanup-dry-run]').click());
    await flush();
    expect(runDaemonCleanup).toHaveBeenCalledWith({
      dryRun: true,
      categories: ['updates'],
    });
  });

  it('disables repeat actions while the daemon reports cleanup running', async () => {
    const status: DaemonCleanupStatusResponse = {
      categories: [...allCategories],
      cleanupStatus: baseCleanup,
    };
    const { client, runDaemonCleanup } = makeClient(status);
    mount(
      <DaemonCleanupSection
        cleanup={{ ...baseCleanup, running: true }}
        client={client}
      />,
    );
    await flush();
    expect(button('[data-daemon-cleanup-dry-run]').disabled).toBe(true);
    expect(button('[data-daemon-cleanup-run]').disabled).toBe(true);
    const boxes = Array.from(
      container!.querySelectorAll<HTMLInputElement>(
        '[data-daemon-cleanup-category]',
      ),
    );
    expect(boxes.every((box) => box.disabled)).toBe(true);
    runDaemonCleanup.mockClear();
    act(() => {
      button('[data-daemon-cleanup-dry-run]').click();
      button('[data-daemon-cleanup-run]').click();
    });
    await flush();
    expect(runDaemonCleanup).not.toHaveBeenCalled();
  });

  it('guards against duplicate clicks while a request is in flight', async () => {
    const status: DaemonCleanupStatusResponse = {
      categories: [...allCategories],
      cleanupStatus: baseCleanup,
    };
    const { client, runDaemonCleanup } = makeClient(status);
    let resolveRun!: (value: DaemonCleanupRunResponse) => void;
    runDaemonCleanup.mockImplementationOnce(
      () =>
        new Promise<DaemonCleanupRunResponse>((resolve) => {
          resolveRun = resolve;
        }),
    );
    mount(<DaemonCleanupSection cleanup={baseCleanup} client={client} />);
    await flush();

    act(() => {
      button('[data-daemon-cleanup-dry-run]').click();
      button('[data-daemon-cleanup-dry-run]').click();
    });
    expect(runDaemonCleanup).toHaveBeenCalledTimes(1);
    expect(button('[data-daemon-cleanup-dry-run]').disabled).toBe(true);
    await act(async () => {
      resolveRun({
        cleanup: makePreviewReport(),
        cleanupStatus: { ...baseCleanup, running: false },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(button('[data-daemon-cleanup-dry-run]').disabled).toBe(false);
  });

  it('shows primary-connection guidance when the status request returns 403', async () => {
    const status = vi.fn(async () => {
      throw Object.assign(new Error('forbidden'), {
        status: 403,
        body: { code: 'cleanup_connection_unsupported' },
      });
    });
    const client: DaemonCleanupClient = {
      getDaemonCleanupStatus: status,
      runDaemonCleanup: vi.fn(async () => ({
        cleanup: makePreviewReport(),
        cleanupStatus: baseCleanup,
      })),
    };
    mount(<DaemonCleanupSection cleanup={baseCleanup} client={client} />);
    await flush();
    expect(status).toHaveBeenCalledTimes(1);
    expect(
      container!.querySelector('[data-daemon-cleanup-error]')?.textContent,
    ).toBe(
      'Cleanup requires the primary daemon connection and its runtime credential.',
    );
  });

  it('does not mislabel an unrelated 403 error as a primary-connection cleanup error', async () => {
    const status: DaemonCleanupStatusResponse = {
      categories: [...allCategories],
      cleanupStatus: baseCleanup,
    };
    const { client, runDaemonCleanup } = makeClient(status);
    runDaemonCleanup.mockRejectedValueOnce(
      Object.assign(new Error('forbidden'), {
        status: 403,
        body: { code: 'auth_required' },
      }),
    );
    mount(<DaemonCleanupSection cleanup={baseCleanup} client={client} />);
    await flush();
    act(() => button('[data-daemon-cleanup-dry-run]').click());
    await flush();
    expect(
      container!.querySelector('[data-daemon-cleanup-error]')?.textContent,
    ).toBe('Cleanup failed: forbidden');
  });

  it.each([
    [
      403,
      'cleanup_connection_unsupported',
      'Cleanup requires the primary daemon connection and its runtime credential.',
    ],
    [
      409,
      'cleanup_in_progress',
      'A cleanup pass is already running. Wait for it to finish and try again.',
    ],
  ] as const)(
    'explains HTTP %s %s cleanup errors',
    async (statusCode, code, expected) => {
      const status: DaemonCleanupStatusResponse = {
        categories: [...allCategories],
        cleanupStatus: baseCleanup,
      };
      const { client, runDaemonCleanup } = makeClient(status);
      runDaemonCleanup.mockRejectedValueOnce(
        Object.assign(new Error('cleanup refused'), {
          status: statusCode,
          body: { code },
        }),
      );
      mount(<DaemonCleanupSection cleanup={baseCleanup} client={client} />);
      await flush();
      act(() => button('[data-daemon-cleanup-dry-run]').click());
      await flush();
      const alert = container!.querySelector('[data-daemon-cleanup-error]');
      expect(alert?.textContent).toBe(expected);
    },
  );
});

describe('DiskSpaceDiagnosticsCard cleanup integration', () => {
  const diskSpace: DaemonDiskSpaceSnapshot = {
    enabled: true,
    level: 'warning',
    sampledAtMs: 1_000,
    mounts: [],
  };

  it('shows cleanup status and only renders the worktree shortcut when a handler is provided', () => {
    const onOpenWorktrees = vi.fn();
    mount(
      <DiskSpaceDiagnosticsCard
        diskSpace={diskSpace}
        language="en"
        copy={getDaemonDiskCopy('en')}
        cleanup={baseCleanup}
        onOpenWorktrees={onOpenWorktrees}
      />,
    );
    const text = container!.textContent ?? '';
    expect(text).toContain('Automatic cleanup');
    expect(text).toContain('Scheduled · 2026-12-16T00:00:05.000Z');
    const shortcut = button('[data-daemon-cleanup-open-worktrees]');
    expect(shortcut.textContent).toBe('Clean up worktrees');
    act(() => shortcut.click());
    expect(onOpenWorktrees).toHaveBeenCalledTimes(1);
    act(() => root?.unmount());
    container?.remove();

    mount(
      <DiskSpaceDiagnosticsCard
        diskSpace={diskSpace}
        language="en"
        copy={getDaemonDiskCopy('en')}
        cleanup={baseCleanup}
      />,
    );
    expect(
      container!.querySelector('[data-daemon-cleanup-open-worktrees]'),
    ).toBeNull();
    act(() => root?.unmount());
    container?.remove();

    mount(
      <DiskSpaceDiagnosticsCard
        diskSpace={diskSpace}
        language="en"
        copy={getDaemonDiskCopy('en')}
      />,
    );
    expect(container!.querySelector('[data-daemon-disk-cleanup]')).toBeNull();
  });
});
