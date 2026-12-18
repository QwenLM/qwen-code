// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import {
  createChatPaneMock,
  createDaemonReactSdkMock,
  createSplitViewCreationState,
  createUseOtherWorkspaceSessionsMock,
  makeSession,
  resetProviderAttachment,
  type SplitViewCreationWorkspaceClient,
} from '../test/split-view-creation-fixtures';
import { SplitView, type SplitViewProps } from './SplitView';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let otherSessionsState: any[];
let workspaceClient: SplitViewCreationWorkspaceClient;
let reloadOtherMock: ReturnType<typeof vi.fn>;
let scopedSessions: any[] = [];
let scopedSettled = true;
let terminalClosedId: string | undefined;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () =>
  createDaemonReactSdkMock({
    getConnectionState: () => connectionState,
    getWorkspaceClient: () => workspaceClient,
    getPaneSessionConnection: (sessionId) =>
      sessionId !== undefined && sessionId === terminalClosedId
        ? { status: 'disconnected', sessionId: undefined, sessionClosed: true }
        : { status: 'connected', sessionId, error: undefined },
  }),
);

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: (
    _workspaceCwd: string | undefined,
    options?: { sourceType?: string | null },
  ) => {
    const isTaskQuery = options?.sourceType === 'scheduled_task';
    return {
      sessions: isTaskQuery ? [] : scopedSessions,
      reload: vi.fn(async () => (isTaskQuery ? [] : scopedSessions)),
      data: isTaskQuery
        ? { sessions: [] }
        : scopedSettled
          ? { sessions: scopedSessions }
          : undefined,
      nextCursor: undefined,
      liveMergeFailed: false,
      truncated: false,
      error: undefined,
      stale: false,
    };
  },
}));

vi.mock('../hooks/useOtherWorkspaceSessions', () =>
  createUseOtherWorkspaceSessionsMock({
    getOtherSessionsState: () => otherSessionsState,
    getReloadOtherMock: () => reloadOtherMock,
  }),
);

vi.mock('./ChatPane', () => createChatPaneMock());
/* eslint-enable @typescript-eslint/no-explicit-any */

describe('SplitView catalog and capability stability', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const state = createSplitViewCreationState();
    connectionState = state.connectionState;
    otherSessionsState = state.otherSessionsState;
    workspaceClient = state.workspaceClient;
    reloadOtherMock = vi.fn();
    scopedSessions = [];
    scopedSettled = true;
    terminalClosedId = undefined;
    sessionStorage.clear();
    resetProviderAttachment();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    resetProviderAttachment();
    vi.restoreAllMocks();
    sessionStorage.clear();
    container.remove();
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

  async function flushAsync() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function provider(sessionId: string): HTMLElement | null {
    return container.querySelector<HTMLElement>(
      `[data-provider-session="${sessionId}"]`,
    );
  }

  it('does not remount a primary-workspace pane when the primary catalog lands late', async () => {
    connectionState = {
      ...connectionState,
      capabilities: {
        features: [],
        workspaces: [
          {
            id: 'ws-primary',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
          {
            id: 'ws-secondary',
            cwd: '/repo/secondary',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    scopedSessions = [];
    scopedSettled = false;
    renderSplit({ sessionIds: ['s2', 's4'] });
    const firstS2 = provider('s2');
    const firstS4 = provider('s4');
    expect(firstS2).not.toBeNull();
    expect(firstS4).not.toBeNull();

    scopedSessions = [
      makeSession('s2', 'Two', '/repo/primary'),
      makeSession('s4', 'Four', '/repo/primary'),
    ];
    scopedSettled = true;
    renderSplit({ sessionIds: ['s2', 's4'] });
    await flushAsync();

    expect(provider('s2')).toBe(firstS2);
    expect(provider('s4')).toBe(firstS4);
    expect(firstS2?.getAttribute('data-workspace')).toBe('/repo/primary');
  });

  it('keeps pane instances when a capability refresh enables multi-workspace scoping', async () => {
    scopedSessions = [
      makeSession('s2', 'Two', '/repo/primary'),
      makeSession('s4', 'Four', '/repo/primary'),
    ];
    renderSplit({ sessionIds: ['s2', 's4'] });
    const firstS2 = provider('s2');
    const firstS4 = provider('s4');
    expect(firstS2).not.toBeNull();
    expect(firstS4).not.toBeNull();
    expect(firstS2?.getAttribute('data-workspace')).toBeNull();

    connectionState = {
      ...connectionState,
      capabilities: {
        features: [],
        workspaces: [
          {
            id: 'ws-primary',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
          {
            id: 'ws-secondary',
            cwd: '/repo/secondary',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    renderSplit({ sessionIds: ['s2', 's4'] });
    await flushAsync();

    expect(provider('s2')).toBe(firstS2);
    expect(provider('s4')).toBe(firstS4);
    expect(firstS2?.getAttribute('data-workspace')).toBe('/repo/primary');
  });

  it('prunes a provider-terminal pane while the catalog page is still loading', async () => {
    scopedSessions = [];
    scopedSettled = false;
    terminalClosedId = 's2';
    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: ['s2'], onPanesChange });
    await flushAsync();
    await flushAsync();
    expect(onPanesChange).toHaveBeenCalledTimes(1);
    expect(onPanesChange).toHaveBeenCalledWith([]);
  });
});
