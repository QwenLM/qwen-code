// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, type ReactElement } from 'react';
import {
  clickSubmit,
  flush,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App settings navigation and Daemon cross-links', () => {
  it('opens Model settings for the workspace that owns the picker', async () => {
    const workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'secondary', cwd: workspaceCwd, primary: false, trusted: true },
      ],
    };
    const { container } = renderApp({}, undefined, true, true);
    try {
      await flush();
      const manage = testState.latestModelPicker?.onManageModels;
      expect(manage).toBeDefined();
      await act(async () =>
        manage!({
          composerId: 'main',
          language: 'en',
          theme: 'light',
          workspaceCwd,
        }),
      );
      await flush();
      expect(
        container.querySelector('[data-testid="settings-message"]'),
      ).toBeTruthy();
      const workspaceSelect =
        testState.latestSettingsWorkspaceControl as ReactElement<{
          value: string;
        }>;
      expect(workspaceSelect.props.value).toBe(workspaceCwd);
      expect(testState.latestSettingsInitialCategory).toBe('Model');
      expect(window.location.pathname).toBe('/settings');
      expect(window.location.search).toBe('?category=Model');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('hydrates /settings?category=Daemon&scope=user, syncs switches via replaceState, and cross-links Daemon Status and Settings', async () => {
    window.history.replaceState(
      null,
      '',
      '/settings?category=Daemon&scope=user',
    );
    try {
      const { container } = renderApp({}, undefined, true, true);
      await flush();
      expect(
        container.querySelector('[data-testid="settings-message"]'),
      ).toBeTruthy();
      expect(testState.latestSettingsInitialCategory).toBe('Daemon');
      expect(testState.latestSettingsInitialScope).toBe('user');

      const historyBefore = window.history.length;
      await act(async () => {
        testState.latestSettingsOnNavigationChange?.({ category: 'Review' });
      });
      expect(window.location.pathname).toBe('/settings');
      expect(window.location.search).toBe('?category=Review&scope=user');
      expect(window.history.length).toBe(historyBefore);

      await act(async () => {
        testState.latestSettingsOnNavigationChange?.({ scope: 'workspace' });
      });
      expect(window.location.search).toBe('?category=Review&scope=workspace');
      expect(window.history.length).toBe(historyBefore);

      // Jumping from Connections back to Daemon inside Settings preserves active scope in URL.
      await act(async () => {
        testState.latestSettingsOnNavigationChange?.({
          category: 'Connections',
        });
      });
      expect(window.location.search).toBe(
        '?category=Connections&scope=workspace',
      );
      await act(async () => {
        testState.latestDaemonConnectionsOnOpenDaemonSettings?.();
      });
      expect(window.location.search).toBe('?category=Daemon&scope=workspace');
      expect(testState.latestSettingsInitialCategory).toBe('Daemon');
      expect(testState.latestSettingsInitialScope).toBe('workspace');

      // Jump from Settings -> Daemon Status.
      expect(testState.latestSettingsOnOpenDaemonStatus).toBeDefined();
      await act(async () => {
        testState.latestSettingsOnOpenDaemonStatus?.();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="daemon-status-dialog"]'),
      ).toBeTruthy();
      expect(testState.latestDaemonStatusOnOpenDaemonSettings).toBeDefined();

      // Jump back from Daemon Status -> Settings -> Daemon.
      await act(async () => {
        testState.latestDaemonStatusOnOpenDaemonSettings?.();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="settings-message"]'),
      ).toBeTruthy();
      expect(testState.latestSettingsInitialCategory).toBe('Daemon');
      expect(window.location.pathname).toBe('/settings');
      // The scope the user last had survives the settings -> status -> settings
      // round trip instead of silently resetting to the default tab.
      expect(window.location.search).toBe('?category=Daemon&scope=workspace');
      expect(testState.latestSettingsInitialScope).toBe('workspace');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('omits the Daemon Status -> Settings link when builtin:local-control is excluded', async () => {
    const { container } = renderApp({
      settings: { excludeItems: ['builtin:local-control'] },
    });
    await flush();

    // Open Settings -> Daemon Status via command/sidebar callback.
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      testState.latestSettingsOnOpenDaemonStatus?.();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="daemon-status-dialog"]'),
    ).toBeTruthy();
    expect(testState.latestDaemonStatusOnOpenDaemonSettings).toBeUndefined();
  });

  it('preserves a cold-loaded /settings?category=Model&scope=user deep link under React.StrictMode and re-syncs on popstate', async () => {
    window.history.replaceState(
      null,
      '',
      '/settings?category=Model&scope=user',
    );
    try {
      const { container } = renderApp(
        {},
        undefined,
        true,
        true,
        undefined,
        true,
      );
      await flush();
      expect(
        container.querySelector('[data-testid="settings-message"]'),
      ).toBeTruthy();
      expect(testState.latestSettingsInitialCategory).toBe('Model');
      expect(testState.latestSettingsInitialScope).toBe('user');

      window.history.replaceState(
        window.history.state,
        '',
        '/settings?category=Review&scope=workspace',
      );
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await flush();
      expect(testState.latestSettingsInitialCategory).toBe('Review');
      expect(testState.latestSettingsInitialScope).toBe('workspace');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('omits cross-links when the host footer hides settings or daemonStatus', async () => {
    for (const footer of [
      false,
      { items: ['daemonStatus'] as const },
    ] as const) {
      const { container, unmount } = renderApp({
        sidebar: {
          enabled: true,
          footer: footer === false ? false : { items: [...footer.items] },
        },
      });
      await flush();

      const statusTrigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="open-daemon-status"]',
      );
      expect(statusTrigger).toBeTruthy();
      await act(async () => {
        statusTrigger!.click();
      });
      await flush();

      expect(
        container.querySelector('[data-testid="daemon-status-dialog"]'),
      ).toBeTruthy();
      expect(testState.latestDaemonStatusOnOpenDaemonSettings).toBeUndefined();
      unmount();
    }

    // Symmetrically, hiding daemonStatus omits the Settings -> Daemon status link.
    const { container, unmount } = renderApp({
      sidebar: { enabled: true, footer: { items: ['settings'] } },
    });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).toBeTruthy();
    expect(testState.latestSettingsOnOpenDaemonStatus).toBeUndefined();
    unmount();
  });

  it('keeps a deliberate User scope across the Daemon Status round trip', async () => {
    window.history.replaceState(
      null,
      '',
      '/settings?category=Connections&scope=user',
    );
    try {
      const { container } = renderApp({}, undefined, true, true);
      await flush();
      expect(testState.latestSettingsInitialScope).toBe('user');

      // Settings -> Daemon Status unmounts the panel and clears the live scope.
      await act(async () => {
        testState.latestSettingsOnOpenDaemonStatus?.();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="daemon-status-dialog"]'),
      ).toBeTruthy();

      // Daemon Status -> Settings must restore User, not the default Workspace.
      await act(async () => {
        testState.latestDaemonStatusOnOpenDaemonSettings?.();
      });
      await flush();
      expect(window.location.search).toBe('?category=Daemon&scope=user');
      expect(testState.latestSettingsInitialCategory).toBe('Daemon');
      expect(testState.latestSettingsInitialScope).toBe('user');

      // Leaving Settings back to chat must clear the remembered scope so a
      // later fresh Daemon Status -> Settings jump opens with default scope.
      const backButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="inline-panel"] button',
      );
      expect(backButton).toBeTruthy();
      await act(async () => {
        backButton!.click();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="settings-message"]'),
      ).toBeNull();

      const statusTrigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="open-daemon-status"]',
      );
      expect(statusTrigger).toBeTruthy();
      await act(async () => {
        statusTrigger!.click();
      });
      await flush();
      await act(async () => {
        testState.latestDaemonStatusOnOpenDaemonSettings?.();
      });
      await flush();
      expect(window.location.search).toBe('?category=Daemon');
      expect(testState.latestSettingsInitialScope).toBeUndefined();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
});
