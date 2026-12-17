// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
// Split View slice-1 surfaces (toolbar slot, pane-to-chat, maximized tab strip,
// pane shortcuts, live pane status), split out of the oversized SplitView suite
// with the same mock seams that suite uses.
let connectionState: any;
let sessionsState: any[];
let otherWorkspaceSessions: Record<string, any[]>;
let workspaceClient: { getStandaloneSession: ReturnType<typeof vi.fn> };
let reloadMock: ReturnType<typeof vi.fn>;
let reloadOtherMock: ReturnType<typeof vi.fn>;
let waitingSessions: Set<string>;
let reportedPaneStatus: Map<string, string>;
const scrollPaneIntoView = vi.fn();
const confirmApproval = vi.fn();
const PaneSessionContext = React.createContext<string | undefined>(undefined);

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: any) => (
    <PaneSessionContext.Provider value={props.sessionId}>
      <div data-session={props.sessionId}>{props.children}</div>
    </PaneSessionContext.Provider>
  ),
  useConnection: () => connectionState,
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
  useSession: () => {
    const sessionId = React.useContext(PaneSessionContext);
    return { connection: { status: 'connected', sessionId, error: undefined } };
  },
  useSessions: () => {
    const [sessions, setSessions] = React.useState<any[]>(() => sessionsState);
    const reload = React.useCallback(async () => {
      reloadMock();
      setSessions([...sessionsState]);
      return sessionsState;
    }, []);
    return { sessions, reload };
  },
}));

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: (workspaceCwd: string | undefined) => {
    const [settled, setSettled] = React.useState(false);
    const [sessions, setSessions] = React.useState<any[]>(() =>
      workspaceCwd ? [] : sessionsState,
    );
    React.useEffect(() => {
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (cancelled) return;
        if (workspaceCwd) {
          setSessions([...(otherWorkspaceSessions[workspaceCwd] ?? [])]);
        }
        setSettled(true);
      });
      return () => {
        cancelled = true;
      };
    }, [workspaceCwd]);
    const reload = React.useCallback(async () => {
      reloadMock();
      const next = workspaceCwd
        ? (otherWorkspaceSessions[workspaceCwd] ?? [])
        : sessionsState;
      setSessions([...next]);
      return next;
    }, [workspaceCwd]);
    return { sessions, reload, data: settled ? sessions : undefined };
  },
}));

let otherWorkspaceState: {
  sessions: Record<string, any[]>;
  loading: boolean;
  queriedCwds: string[];
  notReadyCwds: string[];
} = { sessions: {}, loading: false, queriedCwds: [], notReadyCwds: [] };
let forceOtherWorkspace: (() => void) | undefined;

vi.mock('../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: (enabled = true) => {
    const [, force] = React.useReducer((n: number) => n + 1, 0);
    forceOtherWorkspace = force;
    const reload = React.useCallback(async () => {
      reloadOtherMock();
    }, []);
    const sessions = React.useMemo(
      () => (enabled ? Object.values(otherWorkspaceState.sessions).flat() : []),
      // eslint-disable-next-line react-hooks/exhaustive-deps -- module test state: replacing `sessions` is the change signal
      [enabled, otherWorkspaceState.sessions],
    );
    if (!enabled) {
      return {
        sessions,
        loading: false,
        queriedCwds: [],
        notReadyCwds: [],
        reload,
      };
    }
    return {
      sessions,
      loading: otherWorkspaceState.loading,
      queriedCwds: otherWorkspaceState.queriedCwds,
      notReadyCwds: otherWorkspaceState.notReadyCwds,
      reload,
    };
  },
}));

function setOtherWorkspace(partial: Partial<typeof otherWorkspaceState>): void {
  Object.assign(otherWorkspaceState, partial);
  act(() => forceOtherWorkspace?.());
}

vi.mock('./ChatPane', () => ({
  ChatPane: (props: any) => {
    const sessionId = React.useContext(PaneSessionContext);
    const pending = !!sessionId && waitingSessions.has(sessionId);
    const { onApprovalChange, onStatusChange } = props;
    React.useEffect(() => {
      if (!sessionId) return;
      onApprovalChange?.(sessionId, pending);
      return () => onApprovalChange?.(sessionId, false);
    }, [sessionId, pending, onApprovalChange]);
    const liveStatus = sessionId
      ? reportedPaneStatus.get(sessionId)
      : undefined;
    React.useEffect(() => {
      if (!sessionId || liveStatus === undefined) return;
      onStatusChange?.(sessionId, liveStatus);
      return () => onStatusChange?.(sessionId, 'idle');
    }, [sessionId, liveStatus, onStatusChange]);
    return (
      <div
        data-testid="chat-pane"
        data-pane-workspace={props.workspaceCwd}
        data-maximized={props.isMaximized ? 'true' : 'false'}
        data-pane-active={props.isActive ? '' : undefined}
        data-hidden={props.hidden ? 'true' : 'false'}
        data-has-sender-opener={props.onOpenSession ? 'true' : 'false'}
      >
        <span data-testid="pane-title">{props.title}</span>
        <input aria-label={`Draft ${props.title}`} />
        {pending && (
          <div data-testid="pane-approval">
            <button tabIndex={0} onClick={confirmApproval}>
              Approve
            </button>
          </div>
        )}
        {props.onOpenInChat && (
          <button data-testid="pane-open-in-chat" onClick={props.onOpenInChat}>
            chat
          </button>
        )}
        {props.onToggleMaximize && (
          <button data-testid="pane-maximize" onClick={props.onToggleMaximize}>
            max
          </button>
        )}
        {props.onClose && (
          <button data-testid="pane-close" onClick={props.onClose}>
            x
          </button>
        )}
      </div>
    );
  },
}));

const { SplitView } = await import('./SplitView');

const MULTI_WORKSPACE_CAPS = {
  features: [] as string[],
  workspaceCwd: '/w',
  workspaces: [
    { id: 'w0', cwd: '/w', primary: true, trusted: true },
    {
      id: 'w1',
      cwd: '/wsB',
      displayName: 'Payments API',
      primary: false,
      trusted: true,
    },
  ],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  waitingSessions = new Set();
  reportedPaneStatus = new Map();
  confirmApproval.mockClear();
  scrollPaneIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollPaneIntoView;
  connectionState = {
    sessionId: 's3',
    capabilities: { features: [] },
    workspaceCwd: '/w',
  };
  sessionsState = [
    { sessionId: 's1', workspaceCwd: '/w', displayName: 'One' },
    { sessionId: 's2', workspaceCwd: '/w', displayName: 'Two' },
    { sessionId: 's3', workspaceCwd: '/w', displayName: 'Three' },
    { sessionId: 's4', workspaceCwd: '/w', displayName: 'Four' },
  ];
  otherWorkspaceSessions = {};
  otherWorkspaceState = {
    sessions: {},
    loading: false,
    queriedCwds: [],
    notReadyCwds: [],
  };
  workspaceClient = {
    getStandaloneSession: vi.fn(async () => {
      throw new DaemonHttpError(
        404,
        {
          error: 'standalone session not found',
          code: 'standalone_session_not_found',
        },
        'standalone session not found',
      );
    }),
  };
  reloadMock = vi.fn();
  reloadOtherMock = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function render(props: Record<string, unknown> = {}): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <SplitView onExit={() => {}} {...props} />
      </I18nProvider>,
    ),
  );
}

function rerender(props: Record<string, unknown> = {}): void {
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <SplitView onExit={() => {}} {...props} />
      </I18nProvider>,
    ),
  );
}

function panes(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('[data-testid="chat-pane"]'));
}

describe('SplitView slice 1 surfaces', () => {
  it('renders toolbarActions once in the toolbar instead of repeating per pane', () => {
    render({
      sessionIds: ['s1', 's2', 's3'],
      toolbarActions: <button data-testid="global-qr">QR</button>,
    });
    expect(panes()).toHaveLength(3);
    expect(
      container!.querySelectorAll('[data-testid="global-qr"]'),
    ).toHaveLength(1);
    expect(
      container!.querySelector(
        '[data-testid="split-toolbar-actions"] [data-testid="global-qr"]',
      ),
    ).not.toBeNull();
  });

  it('forwards onOpenSessionInChat with each pane session ID and workspace cwd', async () => {
    connectionState.capabilities = MULTI_WORKSPACE_CAPS;
    setOtherWorkspace({
      sessions: {
        '/wsB': [
          { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
        ],
      },
      queriedCwds: ['/wsB'],
      notReadyCwds: [],
    });
    const onOpenSessionInChat = vi.fn();
    render({ sessionIds: ['s1', 'b1'], onOpenSessionInChat });
    await flushAsync();

    const openButtons = container!.querySelectorAll<HTMLButtonElement>(
      '[data-testid="pane-open-in-chat"]',
    );
    expect(openButtons).toHaveLength(2);
    act(() => openButtons[0]!.click());
    expect(onOpenSessionInChat).toHaveBeenLastCalledWith('s1', '/w');
    act(() => openButtons[1]!.click());
    expect(onOpenSessionInChat).toHaveBeenLastCalledWith('b1', '/wsB');
  });

  it('forwards the sender-session opener to every ChatPane', async () => {
    const onOpenSession = vi.fn();
    render({ sessionIds: ['s1', 's2'], onOpenSession });
    await flushAsync();
    const panes = container!.querySelectorAll('[data-testid="chat-pane"]');
    expect(panes).toHaveLength(2);
    expect(
      [...panes].every(
        (pane) => pane.getAttribute('data-has-sender-opener') === 'true',
      ),
    ).toBe(true);
  });

  it('shows the maximized pane tab strip and switches maximized panes directly while keeping drafts', () => {
    waitingSessions = new Set(['s2']);
    sessionsState = [
      { sessionId: 's1', workspaceCwd: '/w', displayName: 'One' },
      { sessionId: 's2', workspaceCwd: '/w', displayName: 'Two' },
      {
        sessionId: 's3',
        workspaceCwd: '/w',
        displayName: 'Three',
        hasActivePrompt: true,
      },
    ];
    render({ sessionIds: ['s1', 's2', 's3'] });
    expect(
      container!.querySelector('[data-testid="split-maximized-tabs"]'),
    ).toBeNull();

    const draft = panes()[0].querySelector('input')!;
    draft.value = 'keep maximized draft';
    act(() =>
      panes()[0]
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click(),
    );

    const tabStrip = container!.querySelector(
      '[data-testid="split-maximized-tabs"]',
    );
    expect(tabStrip).not.toBeNull();
    const tabs = Array.from(
      tabStrip!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    expect(tabs).toHaveLength(3);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(
      tabs[1]
        ?.querySelector('[data-pane-tab-status]')
        ?.getAttribute('data-pane-tab-status'),
    ).toBe('approval');
    expect(
      tabs[2]
        ?.querySelector('[data-pane-tab-status]')
        ?.getAttribute('data-pane-tab-status'),
    ).toBe('running');

    // Click tab for s3: directly switches maximized pane without restoring.
    act(() => tabs[2]!.click());
    expect(panes()[2].getAttribute('data-maximized')).toBe('true');
    expect(panes()[0].getAttribute('data-hidden')).toBe('true');
    expect(panes()[0].querySelector('input')).toBe(draft);
    expect(draft.value).toBe('keep maximized draft');
  });

  it('cycles pending and mounted panes via Alt+Shift+P and Alt+Shift+]/[ without stealing input keys', () => {
    // The pending pane is deliberately NOT the next pane, so "jump to pending"
    // cannot be satisfied by "cycle to next".
    waitingSessions = new Set(['s3']);
    render({ sessionIds: ['s1', 's2', 's3'] });
    expect(panes()[0].hasAttribute('data-pane-active')).toBe(true);

    // Alt+Shift+] moves active focus from s1 -> s2.
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          altKey: true,
          shiftKey: true,
          code: 'BracketRight',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(panes()[1].hasAttribute('data-pane-active')).toBe(true);

    // Alt+Shift+[ moves back to s1.
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          altKey: true,
          shiftKey: true,
          code: 'BracketLeft',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(panes()[0].hasAttribute('data-pane-active')).toBe(true);

    // Alt+Shift+P jumps to pending s3 without confirming approval.
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          altKey: true,
          shiftKey: true,
          code: 'KeyP',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    // Lands on the pending pane s3, skipping the non-pending next pane s2.
    expect(panes()[2].hasAttribute('data-pane-active')).toBe(true);
    expect(panes()[1].hasAttribute('data-pane-active')).toBe(false);
    expect(confirmApproval).not.toHaveBeenCalled();

    // Shortcuts do not fire from inside an input field.
    const input = panes()[2].querySelector('input')!;
    const blocked = new KeyboardEvent('keydown', {
      altKey: true,
      shiftKey: true,
      code: 'BracketRight',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input.dispatchEvent(blocked);
    });
    expect(blocked.defaultPrevented).toBe(false);
    expect(panes()[2].hasAttribute('data-pane-active')).toBe(true);
  });

  it('prefers live onStatusChange status over catalog summary and clears it when the pane closes', () => {
    // Catalog summary says both s2 and s3 are running, while live pane status
    // reports error for s2 and idle for s3 (catalog lag).
    sessionsState = [
      { sessionId: 's1', workspaceCwd: '/w', displayName: 'One' },
      {
        sessionId: 's2',
        workspaceCwd: '/w',
        displayName: 'Two',
        hasActivePrompt: true,
      },
      {
        sessionId: 's3',
        workspaceCwd: '/w',
        displayName: 'Three',
        hasActivePrompt: true,
      },
    ];
    reportedPaneStatus = new Map([
      ['s2', 'error'],
      ['s3', 'idle'],
    ]);
    render({ sessionIds: ['s1', 's2', 's3'] });
    act(() =>
      panes()[0]
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click(),
    );

    const statusOf = (id: string) =>
      container!
        .querySelector(`[data-pane-tab-id="${id}"] [data-pane-tab-status]`)
        ?.getAttribute('data-pane-tab-status') ?? null;

    // Live error wins over running summary; live idle overrides stale summary.
    expect(statusOf('s2')).toBe('error');
    expect(statusOf('s3')).toBeNull();

    // Close s2 and re-add it with no live status reported yet: SplitView's
    // prune effect must delete the prior mount's entry (rather than leaving
    // unmount cleanup's 'idle' behind) so the fresh mount falls back to the
    // catalog's hasActivePrompt ('running') instead of stale live state.
    reportedPaneStatus = new Map([['s3', 'idle']]);
    rerender({ sessionIds: ['s1', 's3'] });
    rerender({ sessionIds: ['s1', 's3', 's2'] });
    // Appending a pane exits maximize to reveal it; re-maximize to read the
    // tab strip and confirm s2's prior 'error'/'idle' entry was pruned.
    act(() =>
      panes()[0]
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click(),
    );
    expect(statusOf('s2')).toBe('running');
  });
});
