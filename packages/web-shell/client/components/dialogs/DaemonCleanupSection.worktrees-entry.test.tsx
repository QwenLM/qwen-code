// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { StandaloneContext } from '../../config/standalone';
import { DaemonCleanupSection } from './DaemonCleanupSection';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const baseCleanup = {
  enabled: true,
  running: false,
  intervalMs: 6 * 60 * 60 * 1000,
  lastRunAt: '2026-12-17T08:00:00.000Z',
  lastReason: 'scheduled' as const,
  lastRemovedCount: 2,
  lastReclaimedBytes: 1024 * 1024,
  lastErrorCount: 0,
};

let statusReportState: ReturnType<typeof makeDaemonStatusReport> =
  makeDaemonStatusReport({
    runtime: {
      cleanup: baseCleanup,
    },
  });

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'http://localhost:4170',
    status: 'connected',
    capabilities: { features: [] },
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
  useStatusReport: () => ({
    report: statusReportState,
    data: statusReportState,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
}));

vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

vi.mock('../OAuthSessionCard', () => ({
  OAuthSessionCard: () => null,
}));

const { DaemonStatusDialog } = await import('./DaemonStatusDialog');

describe('DaemonCleanupSection worktrees boundary & shortcut', () => {
  let container: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.remove();
  });

  it.each<[WebShellLanguage, string]>([
    ['en', 'Automatic cleanup covers ephemeral agent-worktrees only'],
    ['zh-CN', '自动清理仅覆盖临时 agent-worktrees'],
    ['zh-TW', '自動清理僅涵蓋暫存 agent-worktrees'],
    ['ru', 'Автоочистка охватывает только временные agent-worktrees'],
    ['ar', 'يشمل التنظيف التلقائي مجلدات agent-worktrees المؤقتة فقط'],
  ])(
    'renders the agent-worktrees vs .qwen/worktrees boundary note in %s',
    (language, expectedPrefix) => {
      root = createRoot(container);
      act(() => {
        root!.render(
          <I18nProvider language={language}>
            <DaemonCleanupSection cleanup={baseCleanup} />
          </I18nProvider>,
        );
      });
      const note = container.querySelector('[data-daemon-cleanup-scope-note]');
      expect(note?.textContent).toContain(expectedPrefix);
      expect(note?.textContent).toContain('.qwen/worktrees');
    },
  );

  it('shows an enabled inline Clean up worktrees button when onOpenWorktrees is provided even without cleanup client controls, and hides it when omitted', () => {
    const onOpenWorktrees = vi.fn();
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <DaemonCleanupSection
            cleanup={baseCleanup}
            onOpenWorktrees={onOpenWorktrees}
          />
        </I18nProvider>,
      );
    });

    const shortcut = container.querySelector<HTMLButtonElement>(
      '[data-daemon-cleanup-worktrees-shortcut]',
    );
    expect(shortcut).not.toBeNull();
    expect(shortcut!.disabled).toBe(false);
    expect(shortcut!.textContent).toBe('Clean up worktrees');

    act(() => {
      shortcut!.click();
    });
    expect(onOpenWorktrees).toHaveBeenCalledTimes(1);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <DaemonCleanupSection cleanup={baseCleanup} />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-daemon-cleanup-worktrees-shortcut]'),
    ).toBeNull();
  });
});

describe('DaemonStatusDialog forwards onOpenWorktrees to cleanup and disk cards', () => {
  let container: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    statusReportState = makeDaemonStatusReport({
      runtime: {
        cleanup: baseCleanup,
        diskSpace: {
          enabled: true,
          level: 'warning',
          sampledAtMs: 1_000,
          mounts: [],
        },
      },
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.remove();
  });

  it('wires onOpenWorktrees to both DiskSpaceDiagnosticsCard and DaemonCleanupSection without adding extra cards', () => {
    const onOpenWorktrees = vi.fn();
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value={true}>
          <I18nProvider language="en">
            <DaemonStatusDialog
              initialTab="overview"
              onOpenWorktrees={onOpenWorktrees}
            />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });

    const diskBtn = container.querySelector<HTMLButtonElement>(
      '[data-daemon-cleanup-open-worktrees]',
    );
    const cleanupBtn = container.querySelector<HTMLButtonElement>(
      '[data-daemon-cleanup-worktrees-shortcut]',
    );
    const scopeNote = container.querySelector(
      '[data-daemon-cleanup-scope-note]',
    );
    expect(diskBtn).not.toBeNull();
    expect(cleanupBtn).not.toBeNull();
    expect(scopeNote?.textContent).toContain('agent-worktrees');
    expect(scopeNote?.textContent).toContain('.qwen/worktrees');

    act(() => {
      diskBtn!.click();
      cleanupBtn!.click();
    });
    expect(onOpenWorktrees).toHaveBeenCalledTimes(2);
  });

  it('hides both worktrees shortcuts when onOpenWorktrees is omitted', () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <StandaloneContext.Provider value={true}>
          <I18nProvider language="en">
            <DaemonStatusDialog initialTab="overview" />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });

    expect(
      container.querySelector('[data-daemon-cleanup-open-worktrees]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-daemon-cleanup-worktrees-shortcut]'),
    ).toBeNull();
  });
});
