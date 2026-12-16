// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import {
  createChatPaneMock,
  createDaemonReactSdkMock,
  createDeferred,
  createSplitViewCreationState,
  createUseOtherWorkspaceSessionsMock,
  createUseScopedSessionsMock,
  deferProviderAttachment,
  makeSession,
  resetProviderAttachment,
  type SplitViewCreationWorkspaceClient,
} from '../test/split-view-creation-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let sessionsState: any[];
let otherSessionsState: any[];
let workspaceClient: SplitViewCreationWorkspaceClient;
let reloadPrimaryMock: ReturnType<typeof vi.fn>;
let reloadOtherMock: ReturnType<typeof vi.fn>;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () =>
  createDaemonReactSdkMock({
    getConnectionState: () => connectionState,
    getWorkspaceClient: () => workspaceClient,
  }),
);

vi.mock('../hooks/useScopedSessions', () =>
  createUseScopedSessionsMock({
    getSessionsState: () => sessionsState,
    getReloadPrimaryMock: () => reloadPrimaryMock,
  }),
);

vi.mock('../hooks/useOtherWorkspaceSessions', () =>
  createUseOtherWorkspaceSessionsMock({
    getOtherSessionsState: () => otherSessionsState,
    getReloadOtherMock: () => reloadOtherMock,
  }),
);

vi.mock('./ChatPane', () => createChatPaneMock());
/* eslint-enable @typescript-eslint/no-explicit-any */

import { SplitView, type SplitViewProps } from './SplitView';
import { useSplitViewBridge } from '../hooks/useSplitViewBridge';

function liveIntentRef(initial: readonly string[] = []) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get current() {
      return current;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: readonly string[]) {
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

describe('SplitView pending provider attachment cleanup', () => {
  let container: HTMLDivElement;
  let root: Root;
  const scrollIntoViewMock = vi.fn();

  beforeEach(() => {
    sessionStorage.clear();
    resetProviderAttachment();
    scrollIntoViewMock.mockReset();
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;
    reloadPrimaryMock = vi.fn();
    reloadOtherMock = vi.fn();

    const state = createSplitViewCreationState();
    connectionState = state.connectionState;
    sessionsState = state.sessionsState;
    otherSessionsState = state.otherSessionsState;
    workspaceClient = state.workspaceClient;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
      await Promise.resolve();
    });
    resetProviderAttachment();
    vi.useRealTimers();
    vi.restoreAllMocks();
    container.remove();
    sessionStorage.clear();
  });

  function renderSplit(props: Partial<SplitViewProps> = {}) {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitView onExit={vi.fn()} {...props} />
        </I18nProvider>,
      );
    });
  }

  function paneOrder(): string[] {
    return Array.from(
      container.querySelectorAll<HTMLDivElement>('[data-pane-session-id]'),
    ).map((element) => element.getAttribute('data-pane-session-id')!);
  }

  function targetDetachCalls(sessionId: string): unknown[][] {
    return workspaceClient.detachSession.mock.calls.filter(
      (call: unknown[]) => call[0] === sessionId,
    );
  }

  async function dispatchPageHide(persisted: boolean) {
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }));
      await Promise.resolve();
    });
  }

  it('keeps a direct split open while its native create is awaiting a result', async () => {
    const creation = createDeferred<{
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }>();
    workspaceClient.createOrAttachSession.mockReturnValue(creation.promise);
    const onExit = vi.fn();
    const props = { sessionIds: ['s1'], onPanesChange: vi.fn(), onExit };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
    });
    renderSplit({ ...props, sessionIds: [] });
    await act(async () => Promise.resolve());
    expect(onExit).not.toHaveBeenCalled();
    await act(async () => {
      creation.resolve({
        sessionId: 's-direct-creating',
        clientId: 'direct-creating-client',
        workspaceCwd: '/repo/primary',
      });
    });
  });

  it('keeps a direct split open while its controlled adoption is pending', async () => {
    const onExit = vi.fn();
    const onPanesChange = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-direct-empty',
      clientId: 'direct-empty-client',
      workspaceCwd: '/repo/primary',
    });
    const props = { sessionIds: ['s1'], onPanesChange, onExit };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenLastCalledWith(['s1', 's-direct-empty']);

    renderSplit({ ...props, sessionIds: [] });
    await act(async () => Promise.resolve());
    expect(onExit).not.toHaveBeenCalled();

    renderSplit({ ...props, sessionIds: ['s1', 's-direct-empty'] });
    await act(async () => Promise.resolve());
    expect(onExit).not.toHaveBeenCalled();

    renderSplit({ ...props, sessionIds: [] });
    await act(async () => Promise.resolve());
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('detaches a previously admitted pane removed before its provider attachment claims it', async () => {
    const onPanesChange = vi.fn();
    const onExit = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-props-removed',
      clientId: 'props-removed-client',
      workspaceCwd: '/repo/primary',
    });
    const props = { sessionIds: ['s1', 's2'], onPanesChange, onExit };
    renderSplit(props);
    const attachment = deferProviderAttachment();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenCalledExactlyOnceWith([
      's1',
      's2',
      's-props-removed',
    ]);

    renderSplit({ ...props, sessionIds: ['s1', 's2', 's-props-removed'] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-provider-session="s-props-removed"]')
          ?.getAttribute('data-clientid'),
      ).toBe('props-removed-client');
    });
    const primaryProvider = container.querySelector(
      '[data-provider-session="s1"]',
    );
    expect(targetDetachCalls('s-props-removed')).toEqual([]);

    renderSplit({ ...props, sessionIds: ['s1', 's2'] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(paneOrder()).toEqual(['s1', 's2']);
    expect(container.querySelector('[data-provider-session="s1"]')).toBe(
      primaryProvider,
    );
    expect(targetDetachCalls('s-props-removed')).toEqual([
      ['s-props-removed', 'props-removed-client'],
    ]);
    expect(workspaceClient.detachSession).toHaveBeenCalledTimes(1);
    expect(onPanesChange).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();

    await act(async () => {
      attachment.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await dispatchPageHide(false);
    await dispatchPageHide(false);
    expect(targetDetachCalls('s-props-removed')).toHaveLength(1);
  });

  it('keeps an admitted pane handoff when the pane list becomes read-only before attachment', async () => {
    const onPanesChange = vi.fn();
    const onExit = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-admitted-readonly',
      clientId: 'admitted-readonly-client',
      workspaceCwd: '/repo/primary',
    });
    const props = {
      sessionIds: ['s1', 's2'],
      onPanesChange,
      onExit,
      canAcceptNewPanes: true,
    };
    renderSplit(props);
    const attachment = deferProviderAttachment();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenCalledExactlyOnceWith([
      's1',
      's2',
      's-admitted-readonly',
    ]);

    renderSplit({
      ...props,
      sessionIds: ['s1', 's2', 's-admitted-readonly'],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    renderSplit({
      ...props,
      sessionIds: ['s1', 's2', 's-admitted-readonly'],
      canAcceptNewPanes: false,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(targetDetachCalls('s-admitted-readonly')).toEqual([]);
    expect(
      container
        .querySelector('[data-provider-session="s-admitted-readonly"]')
        ?.getAttribute('data-clientid'),
    ).toBe('admitted-readonly-client');
    expect(paneOrder()).toEqual(['s1', 's2', 's-admitted-readonly']);

    await act(async () => {
      attachment.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(targetDetachCalls('s-admitted-readonly')).toEqual([]);
  });

  it('keeps an unseen proposal when unrelated pane ids disappear and preserves attached-provider cleanup', async () => {
    const onPanesChange = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-unseen-proposal',
      clientId: 'unseen-proposal-client',
      workspaceCwd: '/repo/primary',
    });
    sessionsState.push(makeSession('s-stale', 'Stale'));
    const props = {
      sessionIds: ['s1', 's2', 's-stale'],
      onPanesChange,
      onExit: vi.fn(),
    };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenCalledExactlyOnceWith([
      's1',
      's2',
      's-stale',
      's-unseen-proposal',
    ]);

    renderSplit({ ...props, sessionIds: ['s1', 's2'] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(targetDetachCalls('s-unseen-proposal')).toEqual([]);

    renderSplit({ ...props, sessionIds: ['s1', 's2', 's-unseen-proposal'] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-provider-session="s-unseen-proposal"]')
          ?.getAttribute('data-clientid'),
      ).toBe('unseen-proposal-client');
    });
    expect(targetDetachCalls('s-unseen-proposal')).toEqual([]);

    await dispatchPageHide(false);
    await dispatchPageHide(false);
    expect(targetDetachCalls('s-unseen-proposal')).toEqual([
      ['s-unseen-proposal', 'unseen-proposal-client', { keepalive: true }],
    ]);
  });

  it('does not resurrect a rejected creation when an internal notification throws', async () => {
    const notificationError = new Error('host notification failed');
    const notification = vi.fn(() => {
      throw notificationError;
    });
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-notification',
      clientId: 'notification-client',
      workspaceCwd: '/repo/primary',
    });

    function Harness() {
      const [ids, setIds] = React.useState(['s1', 's2']);
      const splitSessionIdsRef = React.useRef(ids);
      splitSessionIdsRef.current = ids;
      const bridge = useSplitViewBridge({
        mainView: 'split',
        overloadPaused: false,
        sessionId: ids[0],
        closeUsageTabsRef: React.useRef(vi.fn()),
        splitSessionIdsRef,
        externalSplitControlled: false,
        setSplitSessionIds: setIds,
        setOuterSplitPanePending: React.useRef(vi.fn()).current,
        reconcileExternalSplitIntentRef: React.useRef(undefined),
        onSplitSessionIdsChangeRef: React.useRef(notification),
      });
      return (
        <I18nProvider language="en">
          <SplitView
            sessionIds={ids}
            onPanesChange={bridge.onPanesChange}
            onError={onError}
            onExit={vi.fn()}
            {...bridge.paneProps}
          />
        </I18nProvider>
      );
    }

    act(() => root.render(<Harness />));
    let orphanProviderMounts = 0;
    const observer = new MutationObserver(() => {
      if (container.querySelector('[data-provider-session="s-notification"]')) {
        orphanProviderMounts += 1;
      }
    });
    observer.observe(container, { childList: true, subtree: true });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    observer.disconnect();

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      notificationError,
      'Failed to create session',
    );
    expect(targetDetachCalls('s-notification')).toEqual([
      ['s-notification', 'notification-client'],
    ]);
    expect(orphanProviderMounts).toBe(0);
    expect(paneOrder()).toEqual(['s1', 's2']);
    expect(notification).toHaveBeenCalledOnce();
  });

  it('retires a native creation when an adapter appears before it resolves', async () => {
    const creation = createDeferred<{
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }>();
    workspaceClient.createOrAttachSession.mockReturnValueOnce(creation.promise);
    const onPanesChange = vi.fn();
    const onError = vi.fn();
    const props = { sessionIds: ['s1', 's2'], onPanesChange, onError };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
    });

    renderSplit({ ...props, sessionAdapter: { supportsWorkspace: true } });
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-new-session"]',
      )!.disabled,
    ).toBe(true);
    await act(async () => {
      creation.resolve({
        sessionId: 's-late-adapter',
        clientId: 'late-adapter-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-late-adapter')).toEqual([
      ['s-late-adapter', 'late-adapter-client'],
    ]);
  });

  it('detaches a selected workspace creation when that workspace becomes untrusted during its callback', async () => {
    const host = createDeferred<void>();
    const workspaces = [
      { id: 'w1', cwd: '/repo/primary', primary: true, trusted: true },
      { id: 'w2', cwd: '/repo/backend', primary: false, trusted: true },
    ];
    const onPanesChange = vi.fn();
    const onSessionCreated = vi.fn(() => host.promise);
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-removed-workspace',
      clientId: 'removed-workspace-client',
      workspaceCwd: '/repo/backend',
    });
    renderSplit({
      sessionIds: ['s1', 's2'],
      workspaces,
      onPanesChange,
      onSessionCreated,
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    act(() => {
      trigger.focus();
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Enter',
        }),
      );
    });
    const selectedWorkspace = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="split-new-session-menu"] [role="menuitem"]',
      ),
    ).find((element) => element.title === '/repo/backend');
    expect(selectedWorkspace).toBeDefined();
    await act(async () => {
      selectedWorkspace!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      workspaceClient.createOrAttachSession,
    ).toHaveBeenCalledExactlyOnceWith(
      { sessionScope: 'thread', workspaceCwd: '/repo/backend' },
      expect.any(String),
    );
    expect(onSessionCreated).toHaveBeenCalledExactlyOnceWith(
      's-removed-workspace',
    );

    renderSplit({
      sessionIds: ['s1', 's2'],
      workspaces: workspaces.filter((entry) => entry.cwd !== '/repo/backend'),
      onPanesChange,
      onSessionCreated,
    });
    await act(async () => Promise.resolve());
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-removed-workspace')).toEqual([
      ['s-removed-workspace', 'removed-workspace-client'],
    ]);

    await act(async () => {
      host.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-removed-workspace')).toHaveLength(1);
  });

  it('rejects a late create when the pending count fills without a shared ref', async () => {
    const create = createDeferred<{
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }>();
    workspaceClient.createOrAttachSession.mockReturnValueOnce(create.promise);
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: paneIds, onPanesChange, pendingPaneCount: 5 });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(trigger.disabled).toBe(false);
    act(() => trigger.click());
    expect(workspaceClient.createOrAttachSession).toHaveBeenCalledOnce();

    renderSplit({ sessionIds: paneIds, onPanesChange, pendingPaneCount: 6 });
    await act(async () => {
      create.resolve({
        sessionId: 's-late-capacity',
        clientId: 'late-capacity-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-late-capacity')).toEqual([
      ['s-late-capacity', 'late-capacity-client'],
    ]);
    expect(paneOrder()).toEqual(paneIds);
  });

  it('cancels a host callback when the pending count fills without a shared ref', async () => {
    const create = createDeferred<{
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }>();
    const host = createDeferred<void>();
    workspaceClient.createOrAttachSession.mockReturnValueOnce(create.promise);
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const onPanesChange = vi.fn();
    const onSessionCreated = vi.fn(() => host.promise);
    const onError = vi.fn();
    renderSplit({
      sessionIds: paneIds,
      onPanesChange,
      onSessionCreated,
      onError,
      pendingPaneCount: 5,
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });
    await act(async () => {
      create.resolve({
        sessionId: 's-callback-capacity',
        clientId: 'callback-capacity-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSessionCreated).toHaveBeenCalledExactlyOnceWith(
      's-callback-capacity',
    );

    renderSplit({
      sessionIds: paneIds,
      onPanesChange,
      onSessionCreated,
      onError,
      pendingPaneCount: 6,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-callback-capacity')).toEqual([
      ['s-callback-capacity', 'callback-capacity-client'],
    ]);

    await act(async () => {
      host.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-callback-capacity')).toHaveLength(1);
  });

  it('retains a shell until subscription empties ref-only intent without a host re-render', async () => {
    const intentRef = liveIntentRef(['s-other']);
    const onExit = vi.fn();
    renderSplit({ sessionIds: ['s1'], pendingIntentIdsRef: intentRef, onExit });
    renderSplit({ sessionIds: [], pendingIntentIdsRef: intentRef, onExit });
    expect(onExit).not.toHaveBeenCalled();

    await act(async () => {
      intentRef.set([]);
      await Promise.resolve();
    });
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('admits against the replacement intent registry after create resolves', async () => {
    const create = createDeferred<{
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }>();
    workspaceClient.createOrAttachSession.mockReturnValueOnce(create.promise);
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const first = liveIntentRef(paneIds);
    const replacement = liveIntentRef([...paneIds, 's-other']);
    const onPanesChange = vi.fn();
    renderSplit({
      sessionIds: paneIds,
      pendingIntentIdsRef: first,
      onPanesChange,
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });
    expect(workspaceClient.createOrAttachSession).toHaveBeenCalledOnce();

    renderSplit({
      sessionIds: paneIds,
      pendingIntentIdsRef: replacement,
      onPanesChange,
    });
    await act(async () => {
      create.resolve({
        sessionId: 's-replacement-capacity',
        clientId: 'replacement-capacity-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-replacement-capacity')).toEqual([
      ['s-replacement-capacity', 'replacement-capacity-client'],
    ]);
  });

  it('cancels preparation when an intent registry replacement fills during the host callback', async () => {
    const create = createDeferred<{
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }>();
    const host = createDeferred<void>();
    workspaceClient.createOrAttachSession.mockReturnValueOnce(create.promise);
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const first = liveIntentRef(paneIds);
    const replacement = liveIntentRef([...paneIds, 's-other']);
    const onPanesChange = vi.fn();
    const onSessionCreated = vi.fn(() => host.promise);
    const onError = vi.fn();
    renderSplit({
      sessionIds: paneIds,
      pendingIntentIdsRef: first,
      onPanesChange,
      onSessionCreated,
      onError,
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });
    await act(async () => {
      create.resolve({
        sessionId: 's-callback-replacement',
        clientId: 'callback-replacement-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSessionCreated).toHaveBeenCalledExactlyOnceWith(
      's-callback-replacement',
    );

    renderSplit({
      sessionIds: paneIds,
      pendingIntentIdsRef: replacement,
      onPanesChange,
      onSessionCreated,
      onError,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-callback-replacement')).toEqual([
      ['s-callback-replacement', 'callback-replacement-client'],
    ]);

    await act(async () => {
      host.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-callback-replacement')).toHaveLength(1);
  });

  it('uses the replacement registry for duplicate-id admission, not just the cap', async () => {
    const create = createDeferred<{
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }>();
    workspaceClient.createOrAttachSession.mockReturnValueOnce(create.promise);
    const paneIds = ['s1', 's2'];
    const first = liveIntentRef(paneIds);
    const replacement = liveIntentRef(['s2', 's-duplicate-registry']);
    const onPanesChange = vi.fn();
    renderSplit({
      sessionIds: paneIds,
      pendingIntentIdsRef: first,
      onPanesChange,
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });
    expect(workspaceClient.createOrAttachSession).toHaveBeenCalledOnce();

    renderSplit({
      sessionIds: paneIds,
      pendingIntentIdsRef: replacement,
      onPanesChange,
    });
    await act(async () => {
      create.resolve({
        sessionId: 's-duplicate-registry',
        clientId: 'duplicate-registry-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-duplicate-registry')).toEqual([
      ['s-duplicate-registry', 'duplicate-registry-client'],
    ]);
  });

  it('rejects an old-endpoint create after the workspace switches daemon', async () => {
    const create = createDeferred<{
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }>();
    workspaceClient.baseUrl = 'https://daemon-a.invalid';
    workspaceClient.token = 'token-a';
    workspaceClient.createOrAttachSession.mockReturnValueOnce(create.promise);
    const originalClient = workspaceClient;
    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
    });
    expect(originalClient.createOrAttachSession).toHaveBeenCalledOnce();
    workspaceClient = {
      baseUrl: 'https://daemon-b.invalid',
      token: 'token-b',
      getStandaloneSession: vi.fn().mockRejectedValue(new Error('not found')),
      createOrAttachSession: vi.fn(),
      detachSession: vi.fn().mockResolvedValue(undefined),
    };
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });
    await act(async () => {
      create.resolve({
        sessionId: 'created-on-a',
        clientId: 'create-time-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(originalClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      'created-on-a',
      'create-time-client',
    );
    expect(workspaceClient.detachSession).not.toHaveBeenCalledWith(
      'created-on-a',
      'create-time-client',
      expect.anything(),
    );
  });

  it('keeps same-endpoint handoff valid after client credentials rotate', async () => {
    workspaceClient.baseUrl = 'https://same-daemon.invalid';
    workspaceClient.token = 'token-old';
    const originalClient = workspaceClient;
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 'created-same-endpoint',
      clientId: 'same-endpoint-client',
      workspaceCwd: '/repo/primary',
    });
    const onPanesChange = vi.fn();
    const props = { sessionIds: ['s1', 's2'], onPanesChange };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenCalledExactlyOnceWith([
      's1',
      's2',
      'created-same-endpoint',
    ]);
    const rotatedClient: SplitViewCreationWorkspaceClient = {
      baseUrl: 'https://same-daemon.invalid',
      token: 'token-new',
      getStandaloneSession: vi.fn().mockRejectedValue(new Error('not found')),
      createOrAttachSession: vi.fn(),
      detachSession: vi.fn().mockResolvedValue(undefined),
    };
    workspaceClient = rotatedClient;
    renderSplit({
      sessionIds: ['s1', 's2', 'created-same-endpoint'],
      onPanesChange,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('[data-provider-session="created-same-endpoint"]')
        ?.getAttribute('data-clientid'),
    ).toBe('same-endpoint-client');
    expect(originalClient.detachSession).not.toHaveBeenCalledWith(
      'created-same-endpoint',
      'same-endpoint-client',
    );

    await dispatchPageHide(false);
    expect(
      rotatedClient.detachSession.mock.calls.filter(
        (call) => call[0] === 'created-same-endpoint',
      ),
    ).toEqual([
      ['created-same-endpoint', 'same-endpoint-client', { keepalive: true }],
    ]);
  });

  it('cancels an unclaimed same-endpoint creation through the rotated client', async () => {
    workspaceClient.baseUrl = 'https://same-daemon.invalid';
    workspaceClient.token = 'token-old';
    const originalClient = workspaceClient;
    originalClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 'rotate-before-claim',
      clientId: 'rotate-client',
      workspaceCwd: '/repo/primary',
    });
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange: vi.fn() });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const rotatedClient: SplitViewCreationWorkspaceClient = {
      baseUrl: 'https://same-daemon.invalid',
      token: 'token-new',
      getStandaloneSession: vi.fn().mockRejectedValue(new Error('not found')),
      createOrAttachSession: vi.fn(),
      detachSession: vi.fn().mockResolvedValue(undefined),
    };
    workspaceClient = rotatedClient;
    renderSplit({ sessionIds: ['s1', 's2'] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(originalClient.detachSession).not.toHaveBeenCalledWith(
      'rotate-before-claim',
      'rotate-client',
      expect.anything(),
    );
    expect(rotatedClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      'rotate-before-claim',
      'rotate-client',
    );
  });

  it('abandons a proposed endpoint-A pane when the daemon switches before acceptance', async () => {
    workspaceClient.baseUrl = 'https://daemon-a.invalid';
    workspaceClient.token = 'token-a';
    const originalClient = workspaceClient;
    originalClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 'proposed-on-a',
      clientId: 'proposed-a-client',
      workspaceCwd: '/repo/primary',
    });
    const onPanesChange = vi.fn();
    const onError = vi.fn();
    const onPaneCreationAbandoned = vi.fn();
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange,
      onError,
      onPaneCreationAbandoned,
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenCalledExactlyOnceWith([
      's1',
      's2',
      'proposed-on-a',
    ]);
    expect(originalClient.detachSession).not.toHaveBeenCalled();

    const nextClient: SplitViewCreationWorkspaceClient = {
      baseUrl: 'https://daemon-b.invalid',
      token: 'token-b',
      getStandaloneSession: vi.fn().mockRejectedValue(new Error('not found')),
      createOrAttachSession: vi.fn(),
      detachSession: vi.fn().mockResolvedValue(undefined),
    };
    workspaceClient = nextClient;
    // Same commit: the daemon changes and the host includes the old proposal.
    renderSplit({
      sessionIds: ['s1', 's2', 'proposed-on-a'],
      onPanesChange,
      onError,
      onPaneCreationAbandoned,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(originalClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      'proposed-on-a',
      'proposed-a-client',
    );
    expect(nextClient.detachSession).not.toHaveBeenCalledWith(
      'proposed-on-a',
      'proposed-a-client',
      expect.anything(),
    );
    expect(
      onPanesChange.mock.calls.filter(([ids]) => ids.includes('proposed-on-a')),
    ).toEqual([[['s1', 's2', 'proposed-on-a']]]);
    expect(onPaneCreationAbandoned).toHaveBeenCalledExactlyOnceWith(
      'proposed-on-a',
    );
    expect(onError).not.toHaveBeenCalled();
  });
});
