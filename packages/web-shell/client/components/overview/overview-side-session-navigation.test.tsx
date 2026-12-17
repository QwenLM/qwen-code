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
import type {
  DaemonCapabilities,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import type { OverviewSideSessionHost } from './overview-side-session-types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let mockContainerWidth = 1280;
const resizeCallbacks = new Set<() => void>();

class MockResizeObserver {
  private readonly callback: ResizeObserverCallback;
  private readonly listener: () => void;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    this.listener = () => {
      this.callback([], this as unknown as ResizeObserver);
    };
    resizeCallbacks.add(this.listener);
  }

  observe() {}
  unobserve() {}
  disconnect() {
    resizeCallbacks.delete(this.listener);
  }
}

globalThis.ResizeObserver =
  MockResizeObserver as unknown as typeof ResizeObserver;

let connectionState: {
  sessionId?: string;
  status: 'connected' | 'disconnected' | 'connecting';
  loadingTranscript?: boolean;
  catchingUp?: boolean;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));
const emptyStatusReport = { full: { sessions: [] } };
const emptyLiveState = new Map();

const NestedSessionCtx = React.createContext<{
  sessionId?: string;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
}>({});

let workspaceActions: Record<string, ReturnType<typeof vi.fn>>;
let workspaceClient: Record<string, ReturnType<typeof vi.fn>>;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({
    sessionId,
    workspaceCwd,
    sessionContext,
    children,
  }: {
    sessionId?: string;
    workspaceCwd?: string;
    sessionContext?: DaemonProductSessionContext;
    children?: React.ReactNode;
  }) =>
    React.createElement(
      NestedSessionCtx.Provider,
      { value: { sessionId, workspaceCwd, sessionContext } },
      children,
    ),
  useSession: () => {
    const nested = React.useContext(NestedSessionCtx);
    return {
      connection: {
        status: 'connected',
        sessionId: nested.sessionId,
        sessionArchived: false,
        workspaceCwd: nested.workspaceCwd,
        sessionContext: nested.sessionContext,
      },
    };
  },
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: () => ({
    report: emptyStatusReport,
    reload: statusReload,
  }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../../daemon/session/session-event-stream.js', () => ({
  useSuspendDaemonSessionEventStream: () => {},
}));

vi.mock('../ChatPane', () => ({
  ChatPane: ({ sessionId, title }: { sessionId?: string; title?: string }) =>
    React.createElement(
      'div',
      {
        'data-testid': 'mock-side-chat-pane',
        'data-session-id': sessionId,
      },
      `ChatPane:${title ?? sessionId}`,
    ),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    ...sessionsState,
    reload: sessionsReload,
  }),
}));

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => emptyLiveState,
}));

vi.mock(
  '../../session-catalog/session-catalog-hooks',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../session-catalog/session-catalog-hooks')
    >()),
    useSessionCatalogController: () => sessionCatalogController,
  }),
);

const { SessionOverviewPanel } = await import('../SessionOverviewPanel');

function makeSession(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/ws-primary',
    displayName: id,
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...extra,
  };
}

describe('SessionOverviewPanel side-session sorting & queue anchor navigation', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let onOpenSession: ReturnType<typeof vi.fn>;
  let rectSpy: ReturnType<typeof vi.spyOn>;

  const defaultHost: OverviewSideSessionHost = {
    onError: vi.fn(),
    onSlashCommand: vi.fn(),
  };

  beforeEach(() => {
    window.localStorage.clear();
    mockContainerWidth = 1280;
    onOpenSession = vi.fn();

    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-web-shell-overview-split')) {
          return {
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: mockContainerWidth,
            bottom: 800,
            width: mockContainerWidth,
            height: 800,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 600,
          bottom: 40,
          width: 600,
          height: 40,
          toJSON: () => ({}),
        } as DOMRect;
      });

    connectionState = {
      sessionId: 'other-main',
      status: 'connected',
      loadingTranscript: false,
      catchingUp: false,
      workspaceCwd: '/ws-primary',
      capabilities: {
        features: ['session_archive', 'workspace_session_metadata'],
        workspaces: [
          {
            cwd: '/ws-primary',
            label: 'Primary Repo',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    sessionsState = { sessions: [], loading: false };
    workspaceActions = {
      deleteSession: vi.fn(async () => {}),
      archiveSession: vi.fn(async () => {}),
      renameSession: vi.fn(async () => {}),
      bindSessionPr: vi.fn(async () => {}),
      exportSession: vi.fn(async () => ({
        filename: 'a.html',
        mimeType: 'text/html',
        content: '',
      })),
      restoreWorktreeSession: vi.fn(),
      cancel: vi.fn(async () => {}),
      releaseSession: vi.fn(async () => {}),
    };
    workspaceClient = {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [],
        hasMore: false,
      })),
      workspaceByCwd: vi.fn(() => workspaceClient),
      archiveSessionsData: vi.fn(async (ids: string[]) => ({
        archived: ids,
        alreadyArchived: [],
        notFound: [],
        errors: [],
      })),
      deleteSessionsData: vi.fn(async (ids: string[]) => ({
        removed: ids,
        notFound: [],
        errors: [],
      })),
      listStandaloneSessionsPage: vi.fn(async () => ({
        sessions: [],
        hasMore: false,
      })),
      detachSession: vi.fn(async () => {}),
      updateSessionMetadata: vi.fn(async () => ({})),
      cancel: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
    };
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    rectSpy.mockRestore();
    vi.clearAllMocks();
  });

  async function renderPanel(language: WebShellLanguage = 'en') {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    await act(async () => {
      root!.render(
        React.createElement(
          I18nProvider,
          { language },
          React.createElement(SessionOverviewPanel, {
            onOpenSession,
            includeOtherWorkspaces: false,
            manageLiveState: false,
            sideSessionHost: defaultHost,
          }),
        ),
      );
      await Promise.resolve();
    });
  }

  function click(element: Element) {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }

  function visibleRowLabels(): string[] {
    return Array.from(
      container!.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-session-title]',
      ),
    ).map((button) => button.textContent ?? '');
  }

  function titleButton(label: string): HTMLButtonElement {
    const match = Array.from(
      container!.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-session-title]',
      ),
    ).find((button) => button.textContent === label);
    if (!match) throw new Error(`Title button "${label}" not found`);
    return match;
  }

  function sideSessionId(): string | null {
    return (
      container!
        .querySelector('[data-web-shell-overview-side-session-id]')
        ?.getAttribute('data-web-shell-overview-side-session-id') ?? null
    );
  }

  function counterText(): string | null {
    return (
      container!.querySelector('[data-web-shell-overview-side-counter]')
        ?.textContent ?? null
    );
  }

  function timeSortButton(): HTMLButtonElement {
    const header = Array.from(container!.querySelectorAll('th')).find((th) =>
      th.textContent?.includes('Time'),
    );
    const button = header?.querySelector<HTMLButtonElement>('button');
    if (!button) throw new Error('Time sort button not found');
    return button;
  }

  it('keeps flat-mode time sorting aligned between visible table rows and side-pane Previous/Next navigation', async () => {
    // Default priority order is: s-appr (mid time) -> s-err (oldest) -> s-idle (newest).
    sessionsState.sessions = [
      makeSession('s-appr', {
        displayName: 'Mid Approval',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T11:00:00.000Z',
      }),
      makeSession('s-err', {
        displayName: 'Oldest Error',
        hasTurnError: true,
        updatedAt: '2026-12-14T09:00:00.000Z',
      }),
      makeSession('s-idle', {
        displayName: 'Newest Idle',
        updatedAt: '2026-12-14T13:00:00.000Z',
      }),
    ];
    await renderPanel();
    expect(visibleRowLabels()).toEqual([
      'Mid Approval',
      'Oldest Error',
      'Newest Idle',
    ]);

    // Click Time sort once -> ascending (oldest first): s-err -> s-appr -> s-idle.
    act(() => click(timeSortButton()));
    expect(visibleRowLabels()).toEqual([
      'Oldest Error',
      'Mid Approval',
      'Newest Idle',
    ]);

    act(() => click(titleButton('Oldest Error')));
    expect(sideSessionId()).toBe('s-err');
    expect(counterText()).toBe('1 / 3');

    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(sideSessionId()).toBe('s-appr');
    expect(counterText()).toBe('2 / 3');

    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(sideSessionId()).toBe('s-idle');
    expect(counterText()).toBe('3 / 3');

    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-prev]')!),
    );
    expect(sideSessionId()).toBe('s-appr');
    expect(counterText()).toBe('2 / 3');

    // Close side pane so the Time column is visible again, flip to descending
    // (newest first): s-idle -> s-appr -> s-err, and verify navigation follows.
    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-close]')!),
    );
    act(() => click(timeSortButton()));
    expect(visibleRowLabels()).toEqual([
      'Newest Idle',
      'Mid Approval',
      'Oldest Error',
    ]);

    act(() => click(titleButton('Newest Idle')));
    expect(sideSessionId()).toBe('s-idle');
    expect(counterText()).toBe('1 / 3');

    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(sideSessionId()).toBe('s-appr');
    expect(counterText()).toBe('2 / 3');

    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(sideSessionId()).toBe('s-err');
    expect(counterText()).toBe('3 / 3');
  });

  it('continues to the next surviving neighbor instead of jumping to head when the active session departs a filter', async () => {
    sessionsState.sessions = [
      makeSession('s-a', {
        displayName: 'Alpha',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:05:00.000Z',
      }),
      makeSession('s-b', {
        displayName: 'Bravo',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:04:00.000Z',
      }),
      makeSession('s-c', {
        displayName: 'Charlie',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:03:00.000Z',
      }),
      makeSession('s-d', {
        displayName: 'Delta',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:02:00.000Z',
      }),
      makeSession('s-e', {
        displayName: 'Echo',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:01:00.000Z',
      }),
    ];
    await renderPanel();

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-filter="attention"]',
        )!,
      ),
    );
    act(() => click(titleButton('Charlie')));
    expect(sideSessionId()).toBe('s-c');
    expect(counterText()).toBe('3 / 5');

    // A new urgent session arrives at the head of the queue -> never auto-jump;
    // Charlie stays open with updated position 4 / 6.
    sessionsState = {
      ...sessionsState,
      sessions: [
        makeSession('s-x', {
          displayName: 'Xray',
          isWaitingForPermission: true,
          updatedAt: '2026-12-14T10:06:00.000Z',
        }),
        ...sessionsState.sessions,
      ],
    };
    await renderPanel();
    expect(sideSessionId()).toBe('s-c');
    expect(counterText()).toBe('4 / 6');

    // Handle Charlie so it leaves the Needs attention filter.
    sessionsState = {
      ...sessionsState,
      sessions: sessionsState.sessions.map((item) =>
        item.sessionId === 's-c'
          ? { ...item, isWaitingForPermission: false }
          : item,
      ),
    };
    await renderPanel();

    expect(sideSessionId()).toBe('s-c');
    expect(counterText()).toBe('– / 5');
    expect(
      container!.querySelector('[data-web-shell-overview-side-queue-done]'),
    ).toBeNull();

    // Delta also resolves before the user clicks Next -> Next skips straight to Echo.
    sessionsState = {
      ...sessionsState,
      sessions: sessionsState.sessions.map((item) =>
        item.sessionId === 's-d'
          ? { ...item, isWaitingForPermission: false }
          : item,
      ),
    };
    await renderPanel();
    expect(sideSessionId()).toBe('s-c');
    expect(counterText()).toBe('– / 4');

    // Previous points to Bravo and Next points to Echo (never jumping to head Xray).
    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(sideSessionId()).toBe('s-e');
    expect(counterText()).toBe('4 / 4');

    // Now Echo (the tail) departs -> Previous is Bravo, Next wraps cleanly to head Xray.
    sessionsState = {
      ...sessionsState,
      sessions: sessionsState.sessions.map((item) =>
        item.sessionId === 's-e'
          ? { ...item, isWaitingForPermission: false }
          : item,
      ),
    };
    await renderPanel();
    expect(sideSessionId()).toBe('s-e');
    expect(counterText()).toBe('– / 3');

    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-prev]')!),
    );
    expect(sideSessionId()).toBe('s-b');
    expect(counterText()).toBe('3 / 3');
  });

  it('resets the previous session anchor when switching sessions so stale neighbors never leak across items', async () => {
    sessionsState.sessions = [
      makeSession('s-a', {
        displayName: 'Alpha',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:04:00.000Z',
      }),
      makeSession('s-b', {
        displayName: 'Bravo',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:03:00.000Z',
      }),
      makeSession('s-c', {
        displayName: 'Charlie',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:02:00.000Z',
      }),
      makeSession('s-d', {
        displayName: 'Delta',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:01:00.000Z',
      }),
    ];
    await renderPanel();

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-filter="attention"]',
        )!,
      ),
    );
    // Open Bravo (anchor has following [Charlie, Delta]), then directly open Delta (tail).
    act(() => click(titleButton('Bravo')));
    expect(sideSessionId()).toBe('s-b');
    act(() => click(titleButton('Delta')));
    expect(sideSessionId()).toBe('s-d');
    expect(counterText()).toBe('4 / 4');

    // Delta leaves the queue -> must use Delta's anchor (prev = Charlie, next = Alpha),
    // never Bravo's old anchor (which had Charlie as next).
    sessionsState = {
      ...sessionsState,
      sessions: sessionsState.sessions.map((item) =>
        item.sessionId === 's-d'
          ? { ...item, isWaitingForPermission: false }
          : item,
      ),
    };
    await renderPanel();
    expect(sideSessionId()).toBe('s-d');
    expect(counterText()).toBe('– / 3');

    act(() =>
      click(container!.querySelector('[data-web-shell-overview-side-next]')!),
    );
    expect(sideSessionId()).toBe('s-a');
    expect(counterText()).toBe('1 / 3');
  });

  it('shows a non-blocking queue-complete banner with Back to overview when the filtered queue empties without auto-closing', async () => {
    sessionsState.sessions = [
      makeSession('s-only', {
        displayName: 'Only Attention',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:02:00.000Z',
      }),
      makeSession('s-other', {
        displayName: 'Other Idle',
        updatedAt: '2026-12-14T10:01:00.000Z',
      }),
    ];
    await renderPanel('en');

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-filter="attention"]',
        )!,
      ),
    );
    act(() => click(titleButton('Only Attention')));
    expect(sideSessionId()).toBe('s-only');
    expect(counterText()).toBe('1 / 1');
    expect(
      container!.querySelector('[data-web-shell-overview-side-queue-done]'),
    ).toBeNull();

    // Handle the last item in the filtered queue -> queue becomes empty.
    sessionsState = {
      ...sessionsState,
      sessions: sessionsState.sessions.map((item) =>
        item.sessionId === 's-only'
          ? { ...item, isWaitingForPermission: false }
          : item,
      ),
    };
    await renderPanel('en');

    // Side pane stays open (never auto-closed) and renders the queue-complete notice.
    expect(sideSessionId()).toBe('s-only');
    expect(counterText()).toBeNull();
    const enBanner = container!.querySelector(
      '[data-web-shell-overview-side-queue-done]',
    );
    expect(enBanner).not.toBeNull();
    expect(enBanner?.textContent).toContain('Current queue is clear.');
    expect(
      container!.querySelector('[data-web-shell-overview-side-queue-done-back]')
        ?.textContent,
    ).toBe('Back to overview');

    // Switch to narrow mobile overlay width and Chinese locale -> stays open with localized banner.
    mockContainerWidth = 390;
    await renderPanel('zh-CN');
    act(() => {
      for (const listener of resizeCallbacks) listener();
    });
    expect(
      container!
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-mode'),
    ).toBe('overlay');
    const zhBanner = container!.querySelector(
      '[data-web-shell-overview-side-queue-done]',
    );
    expect(zhBanner?.textContent).toContain('当前队列已处理完');
    const backBtn = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-queue-done-back]',
    )!;
    expect(backBtn.textContent).toBe('返回总览');

    // If a new item arrives in the filter while the user is still viewing, the banner clears.
    sessionsState = {
      ...sessionsState,
      sessions: sessionsState.sessions.map((item) =>
        item.sessionId === 's-other'
          ? { ...item, isWaitingForPermission: true }
          : item,
      ),
    };
    await renderPanel('zh-CN');
    expect(
      container!.querySelector('[data-web-shell-overview-side-queue-done]'),
    ).toBeNull();
    expect(counterText()).toBe('– / 1');

    // Empty it again and click the banner's Back to overview button to close cleanly.
    sessionsState = {
      ...sessionsState,
      sessions: sessionsState.sessions.map((item) =>
        item.sessionId === 's-other'
          ? { ...item, isWaitingForPermission: false }
          : item,
      ),
    };
    await renderPanel('zh-CN');
    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-side-queue-done-back]',
        )!,
      ),
    );
    expect(
      container!.querySelector('[data-web-shell-overview-side-pane]'),
    ).toBeNull();
  });
});
