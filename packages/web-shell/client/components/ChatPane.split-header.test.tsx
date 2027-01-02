// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DAEMON_APPROVAL_MODES } from '../test/sidebarHarness';
import { I18nProvider } from '../i18n';
import { TOUCH_SIDEBAR_MEDIA_QUERY } from './sidebar/use-touch-sidebar-actions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
// Split View pane-header surfaces (status dot, branch/PR chips, Open in chat)
// and the connection-loss Reconnect control, split out of the oversized
// ChatPane suite with the same mock seams that suite uses.
let connectionState: any;
let latestChatEditorProps: any;
let streamingStateValue: string;
let pendingPermission: any;
let blocksState: any[] = [];
let messagesState: any[];
let latestTranscriptProps: any;
let sessionHasActivePromptValue: boolean;
let paneWorkspaceContext: any;

const loadSession = vi.fn(async () => {});
const catalogController = {
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  promptAdmitted: vi.fn(),
  promptAdmissionUncertain: vi.fn(),
  turnCompleted: vi.fn(),
};
const daemonActions = {
  getContext: vi.fn(),
  refreshModels: vi.fn(async () => undefined),
  loadSession,
  sendPrompt: vi.fn(async () => ({})),
  submitPermission: vi.fn(),
  respondToPermission: vi.fn(),
  cancel: vi.fn(),
  setApprovalMode: vi.fn(),
  setModel: vi.fn(),
  setReasoningEffort: vi.fn(),
  setWorkflowMode: vi.fn(async () => undefined),
  loadArtifacts: vi.fn(async () => ({ artifacts: [] })),
  addArtifact: vi.fn(async () => ({})),
  getTasks: vi.fn(),
  getWorkflowTasks: vi.fn(),
  getGoal: vi.fn(),
  controlGoal: vi.fn(),
  readAttachment: vi.fn(),
  getContextUsage: vi.fn(async () => ({
    usage: { totalTokens: 1200, contextWindowSize: 8192 },
  })),
  bindSessionPr: vi.fn(async () => ({ sessionId: 'sess-1', prs: [] })),
  unbindSessionPr: vi.fn(async () => ({ sessionId: 'sess-1', prs: [] })),
};
const paneWorkspaceClient = {
  workspaceByCwd: vi.fn(() => ({
    workspaceSettings: vi.fn(async () => ({ v: 1, settings: [] })),
    workspaceGitHubResolvePullRequest: vi.fn(async () => ({
      v: 1,
      workspaceCwd: '/w',
      status: 'error',
      reason: 'failed',
    })),
    updateSessionMetadata: vi.fn(async () => ({
      sessionId: 'sess-1',
      prs: [],
    })),
    refreshSessionPr: vi.fn(async () => ({
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'open' as const,
    })),
  })),
  sessionStatus: vi.fn(async () => ({})),
};
const subscriptionActions = {
  getSubscriptionConfig: vi.fn(async () => ({ enabled: false })),
  loadProviders: vi.fn(async () => ({ current: null })),
  signOutSubscription: vi.fn(async () => undefined),
};
const ownerGuard = { capture: () => ({ isCurrent: () => true }) };
const transcriptScrollToBottom = vi.fn();

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useActions: () => daemonActions,
  useConnection: () => connectionState,
  useDaemonFollowupSuggestion: () => ({
    followupState: { suggestion: '', isVisible: false },
    onAcceptFollowup: vi.fn(),
    onDismissFollowup: vi.fn(),
    clear: vi.fn(),
  }),
  useStreamingState: () => streamingStateValue,
  useTranscriptBlocks: () => blocksState,
  useTranscriptHistory: () => ({
    hasMore: false,
    loading: false,
    capacityReached: false,
    paginationError: false,
    loadMore: vi.fn(),
    release: vi.fn(),
  }),
  useTranscriptStore: () => ({
    dispatch: vi.fn(),
    appendLocalUserMessage: vi.fn(),
    getSnapshot: () => ({ blocks: blocksState }),
  }),
  usePromptStatus: () => 'idle',
  useOptionalWorkspace: () => undefined,
  useWorkspaceActions: () => subscriptionActions,
  useWorkspace: () => ({
    baseUrl: 'https://pane.example/daemon/proxy',
    capabilities: connectionState.capabilities,
    client: paneWorkspaceClient,
    status: connectionState.status,
    workspaceCwd: '/primary',
  }),
  useWorkspaceEventSignals: () => ({ artifactsVersion: 0 }),
  useDaemonSessionOwnerGuard: () => ownerGuard,
}));

vi.mock(
  '../daemon/session/DaemonSessionProvider.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../daemon/session/DaemonSessionProvider.js')
    >()),
    useDaemonConnection: () => connectionState,
    useDaemonTranscriptStore: () => ({
      getSnapshot: () => ({ blocks: blocksState }),
      subscribe: () => () => {},
    }),
    useDaemonPromptSettled: () => {},
  }),
);

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => catalogController,
  useDaemonActivePromptBridge: () => sessionHasActivePromptValue,
}));

vi.mock('../hooks/useQueuedPrompts', () => ({
  useQueuedPrompts: () => ({
    queuedPrompts: [],
    queuedTexts: [],
    enqueuePrompt: vi.fn(() => true),
    removeQueuedPrompt: vi.fn(),
    editQueuedPrompt: vi.fn(),
    sendQueuedPromptNow: vi.fn(),
    editLastQueuedPrompt: vi.fn(() => false),
    clearQueuedPrompts: vi.fn(() => false),
  }),
}));

vi.mock('../hooks/useMessages', () => ({
  useMessages: () => messagesState,
  useMessagesFromBlocks: () => messagesState,
}));

vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({ blocks: blocksState.slice() }),
}));

vi.mock('../adapters/transcriptAdapter', () => ({
  extractPendingPermission: () => pendingPermission,
}));

vi.mock('../monitorDetailsContext', async () => {
  const React = await import('react');
  return {
    MonitorDetailsProvider: (props: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, props.children),
  };
});

vi.mock('./TranscriptViewport', async () => {
  const { UserMessage } = await import('./messages/UserMessage');
  return {
    TranscriptViewport: forwardRef(function MockTranscriptViewport(
      props: any,
      ref: any,
    ) {
      latestTranscriptProps = props;
      useImperativeHandle(ref, () => ({
        scrollToBottom: transcriptScrollToBottom,
      }));
      return (
        <div data-testid="pane-messages">
          {props.messages.length}
          {props.messages.map((message: any) =>
            message?.sentFrom ? (
              <UserMessage
                key={message.id}
                content={message.content}
                sentFrom={message.sentFrom}
              />
            ) : null,
          )}
          {props.tailContent}
        </div>
      );
    }),
  };
});

vi.mock('./StreamingStatus', () => ({
  StreamingStatus: () => null,
}));

vi.mock('../hooks/useComposerCore', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useComposerCore')>();
  return {
    ...actual,
    useComposerCore: () => {
      const noop = vi.fn();
      const fallback: ProxyHandler<object> = {
        get: (target, property) =>
          Reflect.has(target, property) ? Reflect.get(target, property) : noop,
      };
      return new Proxy(
        {
          containerRef: { current: null },
          viewRef: { current: null },
          handle: new Proxy({ hasAttachments: () => false }, fallback),
          searchState: new Proxy(
            {
              searchMode: false,
              searchInputRef: { current: null },
              searchUiRef: { current: null },
            },
            fallback,
          ),
          imageTransferHandlers: {},
          pastedImages: [],
          composerTags: [],
          hasAttachments: false,
          hasContent: false,
          canSubmit: false,
          pendingImageBatchCount: 0,
          imageDragActive: false,
          mobileComposer: null,
          shellMode: false,
          currentMode: 'default',
          showShortcutHints: false,
          disabled: false,
          submitBlocked: false,
          followupState: { isVisible: false, suggestion: '' },
          slashMenu: null,
          atMenu: null,
        },
        fallback,
      );
    },
  };
});

vi.mock('./ChatEditor', () => ({
  ChatEditor: forwardRef(function MockChatEditor(props: any, ref: any) {
    latestChatEditorProps = props;
    useImperativeHandle(ref, () => ({
      insertText: vi.fn(),
      focus: vi.fn(),
    }));
    return <div data-web-shell-composer />;
  }),
}));

vi.mock('./QueuedPromptDisplay', () => ({
  QueuedPromptDisplay: () => <div data-testid="pane-queue" />,
}));

vi.mock('./messages/ToolApproval', () => ({
  ToolApproval: (props: any) => (
    <button
      data-testid="tool-approval"
      onClick={() => props.onConfirm(props.request.id, 'proceed')}
    >
      approve
    </button>
  ),
}));

vi.mock('./messages/AskUserQuestion', () => ({
  AskUserQuestion: (props: any) => (
    <button
      data-testid="ask-approval"
      onClick={() => props.onConfirm(props.request.id, 'opt')}
    >
      ask
    </button>
  ),
}));

vi.mock(
  '../daemon/workspace/DaemonWorkspaceProvider',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../daemon/workspace/DaemonWorkspaceProvider')
    >()),
    useOptionalDaemonWorkspace: () => paneWorkspaceContext,
  }),
);

const { ChatPane } = await import('./ChatPane');

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  connectionState = {
    status: 'connected',
    sessionId: 'sess-1',
    displayName: 'Refactor core',
    workspaceCwd: '/w',
    loadingTranscript: false,
    catchingUp: false,
    goalState: { v: 2, activity: 'idle', goal: null },
  };
  streamingStateValue = 'idle';
  pendingPermission = null;
  blocksState = [];
  latestTranscriptProps = undefined;
  messagesState = [{ id: 'm1', role: 'user', content: 'hi' }];
  sessionHasActivePromptValue = false;
  paneWorkspaceContext = undefined;
  loadSession.mockReset();
  loadSession.mockResolvedValue(undefined);
  transcriptScrollToBottom.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function render(props: Record<string, unknown> = {}): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <ChatPane {...props} />
      </I18nProvider>,
    ),
  );
}

function rerender(props: Record<string, unknown> = {}): void {
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <ChatPane {...props} />
      </I18nProvider>,
    ),
  );
}

describe('ChatPane split header and reconnect', () => {
  it('tracks the pane model without exposing opaque routes while the catalog loads', () => {
    const model = () => container!.querySelector('[data-web-shell-chat-model]');
    connectionState.currentModel = 'qwen-route:one';
    render();
    expect(model()).toBeNull();
    expect(container!.querySelector('[data-web-shell-pane-meta]')).toBeNull();
    expect(container!.textContent).not.toContain('qwen-route:one');
    connectionState.models = [{ id: 'qwen-route:one', label: '[A] Alpha' }];
    rerender();
    expect(container!.querySelector('[data-web-shell-pane-meta]')).toBeNull();
    expect(model()?.getAttribute('title')).toContain('[A] Alpha');
    expect(model()?.querySelector('bdi')?.textContent).toBe('Alpha');
    expect(model()?.querySelector('.sr-only')?.textContent).toBe(
      'Model: [A] Alpha',
    );
    connectionState.models = [
      { id: 'qwen-route:one', baseModelId: 'base', label: '[A] Alpha' },
    ];
    connectionState.currentModel = 'base';
    rerender();
    expect(model()?.getAttribute('title')).toContain('[A] Alpha');
    connectionState.currentModel = 'Beta';
    rerender();
    expect(model()?.getAttribute('title')).toContain('Beta');
    connectionState.sessionId = undefined;
    rerender();
    expect(model()).toBeNull();
  });

  it('deliberately omits user shell card actions in panes without shell dispatch', () => {
    messagesState = [
      {
        id: 'sh1',
        role: 'user_shell',
        command: 'pwd',
        output: '/w',
        status: 'completed',
        exitCode: 0,
      },
    ];
    render();
    expect(
      latestTranscriptProps?.messages?.some(
        (message: { role?: string }) => message.role === 'user_shell',
      ),
    ).toBe(true);
    expect(latestTranscriptProps?.userShellActions).toBeUndefined();
  });

  it('shows the /compress argument hint on the daemon path', () => {
    connectionState.commands = [
      { name: 'compress', source: 'builtin-command' },
    ];
    render();
    expect(
      latestChatEditorProps.commands.find(
        (c: { name: string }) => c.name === 'compress',
      ),
    ).toMatchObject({
      argumentHint: '[focus instructions]',
      autoSubmit: false,
    });
  });

  it('surfaces a connection-loss banner with a working Reconnect button that guards double-clicks and reports failures', async () => {
    let settleFirst!: () => void;
    let rejectFirst!: (err: Error) => void;
    loadSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          settleFirst = resolve;
          rejectFirst = reject;
        }),
    );
    const onError = vi.fn();
    connectionState.error = 'socket closed';
    connectionState.sessionId = undefined;
    connectionState.sessionContext = undefined;
    render({
      sessionId: 'pane-retry-1',
      workspaceCwd: '/ws-retry',
      onError,
    });
    expect(container!.textContent).toContain('Connection lost');
    expect(container!.textContent).toContain('socket closed');

    const reconnect = () =>
      container!.querySelector<HTMLButtonElement>(
        '[data-testid="pane-reconnect"]',
      )!;
    expect(reconnect()).not.toBeNull();
    expect(reconnect().disabled).toBe(false);
    expect(reconnect().textContent).toBe('Reconnect');

    // Two synchronous clicks in the same React render tick (before React
    // commits disabled=true) must still fire only one loadSession request.
    await act(async () => {
      reconnect().click();
      reconnect().click();
      await Promise.resolve();
    });
    expect(loadSession).toHaveBeenCalledTimes(1);
    expect(loadSession).toHaveBeenCalledWith('pane-retry-1', {
      sessionContext: { kind: 'workspace', cwd: '/ws-retry' },
    });
    expect(reconnect().disabled).toBe(true);
    expect(reconnect().textContent).toContain('Reconnecting…');
    // Disabling the focused button (and later unmounting the banner) must not
    // drop focus to <body>: it is parked on the pane instead.
    const pane = container!.querySelector('[data-testid="chat-pane"]');
    expect(pane?.hasAttribute('data-web-shell-chat-pane')).toBe(true);
    expect(document.activeElement).toBe(pane);

    // A second click while in-flight (even dispatched directly bypassing native
    // disabled filtering) must not race a duplicate loadSession call.
    await act(async () => {
      reconnect().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(loadSession).toHaveBeenCalledTimes(1);

    // Rejecting surfaces the error through onError and re-enables the button.
    const failure = new Error('daemon still offline');
    await act(async () => {
      rejectFirst(failure);
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledWith(failure, 'Connection lost');
    expect(reconnect().disabled).toBe(false);
    // Exact label: 'Reconnecting…' contains 'Reconnect', so a substring check
    // would bless a label that never resets after the failure.
    expect(reconnect().textContent).toBe('Reconnect');

    // Retry succeeds and clearing connection.error dismisses the banner.
    loadSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settleFirst = resolve;
        }),
    );
    await act(async () => {
      reconnect().click();
      await Promise.resolve();
    });
    expect(loadSession).toHaveBeenCalledTimes(2);
    expect(reconnect().disabled).toBe(true);
    await act(async () => {
      settleFirst();
      await Promise.resolve();
    });
    connectionState.error = undefined;
    rerender({
      sessionId: 'pane-retry-1',
      workspaceCwd: '/ws-retry',
      onError,
    });
    expect(
      container!.querySelector('[data-testid="pane-reconnect"]'),
    ).toBeNull();
  });

  it('shows compact header status dots with error > approval > running precedence and reports live status', () => {
    const onStatusChange = vi.fn();
    connectionState.sessionId = 's-status';
    render({ sessionId: 's-status', onStatusChange });
    expect(
      container!.querySelector('[data-testid="pane-status-dot"]'),
    ).toBeNull();
    expect(onStatusChange).toHaveBeenLastCalledWith('s-status', 'idle');

    streamingStateValue = 'responding';
    rerender({ sessionId: 's-status', onStatusChange });
    expect(
      container!
        .querySelector('[data-testid="pane-status-dot"]')
        ?.getAttribute('data-web-shell-pane-status'),
    ).toBe('running');
    expect(onStatusChange).toHaveBeenLastCalledWith('s-status', 'running');

    pendingPermission = { id: 'perm-1', toolName: 'write_file', rawInput: {} };
    rerender({ sessionId: 's-status', onStatusChange });
    expect(
      container!
        .querySelector('[data-testid="pane-status-dot"]')
        ?.getAttribute('data-web-shell-pane-status'),
    ).toBe('approval');
    expect(onStatusChange).toHaveBeenLastCalledWith('s-status', 'approval');

    // Even when initial load failed before connection.sessionId populated,
    // explicit sessionId prop still reports error status upward.
    connectionState.error = 'disconnected';
    connectionState.sessionId = undefined;
    rerender({ sessionId: 's-status', onStatusChange });
    expect(
      container!
        .querySelector('[data-testid="pane-status-dot"]')
        ?.getAttribute('data-web-shell-pane-status'),
    ).toBe('error');
    expect(onStatusChange).toHaveBeenLastCalledWith('s-status', 'error');
  });

  it('renders read-only branch and PR meta chips and the Open in chat action', () => {
    connectionState.currentModel = 'Alpha';
    const onOpenInChat = vi.fn();
    render({
      title: 'Split Feature',
      onOpenInChat,
      sessionSummary: {
        sessionId: 's-meta',
        createdAt: '2026-01-01T00:00:00Z',
        worktree: { branch: 'feat/split-ux', slug: 'split-ux', path: '/wt' },
        prs: [
          {
            number: 101,
            url: 'https://github.com/o/r/pull/101',
            state: 'merged',
          },
          {
            number: 202,
            url: 'https://github.com/o/r/pull/202',
            state: 'open',
          },
        ],
      },
    });
    expect(
      container!.querySelector('[data-testid="pane-meta-branch"]')?.textContent,
    ).toBe('feat/split-ux');
    expect(
      container!.querySelector('[data-testid="pane-meta-pr"]')?.textContent,
    ).toBe('#202');
    const model = container!.querySelector('[data-web-shell-chat-model]');
    expect(model).not.toBeNull();
    expect(model?.closest('[data-web-shell-pane-meta]')).toBeNull();

    const openBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="pane-open-in-chat"]',
    );
    expect(openBtn).not.toBeNull();
    act(() => {
      openBtn!.click();
    });
    expect(onOpenInChat).toHaveBeenCalledTimes(1);
  });

  it('keeps the newest duplicate for the PR chip in binding order', () => {
    render({
      sessionSummary: {
        sessionId: 's-duplicate-pr',
        prs: [
          {
            number: 601,
            url: 'https://github.com/o/r/pull/601',
            state: 'open',
          },
          {
            number: 602,
            url: 'https://github.com/o/r/pull/602',
            state: 'open',
          },
          {
            number: 601,
            url: 'https://github.com/o/r/pull/601/',
            state: 'merged',
          },
        ],
      },
    });
    expect(
      container!.querySelector('[data-testid="pane-meta-pr"]')?.textContent,
    ).toBe('#601');
    expect(
      container!.querySelector(
        '[data-testid="pane-meta-pr"] svg.lucide-git-merge',
      ),
    ).not.toBeNull();
  });

  it('omits the Open in chat button when onOpenInChat is not provided', () => {
    render();
    expect(
      container!.querySelector('[data-testid="pane-open-in-chat"]'),
    ).toBeNull();
  });

  describe('header SessionDetailsTooltip touch tap-to-inspect', () => {
    let originalMatchMedia: typeof window.matchMedia;

    beforeEach(() => {
      originalMatchMedia = window.matchMedia;
    });

    afterEach(() => {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    });

    function installTouchMatchMedia(initialMatches: boolean) {
      let coarseMatches = initialMatches;
      const listeners = new Set<(event: MediaQueryListEvent) => void>();
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query === TOUCH_SIDEBAR_MEDIA_QUERY ? coarseMatches : false,
          media: query,
          addEventListener: (
            _type: string,
            cb: (event: MediaQueryListEvent) => void,
          ) => {
            if (query === TOUCH_SIDEBAR_MEDIA_QUERY) listeners.add(cb);
          },
          removeEventListener: (
            _type: string,
            cb: (event: MediaQueryListEvent) => void,
          ) => {
            if (query === TOUCH_SIDEBAR_MEDIA_QUERY) listeners.delete(cb);
          },
        })),
      });
      return {
        setCoarse(next: boolean) {
          coarseMatches = next;
          for (const cb of listeners) {
            cb({ matches: next } as MediaQueryListEvent);
          }
        },
      };
    }

    const sessionSummary = {
      sessionId: 'sess-touch-details-42',
      createdAt: '2026-01-01T00:00:00Z',
      workspaceCwd: '/work/touch-repo',
      worktree: {
        branch: 'feat/touch-header',
        slug: 'touch-header',
        path: '/work/touch-repo',
      },
      prs: [
        {
          number: 420,
          url: 'https://github.com/o/r/pull/420',
          state: 'open' as const,
        },
      ],
    };

    it('opens and toggles header session details on tap when pointer is coarse', () => {
      installTouchMatchMedia(true);
      render({
        title: 'Touch Pane',
        workspaceCwd: '/work/touch-repo',
        sessionSummary,
      });

      const trigger = container!.querySelector<HTMLButtonElement>(
        'button[data-web-shell-pane-title-trigger]',
      );
      expect(trigger).not.toBeNull();
      expect(trigger!.getAttribute('aria-label')).toBe(
        'Details for Touch Pane',
      );
      expect(trigger!.getAttribute('data-slot')).toBe('popover-trigger');
      expect(
        container!.querySelector('[data-slot="popover-anchor"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-web-shell-session-details-content]'),
      ).toBeNull();

      act(() => {
        trigger!.click();
      });

      const dialog = document.querySelector(
        '[data-web-shell-session-details-content]',
      );
      expect(dialog).not.toBeNull();
      expect(dialog!.textContent).toContain('Touch Pane');
      expect(dialog!.textContent).toContain('feat/touch-header');
      expect(dialog!.textContent).toContain('#420');
      expect(dialog!.textContent).toContain('sess-touch-details-42');

      act(() => {
        trigger!.click();
      });
      expect(
        document.querySelector('[data-web-shell-session-details-content]'),
      ).toBeNull();
    });

    it('keeps the non-interactive hover span anchor on desktop and reacts to pointer media changes', () => {
      const media = installTouchMatchMedia(false);
      render({
        title: 'Hybrid Pane',
        workspaceCwd: '/work/touch-repo',
        sessionSummary,
      });

      expect(
        container!.querySelector('button[data-web-shell-pane-title-trigger]'),
      ).toBeNull();
      const anchor = container!.querySelector<HTMLElement>(
        '[data-slot="popover-anchor"]',
      );
      expect(anchor).not.toBeNull();
      expect(anchor!.tagName).toBe('SPAN');

      act(() => {
        anchor!.click();
      });
      expect(
        document.querySelector('[data-web-shell-session-details-content]'),
      ).toBeNull();

      act(() => {
        media.setCoarse(true);
      });
      const trigger = container!.querySelector<HTMLButtonElement>(
        'button[data-web-shell-pane-title-trigger]',
      );
      expect(trigger).not.toBeNull();
      act(() => {
        trigger!.click();
      });
      expect(
        document.querySelector('[data-web-shell-session-details-content]'),
      ).not.toBeNull();

      act(() => {
        trigger!.click();
        media.setCoarse(false);
      });
      expect(
        container!.querySelector('button[data-web-shell-pane-title-trigger]'),
      ).toBeNull();
      expect(
        container!.querySelector('[data-slot="popover-anchor"]'),
      ).not.toBeNull();
    });
  });

  it('hides the transcript compact action in a read-only pane', () => {
    paneWorkspaceContext = {
      baseUrl: 'https://pane.example/daemon/proxy',
      token: 'tok',
      workspaceCwd: '/primary',
      client: paneWorkspaceClient,
    };
    connectionState = {
      ...connectionState,
      capabilities: { features: ['session_transcript_compact'] },
      transcriptTooLarge: { sessionId: 'sess-1', message: 'too large' },
    };

    render();
    expect(
      container!.querySelector('[data-testid="transcript-too-large-compact"]'),
    ).not.toBeNull();

    // A read-only pane must not offer an action that rewrites the persisted
    // transcript; the card and its non-mutating escape actions stay.
    rerender({ readOnly: true });
    expect(
      container!.querySelector('[data-testid="transcript-too-large-notice"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="transcript-too-large-compact"]'),
    ).toBeNull();
    expect(
      container!.querySelector('[data-testid="transcript-too-large-reopen"]'),
    ).not.toBeNull();
  });

  it('renders and opens sender markers inside the pane sender context', () => {
    messagesState = [
      {
        id: 'm1',
        role: 'user',
        content: 'hi',
        sentFrom: {
          type: 'source',
          sessionId: 'parent-1',
          workspaceCwd: '/w',
          title: 'Parent title',
        },
      },
    ];
    const onOpenSession = Object.assign(vi.fn(), { canOpen: () => true });
    render({
      sessionSummary: {
        sessionId: 'sess-1',
        parentSessionId: 'parent-1',
        workspaceCwd: '/w',
      },
      workspaceCwd: '/w',
      onOpenSession,
    });
    const pill = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-user-sent-from]',
    );
    expect(pill?.tagName).toBe('BUTTON');
    expect(pill?.textContent).toContain('Parent session · Parent title');
    act(() => pill?.click());
    expect(onOpenSession).toHaveBeenCalledWith({
      sessionId: 'parent-1',
      workspaceCwd: '/w',
      title: 'Parent title',
    });
  });

  it('keeps a daemon-link pane sender static despite a host opener', () => {
    messagesState = [
      {
        id: 'm1',
        role: 'user',
        content: 'hi',
        sentFrom: {
          type: 'source',
          sessionId: 'caller-1',
          workspaceCwd: '/w',
          title: 'Caller',
        },
      },
    ];
    const onOpenSession = Object.assign(vi.fn(), { canOpen: () => true });
    render({
      sessionSummary: {
        sessionId: 'sess-1',
        parentSessionId: 'daemon-link:grant-1:caller-1',
        workspaceCwd: '/w',
      },
      workspaceCwd: '/w',
      onOpenSession,
    });
    const pill = container!.querySelector('[data-web-shell-user-sent-from]');
    expect(pill?.tagName).toBe('DIV');
    act(() => (pill as HTMLElement | null)?.click());
    expect(onOpenSession).not.toHaveBeenCalled();
  });
});
