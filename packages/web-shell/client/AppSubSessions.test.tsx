// @vitest-environment jsdom
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
import { getComposerTaskChipGroups } from './utils/composerTasks';

function launch(
  overrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
): DaemonSessionSubSessionTaskStatus {
  return {
    kind: 'session',
    id: 'child-1',
    sessionId: 'child-1',
    workspaceCwd: '/tmp/project',
    label: 'Investigate the flake',
    status: 'running',
    startTime: 1,
    runtimeMs: 10,
    byPerson: false,
    ...overrides,
  };
}

function listed(subSessions: DaemonSessionSubSessionTaskStatus[]): void {
  mockSessionActions.getTasks.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    now: 1,
    tasks: [],
    subSessions,
  });
}

async function openEnvironmentPanel(
  container: HTMLElement,
): Promise<HTMLElement> {
  await flush();
  act(() => {
    container
      .querySelector<HTMLButtonElement>('[data-web-shell-environment-toggle]')
      ?.click();
  });
  await flush();
  const panel = document.querySelector<HTMLElement>(
    '[data-testid="environment-panel"]:not([hidden])',
  );
  expect(panel).not.toBeNull();
  return panel!;
}

function activeTab() {
  const panel = testState.latestArtifactPanelProps;
  return panel?.tabs.find((tab) => tab.id === panel.activeTabId);
}

describe('App sub-sessions in the environment panel', () => {
  beforeEach(() => {
    mockConnection.capabilities.features = ['session_sub_session_send'];
    window.localStorage.removeItem('qwen-code-web-shell-chat-width');
    window.localStorage.removeItem(
      'qwen-code-web-shell-environment-panel-open',
    );
    window.localStorage.removeItem('qwen-code-web-shell-right-panel-state');
    listed([]);
  });

  afterEach(() => {
    // Reset here, not at the end of a case: a failing assertion must not leak
    // a session context into the next case.
    mockConnection.sessionContext = undefined;
    window.localStorage.removeItem('qwen-code-web-shell-chat-width');
    window.localStorage.removeItem(
      'qwen-code-web-shell-environment-panel-open',
    );
    window.localStorage.removeItem('qwen-code-web-shell-right-panel-state');
  });

  // The chip row drops a launch the moment it settles; the panel is where it
  // stays reachable.
  it('keeps a settled launch listed after its chip is gone', async () => {
    listed([launch({ status: 'completed', endTime: 5 })]);
    const { container } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const panel = await openEnvironmentPanel(container);

    expect(panel.textContent).toContain('Sub-sessions');
    expect(panel.textContent).toContain('Investigate the flake');
    expect(panel.textContent).toContain('Completed');
    // The launch still reaches the chip row; the row is what declines it.
    expect(testState.latestTaskChipsTasks).toEqual([
      expect.objectContaining({ kind: 'session', id: 'child-1' }),
    ]);
    expect(
      getComposerTaskChipGroups(testState.latestTaskChipsTasks ?? [], {
        includeAgents: true,
      }).map((group) => group.kind),
    ).not.toContain('session');
  });

  it('opens the launched session in the right panel', async () => {
    listed([launch({ status: 'completed', endTime: 5 })]);
    const { container } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const panel = await openEnvironmentPanel(container);

    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>(
          'button[data-testid="environment-sub-session"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(activeTab()).toMatchObject({
      kind: 'session',
      sessionId: 'child-1',
      workspaceCwd: '/tmp/project',
    });
  });

  it('keeps same-id sessions from different workspaces in distinct tabs', async () => {
    renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    await flush();
    const openSessionFromReply = testState.openSessionFromReply;
    await act(async () => {
      openSessionFromReply?.({
        sessionId: 'child-2',
        workspaceCwd: '/tmp/ws-a',
        title: 'Workspace A child',
      });
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      openSessionFromReply?.({
        sessionId: 'child-2',
        workspaceCwd: '/tmp/ws-b',
        title: 'Workspace B child',
      });
      await Promise.resolve();
    });
    await flush();
    const tabs =
      testState.latestArtifactPanelProps?.tabs.filter(
        (tab) => tab.kind === 'session',
      ) ?? [];
    expect(tabs).toHaveLength(2);
    expect(tabs.map((tab) => tab.workspaceCwd)).toEqual([
      '/tmp/ws-a',
      '/tmp/ws-b',
    ]);
    expect(activeTab()).toMatchObject({
      sessionId: 'child-2',
      workspaceCwd: '/tmp/ws-b',
    });
  });

  it('leaves out launches into another workspace when the view is locked', async () => {
    listed([
      launch(),
      launch({
        id: 'child-2',
        sessionId: 'child-2',
        workspaceCwd: '/tmp/other',
        label: 'Foreign workspace launch',
      }),
    ]);
    const { container } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
      lockedWorkspaceCwd: '/tmp/project',
    });
    const panel = await openEnvironmentPanel(container);

    expect(panel.textContent).toContain('Investigate the flake');
    expect(panel.textContent).not.toContain('Foreign workspace launch');
  });

  // The daemon records which session replied, so the reply opens it even when
  // that session runs in another workspace.
  it('opens a reply from another workspace when the view is locked', async () => {
    renderApp({ lockedWorkspaceCwd: '/tmp/project' });
    await flush();

    await act(async () => {
      testState.openSessionFromReply?.({
        sessionId: 'child-2',
        workspaceCwd: '/tmp/other',
        title: 'Foreign workspace launch',
      });
      await Promise.resolve();
    });

    expect(activeTab()).toMatchObject({
      kind: 'session',
      sessionId: 'child-2',
      workspaceCwd: '/tmp/other',
    });
  });

  // A linked daemon's session id names a session on that daemon, never one
  // here, so an unreachable link must not open a local tab.
  it('does not open a local session for a launch on a linked daemon', async () => {
    listed([
      launch({
        daemonLink: 'devbox',
        workspaceCwd: '/srv/remote',
        workspaceId: 'ws-remote',
        workspaceGeneration: 'generation-remote',
      }),
    ]);
    const { container } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const panel = await openEnvironmentPanel(container);
    const row = panel.querySelector<HTMLButtonElement>(
      'button[data-testid="environment-sub-session"]',
    );
    expect(row?.textContent).toContain('devbox');
    expect(row?.disabled).toBe(false);

    await act(async () => {
      row?.click();
      await Promise.resolve();
    });

    expect(activeTab()?.kind).not.toBe('session');
  });

  it('lights the header activity dot only for running launches when enabled', async () => {
    listed([launch({ status: 'running' })]);
    const running = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    await flush();
    expect(
      running.container.querySelector(
        '[data-testid="chat-header-environment-activity"]',
      ),
    ).not.toBeNull();
    running.unmount();

    listed([launch({ status: 'completed', endTime: 5 })]);
    const settled = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    await flush();
    expect(
      settled.container.querySelector(
        '[data-testid="chat-header-environment-activity"]',
      ),
    ).toBeNull();
    settled.unmount();

    listed([launch({ status: 'running' })]);
    const omitted = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
      environmentPanel: { items: ['environment', 'subagents', 'artifacts'] },
    });
    await flush();
    expect(
      omitted.container.querySelector(
        '[data-testid="chat-header-environment-activity"]',
      ),
    ).toBeNull();
    omitted.unmount();
  });

  it('preserves the environment panel when opening a local sub-session', async () => {
    window.localStorage.setItem('qwen-code-web-shell-chat-width', 'wide');

    listed([launch({ status: 'completed', endTime: 5 })]);
    const localView = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const localPanel = await openEnvironmentPanel(localView.container);
    await act(async () => {
      localPanel
        .querySelector<HTMLButtonElement>(
          'button[data-testid="environment-sub-session"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[data-testid="environment-panel"]:not([hidden])'),
    ).not.toBeNull();
    localView.unmount();
  });

  it('does not leave the environment panel preserved after an unreachable remote click', async () => {
    window.localStorage.setItem('qwen-code-web-shell-chat-width', 'wide');

    listed([
      launch({
        daemonLink: 'devbox',
        workspaceCwd: '/srv/remote',
        workspaceId: 'ws-remote',
        workspaceGeneration: 'generation-remote',
      }),
    ]);
    const remoteView = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const remotePanel = await openEnvironmentPanel(remoteView.container);
    await act(async () => {
      remotePanel
        .querySelector<HTMLButtonElement>(
          'button[data-testid="environment-sub-session"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    act(() => {
      remoteView.container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    expect(
      document.querySelector('[data-testid="environment-panel"]:not([hidden])'),
    ).toBeNull();
    remoteView.unmount();
  });

  // A silent no-op and a raw i18n key both satisfy "no local tab opened", so
  // the notice itself is what pins the remote branch.
  it('names the linked daemon in the notice an unreachable remote row raises', async () => {
    listed([
      launch({
        daemonLink: 'devbox',
        workspaceCwd: '/srv/remote',
        workspaceId: 'ws-remote',
        workspaceGeneration: 'generation-remote',
      }),
    ]);
    const { container, unmount } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const panel = await openEnvironmentPanel(container);
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>(
          'button[data-testid="environment-sub-session"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      testState.toastRequestScopes.map((entry) => entry.message),
    ).toContain(
      'This sub-session runs on the linked daemon "devbox". Connect this browser to that daemon to open it.',
    );
    unmount();
  });

  // The injected translator must follow the shell's language, not a cached one.
  it('reports the unreachable link in the shell language', async () => {
    listed([
      launch({
        daemonLink: 'devbox',
        workspaceCwd: '/srv/remote',
        workspaceId: 'ws-remote',
        workspaceGeneration: 'generation-remote',
      }),
    ]);
    const { container, unmount } = renderApp({
      language: 'zh-CN',
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const panel = await openEnvironmentPanel(container);
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>(
          'button[data-testid="environment-sub-session"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      testState.toastRequestScopes.map((entry) => entry.message),
    ).toContain(
      '这个子会话运行在关联的 daemon「devbox」上。请先把这个浏览器连接到该 daemon，再打开它。',
    );
    unmount();
  });

  // A standalone session has no workspace context, yet the shell now lists its
  // launches: a foreign workspace must still be named before the row is clicked.
  it('badges a foreign-workspace launch in a standalone session', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    listed([
      launch(),
      launch({
        id: 'child-2',
        sessionId: 'child-2',
        workspaceCwd: '/tmp/other-repo',
        label: 'Foreign workspace launch',
      }),
      launch({
        id: 'child-3',
        sessionId: 'child-3',
        daemonLink: 'devbox',
        workspaceCwd: '/srv/remote',
        label: 'Remote launch',
      }),
    ]);
    const { container, unmount } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const panel = await openEnvironmentPanel(container);

    expect(
      Array.from(
        panel.querySelectorAll<HTMLElement>(
          '[data-testid="environment-sub-session-location"]',
        ),
      ).map((tag) => tag.textContent),
    ).toEqual(['other-repo', 'devbox']);
    unmount();
  });

  it('badges a foreign-workspace launch in a live workspace context', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    listed([
      launch(),
      launch({
        id: 'child-2',
        sessionId: 'child-2',
        workspaceCwd: '/tmp/other-repo',
        label: 'Foreign workspace launch',
      }),
    ]);
    const { container, unmount } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const panel = await openEnvironmentPanel(container);

    expect(
      Array.from(
        panel.querySelectorAll<HTMLElement>(
          '[data-testid="environment-sub-session-location"]',
        ),
      ).map((tag) => tag.textContent),
    ).toEqual(['other-repo']);
    unmount();
  });

  // Naming a foreign workspace must not come with a filter that blocks it:
  // an unlocked standalone session still opens the launch it just badged.
  it('opens a badged foreign-workspace launch from a standalone session', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    listed([
      launch({
        id: 'child-2',
        sessionId: 'child-2',
        workspaceCwd: '/tmp/other-repo',
        label: 'Foreign workspace launch',
        status: 'completed',
        endTime: 5,
      }),
    ]);
    const { container, unmount } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    const panel = await openEnvironmentPanel(container);
    expect(
      panel.querySelector('[data-testid="environment-sub-session-location"]')
        ?.textContent,
    ).toBe('other-repo');

    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>(
          'button[data-testid="environment-sub-session"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(activeTab()).toMatchObject({
      kind: 'session',
      sessionId: 'child-2',
      workspaceCwd: '/tmp/other-repo',
    });
    unmount();
  });

  it('routes active sub-session fleet state to the bottom composer task chips without mounting a top banner', async () => {
    listed([
      launch({ id: 'child-1', sessionId: 'child-1', status: 'running' }),
      launch({ id: 'child-2', sessionId: 'child-2', status: 'running' }),
    ]);
    const { container, unmount } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    await flush();

    expect(
      container.querySelector('[data-testid="sub-session-fleet-banner"]'),
    ).toBeNull();
    expect(testState.latestTaskChipsSessionKey).toBe('session-1');
    expect(testState.latestTaskChipsSubSessionFleet).toMatchObject({
      subSessions: [
        expect.objectContaining({ id: 'child-1', sessionId: 'child-1' }),
        expect.objectContaining({ id: 'child-2', sessionId: 'child-2' }),
      ],
    });
    expect(typeof testState.latestTaskChipsSubSessionFleet?.onOpenPanel).toBe(
      'function',
    );
    expect(
      typeof testState.latestTaskChipsSubSessionFleet?.onOpenSubSession,
    ).toBe('function');
    unmount();
  });

  it('omits the fleet panel opener on bottom chips when the environment panel cannot show sub-sessions', async () => {
    listed([
      launch({ id: 'child-1', sessionId: 'child-1', status: 'running' }),
      launch({ id: 'child-2', sessionId: 'child-2', status: 'running' }),
    ]);
    const { unmount } = renderApp({
      header: { items: ['title'] },
    });
    await flush();

    expect(testState.latestTaskChipsSubSessionFleet?.subSessions).toHaveLength(
      2,
    );
    expect(
      testState.latestTaskChipsSubSessionFleet?.onOpenPanel,
    ).toBeUndefined();
    expect(typeof testState.latestTaskChipsSubSessionFleet?.onAcknowledge).toBe(
      'function',
    );
    unmount();
  });
});
