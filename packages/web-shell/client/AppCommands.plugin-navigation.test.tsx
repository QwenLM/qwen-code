// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import {
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
} from './unsaved-navigation-guard';
import {
  flush,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App Plugins sidebar navigation', () => {
  it('restarts the Plugins manager when the sidebar Plugins entry is clicked again', async () => {
    const { container } = renderApp();
    await flush();
    const clickPlugins = async () => {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
    };

    await clickPlugins();
    expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
    expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);

    await clickPlugins();
    expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
    expect(testState.latestPluginManagerProps?.navigationRequest).toBe(2);
  });

  it('defers Plugins navigation reset until an unsaved navigation guard confirms', async () => {
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
    try {
      const { container } = renderApp();
      await flush();
      const clickPlugins = async () => {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
            ?.click();
          await Promise.resolve();
        });
        await flush();
      };

      await clickPlugins();
      expect(testState.latestPluginManagerProps).toBeNull();
      expect(guarded).toHaveLength(1);

      await act(async () => {
        continueGuardedNavigation(guarded[0]!);
      });
      await flush();
      expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);

      await clickPlugins();
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);
      expect(guarded).toHaveLength(2);

      await act(async () => {
        continueGuardedNavigation(guarded[1]!);
      });
      await flush();
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(2);
    } finally {
      unregister();
    }
  });

  it('guards Escape and sidebar Home exits while an unsaved guard is active', async () => {
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const panel = () => container.querySelector('[data-testid="inline-panel"]');
    expect(panel()).not.toBeNull();
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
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
      await act(async () => {
        continueGuardedNavigation(guarded[1]!);
      });
      await flush();
      expect(panel()).toBeNull();
    } finally {
      unregister();
    }
  });

  it('keeps the session unchanged while the guard holds an Autofix watch open', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaceCwd: '/tmp/project',
      features: ['autofix_pr_watches'],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    };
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
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
    try {
      const pending = openWatch!(entry).then(
        () => 'done',
        (error) => error,
      );
      await act(async () => {
        await Promise.resolve();
      });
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
});
