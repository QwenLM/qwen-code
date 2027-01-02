/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
} from './unsaved-navigation-guard';
import {
  clickSubmit,
  flush,
  makePendingPermissionBlock,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  renderApp,
  testState,
} from './test/app-fixture';
const clickPlugins = async (container: HTMLElement) => {
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
      ?.click();
    await Promise.resolve();
  });
  await flush();
};
const setAutofixCapabilities = () => {
  mockWorkspace.capabilities = {
    ...mockWorkspace.capabilities,
    workspaceCwd: '/tmp/project',
    features: ['autofix_pr_watches'],
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  };
};
const installGuard = () => {
  const guarded: Array<() => void> = [];
  const unregister = registerUnsavedNavigationGuard((proceed) => {
    guarded.push(proceed);
  });
  return { guarded, unregister };
};
describe('App Plugins sidebar navigation', () => {
  it('restarts the Plugins manager when the sidebar Plugins entry is clicked again', async () => {
    const { container } = renderApp();
    await flush();
    await clickPlugins(container);
    expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
    expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);
    await clickPlugins(container);
    expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
    expect(testState.latestPluginManagerProps?.navigationRequest).toBe(2);
  });
  it('defers Plugins navigation reset until an unsaved navigation guard confirms', async () => {
    const { guarded, unregister } = installGuard();
    try {
      const { container } = renderApp();
      await flush();
      await clickPlugins(container);
      expect(testState.latestPluginManagerProps).toBeNull();
      expect(guarded).toHaveLength(1);
      await act(async () => continueGuardedNavigation(guarded[0]!));
      await flush();
      expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);
      await clickPlugins(container);
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);
      expect(guarded).toHaveLength(2);
      await act(async () => continueGuardedNavigation(guarded[1]!));
      await flush();
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(2);
    } finally {
      unregister();
    }
  });
  it('guards Escape and sidebar Home exits while an unsaved guard is active', async () => {
    const { container } = renderApp();
    await flush();
    await clickPlugins(container);
    const panel = () => container.querySelector('[data-testid="inline-panel"]');
    expect(panel()).not.toBeNull();
    const { guarded, unregister } = installGuard();
    try {
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await Promise.resolve();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-home"]')
          ?.click();
        await Promise.resolve();
      });
      expect(guarded).toHaveLength(2);
      expect(panel()).not.toBeNull();
      unregister();
      await act(async () => continueGuardedNavigation(guarded[1]!));
      await flush();
      expect(panel()).toBeNull();
    } finally {
      unregister();
    }
  });
  it('keeps the session unchanged while the guard holds an Autofix watch open', async () => {
    setAutofixCapabilities();
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      {
        id: 'task-1',
        name: 'watch',
        enabled: true,
        sessionId: 'sess-1',
        prompt: 'Run /autofix-pr tick acme/widgets#42 --task feedc0ffee12',
      },
    ]);
    renderApp();
    await flush();
    const openWatch = (
      testState.autofixCtx as {
        openWatch?: (entry: unknown) => Promise<void>;
      } | null
    )?.openWatch;
    expect(openWatch).toBeTypeOf('function');
    const entry = {
      workspaceKey: '',
      watch: {
        pr: 42,
        repo: 'acme/widgets',
        url: 'https://github.com/acme/widgets/pull/42',
        session: 'sess-1',
        ended: null,
        watch: { task: 'feedc0ffee12' },
      },
    };
    const { guarded, unregister } = installGuard();
    try {
      const pending = openWatch!(entry).then(
        () => 'done',
        (error) => error,
      );
      await flush();
      expect(guarded).toHaveLength(1);
      expect(mockWorkspaceActions.listScheduledTasks).not.toHaveBeenCalled();
      expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
      await act(async () => {
        continueGuardedNavigation(guarded[0]!);
        await flush();
      });
      expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalled();
      await expect(pending).resolves.toBe('done');
    } finally {
      unregister();
    }
  });
  it('stays silent when the guard cancels starting autofix in a new session', async () => {
    setAutofixCapabilities();
    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, message) => toasts.push([tone, message]) });
    await flush();
    const startInNewSession = testState.autofixCtx?.startInNewSession;
    const unregister = registerUnsavedNavigationGuard((_proceed, cancel) => {
      cancel();
    });
    try {
      await act(async () => {
        await startInNewSession!({
          prompt: '/autofix-pr https://github.com/o/r/pull/42 --once',
          workspaceCwd: '/tmp/project',
          sessionTitle: 'Autofix PR #42',
        });
      });
      await flush();
      expect(toasts).toEqual([]);
    } finally {
      unregister();
    }
  });
  it('captures the carried autofix title when a guard defers new-session creation', async () => {
    vi.useFakeTimers();
    setAutofixCapabilities();
    mockConnection.sessionId = 'stuck-session';
    const toasts: Array<[string, string]> = [];
    const { container, rerender } = renderApp({
      onToast: (tone, message) => toasts.push([tone, message]),
    });
    await flush();
    const startInNewSession = testState.autofixCtx?.startInNewSession;
    const { guarded, unregister } = installGuard();
    try {
      await act(async () => {
        const pending = startInNewSession!({
          prompt: '/autofix-pr https://github.com/o/r/pull/77',
          workspaceCwd: '/tmp/project',
          sessionTitle: 'Autofix PR #77',
        });
        await Promise.resolve();
        expect(guarded).toHaveLength(1);
        continueGuardedNavigation(guarded[0]!);
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
        await vi.advanceTimersByTimeAsync(31_000);
        await pending;
      });
      expect(toasts.map(([, message]) => message)).toContain(
        'Could not start /autofix-pr',
      );
      vi.clearAllTimers();
      vi.useRealTimers();
      mockConnection.sessionId = undefined;
      mockSessionActions.createSession.mockResolvedValue({
        sessionId: 'ordinary-session',
      });
      mockSessionActions.renameSession.mockClear();
      rerender();
      await flush();
      testState.prompt = 'ordinary question';
      await clickSubmit(container);
      await flush();
      expect(mockSessionActions.renameSession).not.toHaveBeenCalledWith(
        'Autofix PR #77',
      );
    } finally {
      unregister();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
  it.each(['/skills', 'plugins'])(
    'keeps a dirty Skills panel mounted behind a pending approval (%s)',
    async (entry) => {
      const { container, rerender } = renderApp();
      await flush();
      if (entry === 'plugins') {
        await clickPlugins(container);
      } else {
        testState.prompt = '/skills';
        await clickSubmit(container);
        await flush();
      }
      const panel = () =>
        container.querySelector('[data-testid="inline-panel"]');
      expect(panel()).not.toBeNull();
      const { unregister } = installGuard();
      try {
        await act(async () => {
          testState.blocks = [makePendingPermissionBlock()];
          rerender();
          await Promise.resolve();
        });
        expect(panel()?.getAttribute('aria-hidden')).toBe('true');
        expect(
          container.querySelector('[data-testid="approval-overlay"]'),
        ).not.toBeNull();
        await act(async () => {
          testState.blocks = [];
          rerender();
          await Promise.resolve();
        });
        expect(panel()?.getAttribute('aria-hidden')).toBeNull();
        const active = document.activeElement;
        expect(active === panel() || panel()!.contains(active)).toBe(true);
      } finally {
        unregister();
      }
    },
  );
});
