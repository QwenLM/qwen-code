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
});
