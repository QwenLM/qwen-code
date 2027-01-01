// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { OVERVIEW_VIEW_MODE_STORAGE_KEY } from './overview-view-mode';
import {
  cardIds,
  cleanupOverviewMonitorHarness,
  click,
  container,
  flushAsync,
  makeSession,
  makeStandalone,
  otherReload,
  recreateMonitorRoot,
  renderPanel,
  resetOverviewMonitorHarness,
  root,
  sessionsReload,
  sessionsState,
  setInputValue,
  setMockContainerWidth,
  setStandaloneSessions,
  standaloneListPage,
  statusReload,
  viewSwitchButton,
  workspaceActions,
  workspaceClient,
  catalogController as sessionCatalogController,
  otherState,
} from './overview-monitor-view.harness';

vi.mock('../../utils/workspace-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/workspace-context')>()),
  useOptionalWorkspaceRuntime: () => ({ client: workspaceClient }),
}));

beforeEach(() => {
  resetOverviewMonitorHarness();
});

afterEach(() => {
  cleanupOverviewMonitorHarness();
});

describe('SessionOverviewPanel list / monitor cards view', () => {
  it('defaults to the list view with a compact touch-safe view switch in the toolbar', async () => {
    sessionsState.sessions = [
      makeSession('s-active', {
        displayName: 'Active run',
        hasActivePrompt: true,
      }),
      makeSession('s-idle', { displayName: 'Idle review' }),
    ];
    renderPanel();
    await flushAsync();

    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();
    expect(viewSwitchButton('list').getAttribute('data-state')).toBe('on');
    expect(viewSwitchButton('cards').getAttribute('data-state')).toBe('off');
    expect(viewSwitchButton('list').textContent).toContain('List');
    expect(viewSwitchButton('cards').textContent).toContain('Monitor cards');
    for (const button of [
      viewSwitchButton('list'),
      viewSwitchButton('cards'),
    ]) {
      expect(button.className).toContain('min-h-11');
      expect(button.className).toContain('sm:min-h-7');
    }
    expect(
      container.querySelector('[data-web-shell-overview-status-row]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-overview-side-toggle]'),
    ).toHaveLength(1);
    expect(window.localStorage.getItem(OVERVIEW_VIEW_MODE_STORAGE_KEY)).toBe(
      null,
    );
  });

  it('switches to monitor cards, persists the choice, reuses loaded data without extra fetches, and filters via the overview search', async () => {
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local alpha',
        hasActivePrompt: true,
      }),
    ];
    otherState.sessions = [
      makeSession('s-other', {
        workspaceCwd: '/ws-secondary',
        displayName: 'Other beta',
        hasActivePrompt: true,
      }),
    ];
    setStandaloneSessions([
      makeStandalone('s-solo', {
        displayName: 'Solo gamma',
        hasActivePrompt: true,
      }),
    ]);
    renderPanel();
    await flushAsync();

    const countsBefore = {
      standalone: standaloneListPage.mock.calls.length,
      otherReload: otherReload.mock.calls.length,
      sessionsReload: sessionsReload.mock.calls.length,
      statusReload: statusReload.mock.calls.length,
    };

    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    expect(window.localStorage.getItem(OVERVIEW_VIEW_MODE_STORAGE_KEY)).toBe(
      'cards',
    );
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(0);
    expect(cardIds()).toEqual(['s-local', 's-other', 's-solo']);
    expect(
      container.querySelector('[data-web-shell-overview-status-row]'),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-overview-side-toggle]'),
    ).toHaveLength(1);
    const sideToggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-toggle]',
    )!;
    expect(sideToggle.getAttribute('aria-label')).toBe('Side panel');
    expect(sideToggle.className).toContain('min-h-11');
    expect({
      standalone: standaloneListPage.mock.calls.length,
      otherReload: otherReload.mock.calls.length,
      sessionsReload: sessionsReload.mock.calls.length,
      statusReload: statusReload.mock.calls.length,
    }).toEqual(countsBefore);
    expect(workspaceClient.subscribeEvents).not.toHaveBeenCalled();

    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search title, branch, PR or ID…"]',
    )!;
    act(() => setInputValue(search, 'Other'));
    await flushAsync();
    expect(cardIds()).toEqual(['s-other']);
    // The cards grid shares the overview's search predicate: a workspace name
    // that the overview session search does not match shows no cards either.
    act(() => setInputValue(search, 'Secondary'));
    await flushAsync();
    expect(cardIds()).toEqual([]);
    act(() => setInputValue(search, ''));
    await flushAsync();

    act(() => click(viewSwitchButton('list')));
    await flushAsync();
    expect(window.localStorage.getItem(OVERVIEW_VIEW_MODE_STORAGE_KEY)).toBe(
      'list',
    );
    expect(container.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();
  });

  it('restores the persisted monitor cards view and falls back to list when storage throws', async () => {
    sessionsState.sessions = [
      makeSession('s-run', {
        displayName: 'Running job',
        hasActivePrompt: true,
      }),
    ];
    window.localStorage.setItem(OVERVIEW_VIEW_MODE_STORAGE_KEY, 'cards');
    renderPanel();
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(0);

    act(() => root.unmount());
    window.localStorage.clear();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage quota');
    });
    recreateMonitorRoot();
    renderPanel();
    await flushAsync();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();

    expect(() => {
      act(() => click(viewSwitchButton('cards')));
    }).not.toThrow();
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
  });

  it('opens a monitor card inside the #20576 side session pane on wide desktop', async () => {
    sessionsState.sessions = [
      makeSession('s-approve', {
        displayName: 'Approve work',
        hasActivePrompt: true,
        isWaitingForPermission: true,
      }),
    ];
    const { onOpenSession } = renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-approve"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    await flushAsync();

    expect(onOpenSession).not.toHaveBeenCalled();
    const sidePane = container.querySelector(
      '[data-web-shell-overview-side-pane]',
    );
    expect(sidePane).not.toBeNull();
    expect(sidePane?.getAttribute('data-web-shell-overview-side-mode')).toBe(
      'split',
    );
    expect(
      container.querySelector('[data-web-shell-overview-side-title]')
        ?.textContent,
    ).toBe('Approve work');
    const grid = container.querySelector('[data-testid="monitor-card-grid"]');
    expect(grid?.className).toContain('sm:grid-cols-2');
    expect(grid?.className).not.toContain('lg:grid-cols-3');
  });

  it('keeps the narrow-width side pane overlay path for monitor cards', async () => {
    window.innerWidth = 800;
    setMockContainerWidth(800);
    sessionsState.sessions = [
      makeSession('s-narrow', {
        displayName: 'Narrow target',
        hasActivePrompt: true,
      }),
    ];
    const { onOpenSession } = renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-narrow"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    await flushAsync();

    expect(onOpenSession).not.toHaveBeenCalled();
    expect(
      container
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-mode'),
    ).toBe('overlay');
  });

  it('restores a removed worktree when opening a monitor card through the shared open path', async () => {
    sessionsState.sessions = [
      makeSession('s-removed', {
        workspaceCwd: '/ws-secondary',
        displayName: 'Removed worktree task',
        hasActivePrompt: true,
        worktree: {
          slug: 'reclaimed',
          path: '/ws-secondary/.qwen/worktrees/reclaimed',
          branch: '',
          worktreeRemoved: {
            archiveKey: 's-removed.1.1.worktree-snapshot.tar.gz',
          },
          canRestore: true,
        },
      }),
    ];
    const restored = {
      sessionId: 's-removed',
      workspaceCwd: '/ws-secondary',
      detach: vi.fn(async () => undefined),
    };
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    const { onOpenSession } = renderPanel();
    onOpenSession.mockImplementationOnce((...args) => {
      args[4]?.onRestoreAccepted?.();
    });
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-removed"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    await flushAsync();

    expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledWith(
      's-removed',
      { workspaceCwd: '/ws-secondary' },
    );
    expect(onOpenSession).toHaveBeenCalledWith(
      's-removed',
      '/ws-secondary',
      undefined,
      restored,
      expect.objectContaining({ onRestoreAccepted: expect.any(Function) }),
    );
    expect(restored.detach).not.toHaveBeenCalled();
  });

  it('offers task controls only for an unambiguous live owner', async () => {
    const background = { hasRunningBackgroundTasks: true };
    sessionsState.sessions = [
      makeSession('unique', background),
      makeSession('shared', background),
      makeSession('unknown', { ...background, workspaceCwd: '/unknown' }),
    ];
    otherState.sessions = [
      makeSession('shared', { ...background, workspaceCwd: '/ws-secondary' }),
    ];
    renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    const toggle = (id: string) =>
      container
        .querySelector(`[data-session-id="${id}"]`)!
        .querySelector('[data-testid="live-monitor-card-tasks-toggle"]');
    expect(toggle('unique')).not.toBeNull();
    expect(toggle('shared')).toBeNull();
    expect(toggle('unknown')).toBeNull();
  });

  it('stops turns from a card, routes current-session stop through actions, and wires SplitView selection', async () => {
    sessionsState.sessions = [
      makeSession('s-run', {
        displayName: 'Running task',
        hasActivePrompt: true,
      }),
      makeSession('s-current', {
        displayName: 'Current task',
        hasActivePrompt: true,
      }),
    ];
    const { onOpenSplit } = renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-run"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-stop"]',
        )!
        .click();
    });
    expect(workspaceClient.cancel).toHaveBeenCalledWith('s-run', undefined, {
      cancelReason: 'user',
    });
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/ws-primary',
    );

    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-current"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-stop"]',
        )!
        .click();
    });
    expect(workspaceActions.cancel).toHaveBeenCalledTimes(1);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledTimes(2);
    expect(sessionsReload.mock.calls.length).toBeGreaterThanOrEqual(2);

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-run"]')!
        .querySelector<HTMLButtonElement>('[role="checkbox"]')!
        .click();
    });
    const openSplit = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-open-selected-split"]',
    );
    expect(openSplit).not.toBeNull();
    act(() => openSplit!.click());
    expect(onOpenSplit).toHaveBeenCalledWith(['s-run']);
  });

  it('stops a standalone card without workspace catalog invalidation', async () => {
    setStandaloneSessions([
      makeStandalone('solo-run', {
        displayName: 'Standalone task',
        hasActivePrompt: true,
      }),
    ]);
    renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-session-id="solo-run"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-stop"]',
        )!
        .click();
    });

    expect(workspaceClient.cancel).toHaveBeenCalledWith('solo-run', undefined, {
      cancelReason: 'user',
    });
    expect(sessionCatalogController.refreshWorkspace).not.toHaveBeenCalled();
  });

  it('surfaces a settled other-workspace error in cards view', async () => {
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local task',
        hasActivePrompt: true,
      }),
    ];
    otherState.erroredCwds = ['/ws-secondary'];
    renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    const alerts = Array.from(
      container.querySelectorAll(
        '[data-web-shell-session-panel] [role="alert"]',
      ),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain('Failed to load sessions.');
  });

  it('localizes the view switch and monitor cards in zh-CN while keeping mobile touch targets', async () => {
    sessionsState.sessions = [
      makeSession('s-zh', {
        displayName: '中文任务',
        hasActivePrompt: true,
      }),
    ];
    renderPanel({ language: 'zh-CN' });
    await flushAsync();

    expect(viewSwitchButton('list').textContent).toContain('列表');
    expect(viewSwitchButton('cards').textContent).toContain('监控卡片');
    expect(viewSwitchButton('list').className).toContain('min-h-11');
    expect(viewSwitchButton('cards').className).toContain('min-h-11');
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(container.textContent).toContain('全部活跃');
    expect(container.textContent).toContain('异常与待干预');
    expect(cardIds()).toEqual(['s-zh']);
  });
});
