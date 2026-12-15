// @vitest-environment jsdom
import {
  voiceWorkspaceStatus,
  sessionWorkflowSetting,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  mockStore,
  testState,
  rawEnqueuePrompt,
  editorFocus,
  settingsSetValue,
  qualifiedWorkspaceSettings,
  qualifiedWorkspaceVoice,
  qualifiedSetWorkspaceSetting,
  qualifiedSetVisionBridgeSettings,
  mockUseDaemonSessionActivityBridge,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  makePendingPermissionBlock,
  armVoiceWorkspacePicker,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';

import {
  type DaemonSessionClient,
  type DaemonSettingDescriptor,
} from '@qwen-code/sdk/daemon';
import type { WebShellApi } from './App';

import type { WebShellSettingsOptions } from './settings';

import { DEFAULT_SESSION_ACTION_ITEMS } from './components/sidebar/WebShellSidebar';

describe('App session callbacks', () => {
  it.each<undefined | Array<'details'>>([undefined, [], ['details']])(
    'applies the session-details allowlist to split panes: %j',
    async (items) => {
      const { container } = renderApp({
        sidebar: { sessionActions: { items } },
      });
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
          ?.click();
      });
      expect(testState.latestSplitViewProps?.showSessionDetails).toBe(
        (items ?? DEFAULT_SESSION_ACTION_ITEMS).includes('details'),
      );
    },
  );

  it('forwards the model management policy to split panes', async () => {
    const { container } = renderApp({
      modelManagement: { allowAdd: false, allowDelete: false },
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
    });
    expect(testState.latestSplitViewProps?.modelManagement).toEqual({
      allowAdd: false,
      allowDelete: false,
    });
  });

  it.each([false, true])(
    'does not rerender App for other split sessions (outer pending: %s)',
    async (outerPending) => {
      const { container, rerender } = renderApp();
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
          ?.click();
      });
      await flush();
      const report = testState.latestSplitViewProps!.onPendingPanesChange!;
      const ownerIds = outerPending ? [mockConnection.sessionId!] : [];
      await act(async () => report(ownerIds));
      // Clear setup-time calls so the guard below measures only this rerender.
      mockUseDaemonSessionActivityBridge.mockClear();
      rerender();
      expect(testState.latestSplitViewProps!.onPendingPanesChange).toBe(report);
      expect(mockUseDaemonSessionActivityBridge).toHaveBeenCalled();
      mockUseDaemonSessionActivityBridge.mockClear();
      for (const ids of [['foreign-session'], ['another-session'], []]) {
        await act(async () => report([...ownerIds, ...ids]));
        expect(mockUseDaemonSessionActivityBridge).not.toHaveBeenCalled();
      }
    },
  );

  it('keeps the outer approval notice until its current session is reported', async () => {
    const { container, rerender } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
    });
    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
    });
    expect(
      container.querySelector('[data-testid="split-initial"]')?.textContent,
    ).toContain(mockConnection.sessionId);
    const notice = () =>
      container.querySelector('[data-testid="split-approval-notice"]');
    expect(notice()).not.toBeNull();
    await act(async () => {
      testState.latestSplitViewProps?.onPendingPanesChange?.([
        mockConnection.sessionId!,
      ]);
    });
    expect(notice()).toBeNull();
    const previous = testState.latestSplitViewProps!.onPendingPanesChange!;
    const previousSessionId = mockConnection.sessionId!;
    await act(async () => {
      mockConnection.sessionId = 'outer-session-2';
      rerender();
    });
    const next = testState.latestSplitViewProps!.onPendingPanesChange!;
    expect(next).not.toBe(previous);
    await act(async () => next([previousSessionId]));
    expect(notice()).not.toBeNull();
    await act(async () => next(['outer-session-2']));
    expect(notice()).toBeNull();
    await act(async () => {
      testState.latestSplitViewProps?.onPendingPanesChange?.([]);
    });
    expect(notice()).not.toBeNull();
  });

  it('surfaces the outer approval as a split notice and returns to chat when clicked', async () => {
    // The overlay is suppressed under the split, so the outer approval would be
    // invisible; a notice banner (with a way back) is the only signal.
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-report-panes"]')
        ?.click();
    });

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    const notice = container.querySelector(
      '[data-testid="split-approval-notice"]',
    );
    expect(notice).not.toBeNull();
    // Its button leaves the split (mainView -> 'chat') so the approval overlay,
    // which only renders in chat, becomes visible and actionable.
    await act(async () => {
      notice!
        .querySelector('button')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
  });

  it('auto-closes the split view when the screen shrinks below the breakpoint', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });

    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    await act(async () => {
      large = false;
      changeHandler?.({ matches: false });
      await Promise.resolve();
    });
    // Shrinking below the large-screen breakpoint folds the split back to chat.
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
  });

  it('notifies controlled callers when a screen shrink closes the split view', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    const onSplitSessionIdsChange = vi.fn();

    const { container } = renderApp({
      sidebar: false,
      splitSessionIds: ['s1', 's2'],
      onSplitSessionIdsChange,
    });
    await flush();
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();

    await act(async () => {
      large = false;
      changeHandler?.({ matches: false });
      await Promise.resolve();
    });

    expect(onSplitSessionIdsChange).toHaveBeenCalledWith([]);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
  });

  it('folds the split without switching the chat session on shrink', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    mockConnection.sessionId = 'session-1';
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();

      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });

      // The split folds back to chat, but folding must leave the chat's own
      // connection untouched — switching sessions here would drop its session /
      // git-branch / URL context and break the lossless restore on regrow.
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
      expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('restores the split view when the screen grows back after a shrink', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();

      // Shrinking below the breakpoint folds the split away...
      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();

      // ...and growing back past it restores the same split (a transient resize
      // is lossless, not a permanent drop of the panes).
      await act(async () => {
        large = true;
        changeHandler?.({ matches: true });
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('defers split restoration while the Session Overview is open', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sessions-overview"]',
          )
          ?.click();
        await Promise.resolve();
      });

      await act(async () => {
        large = true;
        changeHandler?.({ matches: true });
        await Promise.resolve();
      });
      const panel = container.querySelector('[data-testid="inline-panel"]');
      expect(panel).not.toBeNull();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();

      await act(async () => {
        panel?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('does not restore a folded split when leaving the Session Overview with Back', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sessions-overview"]',
          )
          ?.click();
        await Promise.resolve();
      });

      await act(async () => {
        large = true;
        changeHandler?.({ matches: true });
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();

      // Back is explicit navigation, not a plain dismiss: the folded split
      // must not be restored over the fresh chat.
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="panel-back"]')
          ?.click();
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('hands a restored worktree client to the existing session load', async () => {
    const restoredSession = {
      sessionId: 'removed-session',
      workspaceCwd: '/work/secondary',
      clientId: 'restore-client',
    } as unknown as DaemonSessionClient;
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    mockSessionActions.loadSession.mockClear();

    await act(async () => {
      testState.latestSessionOverviewProps?.onOpenSession?.(
        'removed-session',
        '/work/secondary',
        undefined,
        restoredSession,
      );
      await Promise.resolve();
    });

    expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
      'removed-session',
      {
        workspaceCwd: '/work/secondary',
        sessionContext: { kind: 'workspace', cwd: '/work/secondary' },
        artifactCountHint: undefined,
        restoredSession,
      },
    );
  });

  it('does not restore a folded split when opening a session from the Session Overview', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sessions-overview"]',
          )
          ?.click();
        await Promise.resolve();
      });

      await act(async () => {
        large = true;
        changeHandler?.({ matches: true });
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();

      // Opening a session is explicit navigation: the folded split must not
      // be restored over the session the user chose.
      await act(async () => {
        await testState.latestSessionOverviewProps?.onOpenSession?.(
          'session-2',
        );
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('does not restore a folded split when the sidebar starts a new chat', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sessions-overview"]',
          )
          ?.click();
        await Promise.resolve();
      });
      await act(async () => {
        large = true;
        changeHandler?.({ matches: true });
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();

      // New chat is explicit navigation: the folded split must not be
      // restored over the fresh chat.
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('does not restore a folded split when the sidebar loads a session', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sessions-overview"]',
          )
          ?.click();
        await Promise.resolve();
      });
      await act(async () => {
        large = true;
        changeHandler?.({ matches: true });
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();

      // Loading a session is explicit navigation: the folded split must not
      // be restored over the session the user chose.
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="load-session"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('does not restore a folded split when the sidebar selects the current session', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sessions-overview"]',
          )
          ?.click();
        await Promise.resolve();
      });
      await act(async () => {
        large = true;
        changeHandler?.({ matches: true });
        await Promise.resolve();
      });

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="select-current-session"]',
          )
          ?.click();
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('does not hand out the overview split action below the large-screen breakpoint', async () => {
    let large = false;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });

    const { container } = renderApp();
    await flush();
    // The overview itself is reachable below the breakpoint...
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    // ...but a split cannot exist there, so the panel must not be handed the
    // split action at all.
    expect(testState.latestSessionOverviewProps?.onOpenSplit).toBeUndefined();
    // And a stale capture of the action must not fold-loop a phantom split
    // into existence that growing the window would resurrect.
    await act(async () => {
      testState.latestSessionOverviewProps?.onOpenSplit?.(['s1', 's2']);
      await Promise.resolve();
    });
    await act(async () => {
      large = true;
      changeHandler?.({ matches: true });
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).toBeNull();
  });

  it('auto-collapses the sidebar in a narrow split and expands it when wide', async () => {
    let wide = false;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          // Keep the large-screen (>=1024) query true so the split renders;
          // the >=1200 "sidebar has room" query is the one under test.
          if (query.includes('1200')) return wide;
          return query.includes('min-width');
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1200')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      const sidebar = () => container.querySelector('[data-testid="sidebar"]');
      // Narrow split (< 1200px): the sidebar collapses to free room for panes.
      expect(sidebar()?.getAttribute('data-collapsed')).toBe('true');

      // Grow past 1200px: the sidebar expands again.
      await act(async () => {
        wide = true;
        changeHandler?.({ matches: true });
        await Promise.resolve();
      });
      expect(sidebar()?.getAttribute('data-collapsed')).toBe('false');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('lands on the first pane, not an empty new chat, when a shrink closes a URL-driven split', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          // Capture the isLargeScreen (1024px) query specifically — not the
          // separate 1200px split-sidebar query — so flipping it drives the fold.
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    // The single chat has no session of its own — the split was entered from a
    // `?split=` deep link — so a naive close would strand on an empty new chat.
    mockConnection.sessionId = undefined;
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();

      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });

      // The split folds back to chat and re-attaches to the first pane's
      // session instead of stranding the user on an empty new chat.
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith('s1');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('keeps the chat on its own session (does not re-point to the first pane) when a shrink closes the split', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    // This chat HAS a session of its own — folding must leave it (and its git
    // branch / URL) untouched rather than re-pointing at the split's first pane.
    mockConnection.sessionId = 'own-session';
    window.history.replaceState(null, '', '/?split=s1,s2');

    try {
      const { container } = renderApp();
      await flush();
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).not.toBeNull();
      mockSessionActions.loadSession.mockClear();

      await act(async () => {
        large = false;
        changeHandler?.({ matches: false });
        await Promise.resolve();
      });

      // Folded back to chat, but the guard kept the existing session — no
      // re-point to the first pane.
      expect(
        container.querySelector('[data-testid="split-view-page"]'),
      ).toBeNull();
      expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('keeps the Session Overview open when the screen shrinks below the breakpoint', async () => {
    // The table handles narrow widths itself, so only split view remains gated
    // by the large-screen breakpoint.
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });

    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    await act(async () => {
      large = false;
      changeHandler?.({ matches: false });
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
  });

  it('keeps an explicitly opened scheduled-tasks page when its rail entry is omitted', async () => {
    const { container } = renderApp(
      { sidebar: { primaryNav: { items: ['newTask'] } } },
      undefined,
      false,
      true,
    );
    await flush();
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="scheduled-tasks-page"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-active-page'),
    ).toBe('scheduledTasks');
    expect(window.location.pathname).toBe('/scheduled-tasks');
  });

  it('dismisses the Scheduled Tasks page when an approval becomes pending', async () => {
    // The scheduled-tasks fullPage overlay covers the chat footer where the
    // approval renders, so an approval must close it too (like the panel).
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="scheduled-tasks-page"]'),
    ).not.toBeNull();

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="scheduled-tasks-page"]'),
    ).toBeNull();
  });

  it('opening Daemon Status closes the Scheduled Tasks page (mutually exclusive full-pane views)', async () => {
    // Regression: both are full-pane views; the Scheduled Tasks fullPage is a
    // position:absolute overlay, so opening Daemon Status while it was up left
    // the panel rendered *behind* it — the button looked dead.
    const { container } = renderApp();
    await flush();

    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="scheduled-tasks-page"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-daemon-status"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="scheduled-tasks-page"]'),
    ).toBeNull();
  });

  it('opening Scheduled Tasks closes an open Settings/Status panel', async () => {
    const { container } = renderApp();
    await flush();

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="scheduled-tasks-page"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
  });

  it('keeps the panel open when transcript blocks carry no actionable approval', async () => {
    // Negative control: a resolved permission is not actionable, so the panel
    // must stay put (guards against an unconditional "close on any block").
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock({ resolved: true })];
      rerender();
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
  });

  it('keeps the composer dormant (dialogOpen) while an approval overlay is up', async () => {
    // Regression: after the panel auto-closes for an approval, interactionBlocked
    // flips false. Unless dialogOpen also keys off the pending approval,
    // useComposerCore refocuses the composer and ToolApproval — which ignores
    // keys from editable targets — stops responding to its approval shortcuts.
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      features: ['voice_transcribe'],
    } as typeof mockWorkspace.capabilities;
    const { rerender } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.dialogOpen).toBe(false);
    const voiceTarget = testState.latestChatEditorProps?.voiceTarget;
    const voiceStatusRevision =
      testState.latestChatEditorProps?.voiceStatusRevision;
    expect(voiceTarget).toBeDefined();

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });

    expect(testState.latestChatEditorProps?.dialogOpen).toBe(true);
    expect(testState.latestChatEditorProps?.disabled).toBe(true);
    expect(testState.latestChatEditorProps?.voiceTarget).toBe(voiceTarget);
    expect(testState.latestChatEditorProps?.voiceStatusRevision).toBe(
      voiceStatusRevision,
    );
  });

  it('keeps an active Voice owner stable while a normal dialog is open', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      features: ['voice_transcribe'],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();
    const voiceTarget = testState.latestChatEditorProps?.voiceTarget;
    expect(voiceTarget).toBeDefined();

    act(() => {
      testState.latestChatEditorProps?.onToggleShortcuts?.();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
    expect(testState.latestChatEditorProps?.disabled).toBe(true);
    expect(testState.latestChatEditorProps?.voiceTarget).toBe(voiceTarget);
  });

  it('dismisses an open sub-dialog (model picker) when an approval becomes pending', async () => {
    // A DialogShell sub-dialog left open would sit (backdrop) over the approval
    // overlay in the chat footer, hiding it — and, for the approval-mode picker,
    // let the user yolo-approve an unseen tool call. /model (no arg) opens the
    // picker; an approval must dismiss it.
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/model';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
  });

  it('opens the Changes dialog for /diff and does not forward it to the agent', async () => {
    // /diff is intercepted locally — it opens the working-tree Changes dialog
    // rather than being forwarded to the daemon/agent as a prompt.
    const { container } = renderApp();
    await flush();

    testState.prompt = '/diff';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('opens the Pull requests dialog for /prs when the daemon supports it', async () => {
    mockWorkspace.capabilities = {
      features: ['workspace_github_prs'],
      workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    testState.prompt = '/prs';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('does not open the Pull requests dialog for /prs without the capability', async () => {
    // Default capabilities carry no features — /prs only shows a toast.
    const { container } = renderApp();
    await flush();

    testState.prompt = '/prs';
    await clickSubmit(container);
    await flush();

    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('marks the approval overlay keyboard-active when it appears', async () => {
    // Focus itself is owned by ToolApproval/AskUserQuestion (covered by their
    // own tests); the app's job is to render the overlay and tell it to grab
    // focus (keyboardActive) once it's the topmost surface.
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(testState.latestToolApprovalKeyboardActive).toBe(true);
  });

  it('marks the ask-user question overlay keyboard-active when it appears', async () => {
    // Symmetric to the ToolApproval case: guards against askUserOverlayVisible
    // being mis-derived (e.g. from pendingToolApproval) so the question overlay
    // would never pull focus.
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(testState.latestAskUserQuestionKeyboardActive).toBe(true);
  });

  it('routes AskUserQuestion submission errors to an error toast', async () => {
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender({ onToast });
      await Promise.resolve();
    });

    act(() => {
      testState.latestAskUserQuestionOnError?.(
        new Error('Submit option is unavailable'),
        'Failed to submit answer',
      );
    });

    expect(onToast).toHaveBeenCalledWith(
      'error',
      'Submit option is unavailable',
    );
  });

  it('closes the panel on Escape from outside the sidebar', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    const panel = container.querySelector('[data-testid="inline-panel"]');
    expect(panel).not.toBeNull();

    await act(async () => {
      panel?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
  });

  it('keeps the panel open on Escape originating inside the sidebar', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    const sidebar = container.querySelector('[data-testid="sidebar"]');
    await act(async () => {
      sidebar?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
  });

  it('marks the composer dormant (dialogOpen) while a panel replaces the chat', async () => {
    const { container } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.dialogOpen).toBe(false);

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(testState.latestChatEditorProps?.dialogOpen).toBe(true);
  });

  it('blocks app-level shortcuts while an external modal is registered', async () => {
    const { container } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.dialogOpen).toBe(false);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="interaction-blocker"]')
        ?.click();
      await Promise.resolve();
    });

    expect(testState.latestChatEditorProps?.dialogOpen).toBe(true);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          key: 'l',
        }),
      );
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          key: 'y',
        }),
      );
    });

    expect(mockStore.reset).not.toHaveBeenCalled();
    expect(mockStore.dispatch).not.toHaveBeenCalled();
  });

  it('restores composer focus after an approval resolves following a panel auto-close', async () => {
    // Regression: on panel auto-close the editor focus is intentionally skipped
    // (the approval owns the keyboard); when the approval later resolves with no
    // panel to return to, focus must come back to the composer rather than being
    // orphaned on <body>.
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    editorFocus.mockClear();

    await act(async () => {
      testState.blocks = [];
      rerender();
      await Promise.resolve();
    });
    expect(editorFocus).toHaveBeenCalled();
  });

  it('closes the panel and restores composer focus on Back button click', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    editorFocus.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="panel-back"]')
        ?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expect(editorFocus).toHaveBeenCalled();
  });

  it('loads existing Live settings from its rail entry only while open', async () => {
    testState.settings = [
      {
        ...sessionWorkflowSetting(),
        key: 'experimental.liveVoice.enabled',
        values: { effective: false },
      },
    ];
    mockWorkspace.client.liveSetupStatus.mockResolvedValueOnce({
      v: 1,
      enabled: false,
      keyConfigured: false,
      model: 'qwen3.5-omni-plus-realtime',
      shortcut: '',
      install: { state: 'not-installed' },
      live: { v: 1, available: false, state: 'unavailable', shortcut: '' },
    });
    const { container } = renderApp({
      sidebar: { showLive: true, primaryNav: { items: ['live'] } },
    });
    await flush();
    mockWorkspace.client.liveSetupStatus.mockClear();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-live"]')!
        .click(),
    );
    await flush();
    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Settings');
    expect(mockWorkspace.client.liveSetupStatus).toHaveBeenCalledOnce();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sidebar-settings"]',
        )!
        .click(),
    );
    await flush();
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(mockWorkspace.client.liveSetupStatus).toHaveBeenCalledOnce();
  });

  it('reads Live setup only in Settings even when the host hides the Live sidebar group', async () => {
    testState.settings = [
      {
        ...sessionWorkflowSetting(),
        key: 'experimental.liveVoice.enabled',
        values: { effective: false },
      },
    ];
    mockWorkspace.client.liveSetupStatus.mockClear();
    const { container } = renderApp({ sidebar: { showLive: false } });
    await flush();
    expect(mockWorkspace.client.liveSetupStatus).not.toHaveBeenCalled();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(mockWorkspace.client.liveSetupStatus).toHaveBeenCalledOnce();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="panel-back"]')!
        .click(),
    );
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(mockWorkspace.client.liveSetupStatus).toHaveBeenCalledOnce();
  });

  it('returns the sidebar page to Home when the Live settings panel closes', async () => {
    testState.settings = [
      {
        ...sessionWorkflowSetting(),
        key: 'experimental.liveVoice.enabled',
        values: { effective: false },
      },
    ];
    mockWorkspace.client.liveSetupStatus.mockResolvedValueOnce({
      v: 1,
      enabled: false,
      keyConfigured: false,
      model: 'qwen3.5-omni-plus-realtime',
      shortcut: '',
      install: { state: 'not-installed' },
      live: { v: 1, available: false, state: 'unavailable', shortcut: '' },
    });
    const { container, rerender } = renderApp({
      sidebar: { showLive: true, primaryNav: { items: ['live'] } },
    });
    await flush();
    const sidebarPage = () =>
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-active-page');
    expect(sidebarPage()).toBe('home');

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-live"]')!
        .click(),
    );
    await flush();
    expect(sidebarPage()).toBe('live');

    // An approval surfacing force-closes the panel; the sidebar section must
    // follow back to the session instead of pinning the closed panel's column.
    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expect(sidebarPage()).toBe('home');
  });

  it('keeps the Channels column when a channel session opens from its panel', async () => {
    mockConnection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_source_metadata'],
    };
    const { container } = renderApp({
      sidebar: { primaryNav: { items: ['channels'] } },
    });
    await flush();
    const sidebarPage = () =>
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-active-page');

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-channels"]')!
        .click(),
    );
    await flush();
    expect(sidebarPage()).toBe('channels');

    // Opening a conversation closes the panel; the Channels column and its
    // rail selection must survive instead of snapping back to Home.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')!
        .click();
      await Promise.resolve();
    });
    await flush();
    expect(sidebarPage()).toBe('channels');
  });

  it('restores Home with one rail click from the Live panel in a Live session', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    const { container } = renderApp({
      sidebar: { showLive: true, primaryNav: { items: ['live'] } },
    });
    await flush();
    const sidebarPage = () =>
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-active-page');
    expect(sidebarPage()).toBe('live');

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-live"]')!
        .click(),
    );
    await flush();
    expect(sidebarPage()).toBe('live');

    // The explicit Home choice must stick: the panel close must not revert
    // the section to the Live session default.
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-home"]')!
        .click(),
    );
    await flush();
    expect(sidebarPage()).toBe('home');
  });

  it('keeps the sidebar on the Home page in split view', async () => {
    const { container } = renderApp({
      sidebar: { showLive: true, primaryNav: { items: ['live'] } },
    });
    await flush();
    const sidebarPage = () =>
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-active-page');
    expect(sidebarPage()).toBe('home');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    // 'split' must not leak as a sidebar page: a wide split keeps the home
    // column (the folded-rail path is driven by the collapsed prop instead).
    expect(sidebarPage()).toBe('home');
  });

  it('closes the compact drawer when the rail Home entry is opened', async () => {
    const observers = new Map<Element, ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      unobserve(element: Element) {
        observers.delete(element);
      }
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      const shellRef = createRef<WebShellApi>();
      const { container } = renderApp({
        sidebar: { showLive: true, primaryNav: { items: ['live'] } },
        shellRef,
      });
      await flush();
      const layout = container.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const shellRoot = container.querySelector('[data-web-shell-root]')!;
      const resize = observers.get(layout)!;
      Object.defineProperty(layout, 'clientWidth', {
        configurable: true,
        value: 560,
      });
      await act(async () => {
        resize([], {} as ResizeObserver);
      });
      expect(shellRoot.hasAttribute('data-compact-sidebar')).toBe(true);
      await act(async () => {
        shellRef.current?.openSessionDrawer();
      });
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).not.toBeNull();

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-home"]')!
          .click();
        await Promise.resolve();
      });

      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).toBeNull();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('does not persist the desktop collapse preference from a drawer Home tap', async () => {
    const observers = new Map<Element, ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      unobserve(element: Element) {
        observers.delete(element);
      }
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      const shellRef = createRef<WebShellApi>();
      const { container } = renderApp({
        sidebar: { showLive: true, primaryNav: { items: ['live'] } },
        shellRef,
      });
      await flush();
      const layout = container.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const resize = observers.get(layout)!;
      Object.defineProperty(layout, 'clientWidth', {
        configurable: true,
        value: 560,
      });
      await act(async () => {
        resize([], {} as ResizeObserver);
      });
      await act(async () => {
        shellRef.current?.openSessionDrawer();
      });
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).not.toBeNull();

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-home"]')!
          .click();
        await Promise.resolve();
      });

      // The rail Home entry stays tappable inside the forced-open drawer, and
      // a tap that only navigates must not write the desktop collapse
      // preference; restoring a genuinely collapsed rail is the sidebar's own
      // responsibility through openNavigation.
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).toBeNull();
      expect(
        window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
      ).toBeNull();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('keeps the Live voice trigger reachable when the Live page hides the chat', async () => {
    testState.settings = [
      {
        ...sessionWorkflowSetting(),
        key: 'experimental.liveVoice.enabled',
        values: { effective: false },
      },
    ];
    mockWorkspace.client.liveSetupStatus.mockResolvedValueOnce({
      v: 1,
      enabled: false,
      keyConfigured: false,
      model: 'qwen3.5-omni-plus-realtime',
      shortcut: '',
      install: { state: 'not-installed' },
      live: { v: 1, available: false, state: 'unavailable', shortcut: '' },
    });
    const { container } = renderApp({
      sidebar: { showLive: true, primaryNav: { items: ['live'] } },
    });
    await flush();
    // The mocked sidebar never registers its slot, so the composer's voice
    // button has no portal target until the Live page header offers one.
    expect(
      testState.latestChatEditorProps?.liveVoicePortalContainer ?? null,
    ).toBeNull();

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-live"]')!
        .click(),
    );
    await flush();

    const slot = container.querySelector('[data-live-voice-page-slot]');
    expect(slot).not.toBeNull();
    expect(testState.latestChatEditorProps?.liveVoicePortalContainer).toBe(
      slot,
    );
  });

  it('enables providers only while Settings is open', async () => {
    const { container } = renderApp();
    await flush();
    expect(testState.latestProvidersHookOptions).toEqual({
      autoLoad: false,
      enabled: false,
    });

    for (let opening = 0; opening < 2; opening += 1) {
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      expect(testState.latestProvidersHookOptions).toEqual({
        autoLoad: true,
        enabled: true,
      });

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="panel-back"]')!
          .click();
      });
      expect(testState.latestProvidersHookOptions).toEqual({
        autoLoad: false,
        enabled: false,
      });
    }
  });

  it.each([
    { sessionId: undefined, text: '/auth' },
    { sessionId: 's1', text: '/auth' },
    // The daemon resolves altNames and tolerates whitespace after the slash;
    // the interception must match that or these slip through to the daemon.
    { sessionId: undefined, text: '/login' },
    { sessionId: 's1', text: '/login' },
    { sessionId: undefined, text: '/connect' },
    { sessionId: 's1', text: '/connect' },
    { sessionId: undefined, text: '/ auth' },
    { sessionId: 's1', text: '/ auth' },
    { sessionId: undefined, text: '/config model.name=unlisted-model' },
    { sessionId: 's1', text: '/config model.name=unlisted-model' },
    { sessionId: 's1', text: '/config security.auth.useExternal' },
    { sessionId: 's1', text: '/ config model.name=unlisted-model' },
  ])(
    'blocks host-disabled model setup in welcome/session (session $sessionId, input "$text") when the host callback declines',
    async ({ sessionId, text }) => {
      mockConnection.sessionId = sessionId;
      const onToast = vi.fn();
      const onSlashCommand = vi.fn(() => false);
      // No hiddenSlashCommands pre-filter here: the allowAdd clause itself
      // must be what removes /auth from the suggestion list.
      const { container } = renderApp({
        modelManagement: { allowAdd: false, allowDelete: false },
        onSlashCommand,
        onToast,
      });
      await flush();
      expect(testState.latestChatEditorProps?.commands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'auth' })]),
      );
      testState.prompt = text;
      await clickSubmit(container);
      await flush();
      // The host's documented override runs before the refusal; inputs with
      // whitespace after the slash never reach it because the handler pattern
      // needs a token right after the slash.
      expect(onSlashCommand).toHaveBeenCalledTimes(
        text.startsWith('/ ') ? 0 : 1,
      );
      expect(onToast).toHaveBeenCalledWith(
        'info',
        'Adding models is disabled by the host.',
      );
      expect(
        container.querySelector('[data-testid="dialog-shell"]'),
      ).toBeNull();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    },
  );

  it('preserves non-provisioning /config under allowAdd: false', async () => {
    mockConnection.commands = [
      { name: 'auth', description: 'Auth', source: 'builtin-command' },
      { name: 'config', description: 'Config', source: 'builtin-command' },
    ];
    const onToast = vi.fn();
    const { container } = renderApp({
      modelManagement: { allowAdd: false },
      onToast,
    });
    await flush();
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'config' })]),
    );
    for (const text of ['/config model.name', '/config general.vimMode=true']) {
      testState.prompt = text;
      await clickSubmit(container);
      await flush();
    }
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    expect(onToast).not.toHaveBeenCalled();
  });

  it('lets the host take over /auth when model setup is disabled', async () => {
    const onToast = vi.fn();
    const onSlashCommand = vi.fn(() => true);
    const { container } = renderApp({
      modelManagement: { allowAdd: false, allowDelete: false },
      onSlashCommand,
      onToast,
    });
    await flush();
    testState.prompt = '/auth';
    await clickSubmit(container);
    await flush();
    expect(onSlashCommand).toHaveBeenCalledWith({
      command: 'auth',
      args: '',
      input: '/auth',
    });
    expect(onToast).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('keeps a project command shadowing a setup alias runnable under allowAdd: false', async () => {
    mockConnection.commands = [
      {
        name: 'auth',
        description: 'Configure models',
        source: 'builtin-command',
        altNames: ['connect', 'login'],
      },
      { name: 'login', description: 'Project login', source: 'project' },
    ];
    const { container } = renderApp({
      modelManagement: { allowAdd: false, allowDelete: false },
    });
    await flush();
    // The shadowing project command stays advertised …
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'login' })]),
    );
    // … while the builtin auth entry it shadows part of stays hidden.
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'auth' })]),
    );
    testState.prompt = '/login staging';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/login staging',
      expect.anything(),
    );
  });

  it.each(['project', 'missing'] as const)(
    'does not latch an invisible auth dialog for %s auth identity',
    async (identity) => {
      mockConnection.commands =
        identity === 'project'
          ? [
              { name: 'help', description: 'Help', source: 'builtin-command' },
              { name: 'auth', description: 'Project auth', source: 'project' },
            ]
          : [{ name: 'help', description: 'Help', source: 'builtin-command' }];
      const { container, rerender } = renderApp({
        modelManagement: { allowAdd: false },
      });
      await flush();
      testState.prompt = '/auth';
      await clickSubmit(container);
      await flush();
      expect(
        container.querySelector('[data-testid="dialog-shell"]'),
      ).toBeNull();
      expect(testState.latestChatEditorProps?.disabled).toBeFalsy();
      testState.prompt = 'ordinary follow-up';
      await clickSubmit(container);
      await flush();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        'ordinary follow-up',
        expect.anything(),
      );
      rerender({ modelManagement: { allowAdd: true } });
      await flush();
      expect(
        container.querySelector('[data-testid="dialog-shell"]'),
      ).toBeNull();
    },
  );

  it.each([undefined, 'session-1'])(
    'refuses rewritten plan model setup before dispatch (session %s)',
    async (sessionId) => {
      mockConnection.sessionId = sessionId;
      const onToast = vi.fn();
      const { container } = renderApp({
        modelManagement: { allowAdd: false },
        onToast,
      });
      await flush();
      testState.prompt = '/plan /auth';
      await clickSubmit(container);
      await flush();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
      expect(onToast).toHaveBeenCalledWith(
        'info',
        'Adding models is disabled by the host.',
      );
    },
  );

  it('refuses rewritten plan model setup after policy tightens during mode change', async () => {
    const prepared = deferred<{ prompt: string }>();
    const prepareSubmit = vi.fn(() => prepared.promise);
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ prepareSubmit, onToast });
    await flush();
    testState.prompt = '/plan /auth';
    await clickSubmit(container);
    await flush();
    expect(prepareSubmit).toHaveBeenCalledOnce();
    rerender({ prepareSubmit, modelManagement: { allowAdd: false }, onToast });
    await act(async () => {
      prepared.resolve({ prompt: '/auth' });
      await prepared.promise;
    });
    await flush();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'info',
      'Adding models is disabled by the host.',
    );
  });

  it('refuses prepared model setup using the latest host policy', async () => {
    const prepared = deferred<{ prompt: string }>();
    const prepareSubmit = vi.fn(() => prepared.promise);
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ prepareSubmit, onToast });
    await flush();
    testState.prompt = 'ordinary input';
    await clickSubmit(container);
    expect(prepareSubmit).toHaveBeenCalledOnce();
    rerender({ prepareSubmit, onToast, modelManagement: { allowAdd: false } });
    await act(async () => {
      prepared.resolve({ prompt: '/auth' });
      await prepared.promise;
    });
    await flush();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'info',
      'Adding models is disabled by the host.',
    );
  });

  it('preserves an explicit host auth menu command when model setup is disabled', async () => {
    mockConnection.commands = [
      { name: 'help', description: 'Help', source: 'builtin-command' },
    ];
    const onSlashCommand = vi.fn(() => true);
    const { container } = renderApp({
      modelManagement: { allowAdd: false },
      additionalSlashCommands: [{ name: 'auth', description: 'Host auth' }],
      onSlashCommand,
    });
    await flush();
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'auth' })]),
    );
    testState.prompt = '/auth';
    await clickSubmit(container);
    await flush();
    expect(onSlashCommand).toHaveBeenCalledWith({
      command: 'auth',
      args: '',
      input: '/auth',
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
  });

  it('hides fallback local auth without a matching daemon builtin', async () => {
    mockConnection.commands = [
      { name: 'help', description: 'Help', source: 'builtin-command' },
    ];
    renderApp({ modelManagement: { allowAdd: false } });
    await flush();
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'auth' })]),
    );
  });

  it('applies current model-management policy to retained settings callbacks and closes auth', async () => {
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    const oldActions = testState.latestModelManagement!;
    const oldDispatchPolicy = testState.queuedPromptDispatchError!;
    expect(oldDispatchPolicy('/auth')).toBeUndefined();
    act(() => oldActions.onAddModel?.());
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
    rerender({ modelManagement: { allowAdd: false, allowDelete: false } });
    await flush();
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    expect(oldDispatchPolicy('/auth')).toBe(
      'Adding models is disabled by the host.',
    );
    expect(oldDispatchPolicy('/model')).toBeUndefined();
    act(() => {
      oldActions.onAddModel?.();
      oldActions.onDeleteModel?.({ authType: 'openai', modelId: 'example' });
    });
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    expect(mockWorkspaceActions.deleteModel).not.toHaveBeenCalled();
    rerender({ modelManagement: {} });
    await flush();
    expect(container.querySelector('[data-testid="dialog-shell"]')).toBeNull();
    testState.prompt = '/auth';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
  });

  it('forwards host settings filters to the settings page and updates them at runtime', async () => {
    const settings: WebShellSettingsOptions = {
      excludeItems: ['setting:fast-model', 'builtin:model-management'],
    };
    const { container, rerender } = renderApp({ settings });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(testState.latestSettingsPresentation).toBe(settings);

    const updated: WebShellSettingsOptions = {
      includeItems: ['setting:language', 'builtin:chat-width'],
      excludeItems: ['setting:language'],
    };
    rerender({ settings: updated });
    await flush();
    expect(testState.latestSettingsPresentation).toBe(updated);

    rerender({ settings: undefined });
    await flush();
    expect(testState.latestSettingsPresentation).toBeUndefined();
  });

  it('opens a settings-launched picker allowed by the allowlist across rerenders', async () => {
    const { container, rerender } = renderApp({
      settings: { includeItems: ['setting:fast-model'] },
    });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    const openFastModel = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-fast-model"]',
    );
    expect(openFastModel).not.toBeNull();
    await act(async () => {
      openFastModel?.click();
    });
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    // A still-including presentation update must not close the open picker.
    rerender({ settings: { includeItems: ['setting:fast-model'] } });
    await flush();
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
  });

  it('opens settings Add Model when the allowlist includes model management', async () => {
    const { container, rerender } = renderApp({
      settings: { includeItems: ['builtin:model-management'] },
    });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      testState.latestModelManagement?.onAddModel?.();
    });
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
    rerender({ settings: { includeItems: ['builtin:model-management'] } });
    await flush();
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
  });

  it('opens a settings-launched voice picker allowed by the allowlist across rerenders', async () => {
    const { voiceStatus, voiceResult } = armVoiceWorkspacePicker();
    const onToast = vi.fn();
    const { container, rerender } = renderApp({
      settings: { includeItems: ['setting:voice-model'] },
      onToast,
    });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')
        ?.click();
      await Promise.resolve();
    });
    expect(qualifiedWorkspaceVoice).toHaveBeenCalledOnce();
    expect(qualifiedWorkspaceVoice).toHaveBeenCalledWith(undefined, {
      refreshModels: true,
    });
    await act(async () => {
      voiceResult.resolve({
        ...voiceStatus,
        modelCatalogWarning: 'Using cached account models',
      });
      await Promise.resolve();
    });
    await flush();
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      'Using cached account models',
    );
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    // A still-including presentation update must not close the open picker.
    rerender({ settings: { includeItems: ['setting:voice-model'] } });
    await flush();
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
  });

  it.each(['exclusion', 'allowlist'] as const)(
    'closes hidden settings Add Model without restricting command auth (%s)',
    async (filter) => {
      const { container, rerender } = renderApp();
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      await act(async () => {
        testState.latestModelManagement?.onAddModel?.();
      });
      expect(
        container.querySelector('[data-testid="dialog-shell"]'),
      ).not.toBeNull();
      rerender({
        settings:
          filter === 'exclusion'
            ? { excludeItems: ['builtin:model-management'] }
            : { includeItems: [] },
      });
      await flush();
      expect(
        container.querySelector('[data-testid="dialog-shell"]'),
      ).toBeNull();
      testState.prompt = '/auth';
      await clickSubmit(container);
      await flush();
      expect(
        container.querySelector('[data-testid="dialog-shell"]'),
      ).not.toBeNull();
      rerender({
        settings:
          filter === 'exclusion'
            ? { excludeItems: ['builtin:model-management'] }
            : { includeItems: [] },
      });
      await flush();
      expect(
        container.querySelector('[data-testid="dialog-shell"]'),
      ).not.toBeNull();
    },
  );

  it.each(['exclusion', 'allowlist'] as const)(
    'closes a hidden settings picker and still allows a command-launched picker (%s)',
    async (filter) => {
      const { container, rerender } = renderApp();
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
          ?.click();
      });
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).not.toBeNull();
      rerender({
        settings:
          filter === 'exclusion'
            ? { excludeItems: ['setting:fast-model'] }
            : { includeItems: [] },
      });
      await flush();
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).toBeNull();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
          ?.click();
      });
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).toBeNull();
      testState.prompt = '/model --fast';
      await clickSubmit(container);
      await flush();
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).not.toBeNull();
    },
  );

  it('keeps a /model picker open when a stale settings key is excluded', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const voiceStatus = voiceWorkspaceStatus('/work/secondary');
    const voiceResult = deferred<typeof voiceStatus>();
    qualifiedWorkspaceVoice.mockReturnValue(voiceResult.promise);
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    // Start the settings Voice picker with the status fetch in flight, so
    // 'voiceModel' stays in the settings-dialog key ref.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')
        ?.click();
      await Promise.resolve();
    });
    // /model opens a 'main' picker without touching the settings-dialog key.
    testState.prompt = '/model';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    rerender({ settings: { excludeItems: ['setting:voice-model'] } });
    await flush();
    // The exclusion owns only the voice picker; the /model picker stays.
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    await act(async () => {
      voiceResult.resolve(voiceStatus);
      await Promise.resolve();
    });
  });

  it('keeps the exclusion armed across a /model sub-path that opens no dialog', async () => {
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-modelFallbacks-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="fallbacks-confirm"]'),
    ).not.toBeNull();
    // A /model sub-path that only writes a setting opens no dialog, so it
    // must not clear the key that arms exclusion for the open dialog.
    testState.prompt = '/model --vision qwen-vl-max';
    await clickSubmit(container);
    await flush();
    rerender({ settings: { excludeItems: ['setting:model-fallbacks'] } });
    await flush();
    expect(
      container.querySelector('[data-testid="fallbacks-confirm"]'),
    ).toBeNull();
  });

  it('writes only the timeout for the primary workspace', async () => {
    mockConnection.workspaceCwd = '/workspace';
    const { container } = renderApp();
    await flush();
    testState.prompt = '/model --timeout 90000ms --vision';
    await clickSubmit(container);
    await flush();
    expect(settingsSetValue.mock.calls).toEqual([
      ['workspace', 'visionBridgeTimeoutMs', 90_000],
    ]);
    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('uses the secondary workspace for the vision picker, timeout command and settings panel', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      features: ['workspace_qualified_rest_core', 'workspace_settings'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    };
    const timeoutSetting: DaemonSettingDescriptor = {
      key: 'visionBridgeTimeoutMs',
      type: 'integer',
      label: 'Vision Bridge Timeout (ms)',
      category: 'Model',
      requiresRestart: true,
      default: undefined,
      values: { effective: 30_000, workspace: 30_000 },
    };
    const modelSetting: DaemonSettingDescriptor = {
      key: 'visionModel',
      type: 'string',
      label: 'Vision Model',
      category: 'Model',
      requiresRestart: false,
      default: '',
      values: { effective: 'primary-vl', workspace: 'primary-vl' },
    };
    testState.settings = [timeoutSetting, modelSetting];
    qualifiedWorkspaceSettings.mockResolvedValue({
      v: 1,
      settings: [
        { ...timeoutSetting, values: { effective: 90_000, workspace: 90_000 } },
        {
          ...modelSetting,
          values: { effective: 'secondary-vl', workspace: 'secondary-vl' },
        },
      ],
    });
    const { container } = renderApp();
    await flush();
    testState.prompt = '/model --vision --timeout 60';
    await clickSubmit(container);
    await flush();
    expect(mockWorkspace.client.workspaceById).toHaveBeenCalledWith(
      'secondary',
    );
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'visionBridgeTimeoutMs',
      60_000,
    );

    testState.prompt = '/model --vision';
    await clickSubmit(container);
    await flush();
    const picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(picker?.getAttribute('data-current-model-id')).toBe('secondary-vl');
    await act(async () => picker?.click());
    // Command-launched (unscoped) vision picker offers the session's ACP models.
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'visionModel',
      'qwen',
    );

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      testState.latestSettingsState?.settings.find(
        (setting) => setting.key === 'visionBridgeTimeoutMs',
      )?.values.effective,
    ).toBe(90_000);
    expect(
      testState.latestSettingsState?.settings.find(
        (setting) => setting.key === 'visionModel',
      )?.values.workspace,
    ).toBe('secondary-vl');
    await testState.latestSettingsState?.setValue(
      'workspace',
      'visionBridgeTimeoutMs',
      120_000,
    );
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'visionBridgeTimeoutMs',
      120_000,
    );
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it('keeps the standalone User timeout editor without borrowing a workspace value', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    testState.settings = [
      {
        key: 'visionBridgeTimeoutMs',
        type: 'integer',
        label: 'Vision Bridge Timeout (ms)',
        category: 'Model',
        requiresRestart: true,
        default: undefined,
        values: { effective: 30_000, user: 45_000, workspace: 30_000 },
      },
    ];
    const { container } = renderApp();
    await flush();
    const settingsButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-sidebar-settings"]',
    );
    expect(settingsButton).not.toBeNull();
    await act(async () => settingsButton?.click());
    await flush();
    const state = testState.latestSettingsState;
    expect(state).not.toBeNull();
    expect(
      state?.settings.find((setting) => setting.key === 'visionBridgeTimeoutMs')
        ?.values,
    ).toEqual({ effective: 45_000, user: 45_000 });
    await state?.setValue('user', 'visionBridgeTimeoutMs', 60_000);
    expect(settingsSetValue.mock.calls).toEqual([
      ['user', 'visionBridgeTimeoutMs', 60_000],
    ]);
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
  });

  it('sends a model and timeout together in one request without a fallback on failure', async () => {
    mockConnection.workspaceCwd = '/workspace';
    const client = {
      ...mockWorkspace.client.workspaceByCwd(),
      setVisionBridgeSettings: qualifiedSetVisionBridgeSettings,
    };
    mockWorkspace.client.workspaceByCwd.mockReturnValue(client);
    mockWorkspace.client.workspaceByCwd.mockClear();
    qualifiedSetVisionBridgeSettings.mockRejectedValueOnce(
      new Error('write failed'),
    );
    const { container } = renderApp();
    await flush();
    testState.prompt = '/model --vision qwen-vl --timeout 45';
    await clickSubmit(container);
    await flush();
    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/workspace',
    );
    expect(qualifiedSetVisionBridgeSettings.mock.calls).toEqual([
      ['qwen-vl', 45_000],
    ]);
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it.each([
    '/model --vision qwen-vl --timeout 1.5',
    '/model --vision --timeout 60 --timeout abc',
    '/model --vision --timeout 60 --global',
    '/model --vision qwen-vl --timeout 60 --',
    '/model --vision --timeout=60',
    '/model --voice --timeout 60',
  ])('rejects %s without writing', async (prompt) => {
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    settingsSetValue.mockClear();
    testState.prompt = prompt;
    await clickSubmit(container);
    await flush();
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
    expect(qualifiedSetVisionBridgeSettings).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringMatching(/^Invalid /),
    );
    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('does not close a command-launched fast picker when its setting is excluded', async () => {
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    // The command takes over the picker surface and clears the settings key.
    testState.prompt = '/model --fast';
    await clickSubmit(container);
    await flush();
    rerender({ settings: { excludeItems: ['setting:fast-model'] } });
    await flush();
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
  });

  it('does not close a command auth dialog when its settings key was cleared at launch', async () => {
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      testState.latestModelManagement?.onAddModel?.();
    });
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
    testState.prompt = '/auth';
    await clickSubmit(container);
    await flush();
    rerender({ settings: { excludeItems: ['builtin:model-management'] } });
    await flush();
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
  });

  it('keeps a settings fast picker excludable across an /auth command', async () => {
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    // /auth takes over only the Add Model surface, so the fast picker's
    // settings key must stay armed and the exclusion must still close it.
    testState.prompt = '/auth';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
    rerender({ settings: { excludeItems: ['setting:fast-model'] } });
    await flush();
    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
  });

  it('does not close a settings fast picker when /auth launches without an exclusion', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    testState.prompt = '/auth';
    await clickSubmit(container);
    await flush();
    // The command opens the auth dialog over the picker without closing it, so
    // the close in the exclusion case above must come from the exclusion.
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();
  });

  // Verify deferred approval-mode staging: switching does not write immediately
  // or auto-approve pending cards, consecutive switches keep the latest choice,
  // sessions remain isolated, and failures retain the staged choice for retry.
  it('stages approval mode per session without immediate write and applies on next prompt', async () => {
    mockConnection.sessionId = 'session-a';
    mockConnection.currentMode = 'default';
    testState.blocks = [
      makePendingPermissionBlock({
        toolName: 'write_file',
        kind: 'edit',
        options: [
          {
            optionId: 'proceed_once',
            label: 'Allow',
            raw: { kind: 'allow_once' },
          },
        ],
      }),
    ];
    const { container, rerender } = renderApp();
    await flush();

    // Consecutive switches keep the latest choice without calling
    // setApprovalMode or auto-approving the pending tool call.
    act(() => {
      testState.latestChatEditorProps?.onSelectMode?.('auto-edit');
      testState.latestChatEditorProps?.onSelectMode?.('yolo');
    });
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(true);

    // Switching to another session keeps staged selections isolated.
    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-b';
      mockConnection.currentMode = 'auto';
      rerender();
    });
    await flush();
    expect(testState.latestChatEditorProps?.currentMode).toBe('auto');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(false);

    // Returning to the original session restores its staged selection.
    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-a';
      mockConnection.currentMode = 'default';
      rerender();
    });
    await flush();
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(true);

    // If applying the mode fails before confirmation, retain the staged choice.
    mockSessionActions.sendPrompt.mockRejectedValueOnce(
      new Error('Set approval mode failed: SESSION_BUSY'),
    );
    testState.prompt = 'retry me';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'retry me',
      expect.objectContaining({
        approvalMode: 'yolo',
        planMode: false,
        onApprovalModeApplied: expect.any(Function),
      }),
    );
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(true);

    // Server confirmation clears the pending indicator.
    mockSessionActions.sendPrompt.mockImplementationOnce(
      async (_prompt, options) => {
        options?.onApprovalModeApplied?.({ mode: 'yolo' });
        mockConnection.currentMode = 'yolo';
      },
    );
    testState.prompt = 'second try';
    await clickSubmit(container);
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(false);
  });
});
