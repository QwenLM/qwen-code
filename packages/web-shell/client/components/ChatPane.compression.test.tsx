// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DAEMON_APPROVAL_MODES } from '../test/sidebarHarness';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../customization';
import { I18nProvider } from '../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let streamingStateValue: string;
let pendingPermission: any;
let blocksState: any[] = [];
let messagesState: any[];
let sessionHasActivePromptValue: boolean;
let latestOnSubmit: ((text: string, ...args: any[]) => boolean) | undefined;

const loadSession = vi.fn(async () => {});
const sendPrompt = vi.fn(async () => ({}) as any);
const cancel = vi.fn(async () => {});
const editorFocus = vi.fn();
const enqueuePrompt = vi.fn(() => true);
const getContextUsage = vi.fn(async () => ({
  usage: { totalTokens: 1200, contextWindowSize: 8192 },
}));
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
  sendPrompt,
  submitPermission: vi.fn(),
  respondToPermission: vi.fn(),
  cancel,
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
  getContextUsage,
  bindSessionPr: vi.fn(async () => ({ sessionId: 'sess-1', prs: [] })),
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
    enqueuePrompt,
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

vi.mock('./TranscriptViewport', () => ({
  TranscriptViewport: forwardRef(function MockTranscriptViewport(
    props: any,
    ref: any,
  ) {
    useImperativeHandle(ref, () => ({
      scrollToBottom: transcriptScrollToBottom,
    }));
    return (
      <div data-testid="pane-messages">
        {props.messages.length}
        {props.tailContent}
      </div>
    );
  }),
}));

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
    latestOnSubmit = props.onSubmit;
    useImperativeHandle(ref, () => ({
      insertText: vi.fn(),
      focus: () => {
        editorFocus();
        (
          document.querySelector(
            '[data-testid="pane-editor-focus-target"]',
          ) as HTMLElement | null
        )?.focus();
      },
    }));
    return (
      <div data-web-shell-composer>
        <div data-testid="pane-editor-focus-target" tabIndex={0} />
      </div>
    );
  }),
}));

vi.mock('./QueuedPromptDisplay', () => ({
  QueuedPromptDisplay: () => <div data-testid="pane-queue" />,
}));

vi.mock('./messages/ToolApproval', () => ({
  ToolApproval: () => <button data-testid="tool-approval">approve</button>,
}));

vi.mock('./messages/AskUserQuestion', () => ({
  AskUserQuestion: () => <button data-testid="ask-approval">ask</button>,
}));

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
  messagesState = [{ id: 'm1', role: 'user', content: 'hi' }];
  sessionHasActivePromptValue = false;
  latestOnSubmit = undefined;
  loadSession.mockReset();
  loadSession.mockResolvedValue(undefined);
  sendPrompt.mockReset();
  sendPrompt.mockImplementation(async () => ({}));
  cancel.mockClear();
  editorFocus.mockClear();
  enqueuePrompt.mockClear();
  enqueuePrompt.mockReturnValue(true);
  getContextUsage.mockClear();
  getContextUsage.mockResolvedValue({
    usage: { totalTokens: 1200, contextWindowSize: 8192 },
  });
  transcriptScrollToBottom.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function render(
  props: Record<string, unknown> = {},
  customization: WebShellCustomization = {},
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellCustomizationProvider value={customization}>
        <I18nProvider language="en">
          <ChatPane {...props} />
        </I18nProvider>
      </WebShellCustomizationProvider>,
    ),
  );
}

describe('ChatPane compression controls', () => {
  it('routes typed /compress through compression controls and returns focus after Cancel', async () => {
    connectionState.commands = [
      { name: 'compress', source: 'builtin-command' },
    ];
    sendPrompt.mockReturnValueOnce(new Promise(() => {}));
    render({ onOpenContextUsage: vi.fn() });
    await act(async () => {
      expect(latestOnSubmit!('/compress')).toBe(true);
      await Promise.resolve();
    });
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith('/compress', {
      suppressInputHistory: true,
    });
    const strip = container!.querySelector<HTMLElement>(
      '[data-web-shell-composer-compression]',
    );
    expect(strip?.dataset['state']).toBe('compressing');
    const cancelButton = Array.from(strip!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Cancel',
    )!;
    const editor = container!.querySelector<HTMLElement>(
      '[data-testid="pane-editor-focus-target"]',
    )!;
    await act(async () => {
      cancelButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(editorFocus).toHaveBeenCalled();
    expect(document.activeElement).toBe(editor);
  });

  it('forwards /compress when context usage is disabled instead of swallowing it', async () => {
    const onError = vi.fn();
    render({ onError }, { backendCapabilities: { contextUsage: false } });
    await act(async () => {
      expect(latestOnSubmit!('/compress')).toBe(false);
      await Promise.resolve();
    });
    expect(sendPrompt).toHaveBeenCalled();
    expect(sendPrompt.mock.calls.at(-1)![0]).toBe('/compress');
    expect(sendPrompt.mock.calls.at(-1)![1]).not.toHaveProperty(
      'suppressInputHistory',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('queues mid-turn /compress when compression controls cannot run', () => {
    connectionState.commands = [
      { name: 'compress', source: 'builtin-command' },
    ];
    streamingStateValue = 'responding';
    const onError = vi.fn();
    render({ onError });
    let returned: boolean | undefined;
    act(() => {
      returned = latestOnSubmit!('/compress');
    });
    expect(returned).toBe(true);
    expect(enqueuePrompt).toHaveBeenCalled();
    expect(enqueuePrompt.mock.calls.at(-1)![0]).toBe('/compress');
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
