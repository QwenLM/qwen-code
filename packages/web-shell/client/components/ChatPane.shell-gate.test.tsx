// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DAEMON_APPROVAL_MODES } from '../test/sidebarHarness';
import { I18nProvider } from '../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let streamingStateValue: string;
let pendingPermission: any;
let blocksState: any[] = [];
let messagesState: any[];
let sessionHasActivePromptValue: boolean;
let latestChatEditorProps: any;
let ownerIsCurrent: boolean;
let paneOnError: ReturnType<typeof vi.fn>;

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
  sendShellCommand: vi.fn(async () => ({})),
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
const ownerGuard = {
  capture: vi.fn(() => ({ isCurrent: () => ownerIsCurrent })),
};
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

vi.mock('./TranscriptViewport', () => ({
  TranscriptViewport: forwardRef(function MockTranscriptViewport(
    props: any,
    ref: any,
  ) {
    useImperativeHandle(ref, () => ({
      scrollToBottom: transcriptScrollToBottom,
    }));
    return <div data-testid="pane-messages">{props.messages.length}</div>;
  }),
}));

vi.mock('./StreamingStatus', () => ({ StreamingStatus: () => null }));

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
  ToolApproval: () => <div data-testid="tool-approval" />,
}));

vi.mock('./messages/AskUserQuestion', () => ({
  AskUserQuestion: () => <div data-testid="ask-approval" />,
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
    capabilities: { features: [] },
  };
  streamingStateValue = 'idle';
  pendingPermission = null;
  blocksState = [];
  messagesState = [{ id: 'm1', role: 'user', content: 'hi' }];
  sessionHasActivePromptValue = false;
  latestChatEditorProps = undefined;
  ownerIsCurrent = true;
  paneOnError = vi.fn();
  loadSession.mockReset();
  loadSession.mockResolvedValue(undefined);
  ownerGuard.capture.mockClear();
  daemonActions.sendPrompt.mockReset();
  daemonActions.sendPrompt.mockResolvedValue({});
  daemonActions.sendShellCommand.mockReset();
  daemonActions.sendShellCommand.mockResolvedValue({});
  catalogController.invalidateWorkspace.mockClear();
  transcriptScrollToBottom.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderTree(): void {
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <ChatPane sessionId="sess-1" workspaceCwd="/w" onError={paneOnError} />
      </I18nProvider>,
    ),
  );
}

function render(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  renderTree();
}

function rerender(): void {
  renderTree();
}

describe('ChatPane shell capability gating', () => {
  it('disables shell mode when features are empty or capabilities are missing', () => {
    connectFeatures([]);
    render();
    expect(latestChatEditorProps.shellModeEnabled).toBe(false);
    expect(latestChatEditorProps.oneShotShellMode).toBe(true);
    act(() => root?.unmount());
    container?.remove();

    connectionState.capabilities = undefined;
    render();
    expect(latestChatEditorProps.shellModeEnabled).toBe(false);
    expect(latestChatEditorProps.oneShotShellMode).toBe(true);
  });

  it('enables shell mode when the daemon advertises session_shell_command', () => {
    connectFeatures(['session_shell_command']);
    render();
    expect(latestChatEditorProps.shellModeEnabled).toBe(true);
    expect(latestChatEditorProps.oneShotShellMode).toBe(true);
  });

  it('dispatches shell-mode bang submissions through sendShellCommand when enabled', async () => {
    connectFeatures(['session_shell_command']);
    render();
    let accepted: boolean | void;
    await act(async () => {
      accepted = latestChatEditorProps.onSubmit('!ls');
      await Promise.resolve();
    });
    expect(accepted).toBe(true);
    expect(daemonActions.sendShellCommand).toHaveBeenCalledWith('ls');
    expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('keeps bang-prefixed text on the ordinary prompt path when the capability is absent', async () => {
    connectFeatures([]);
    render();
    await act(async () => {
      latestChatEditorProps.onSubmit('!ls');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(daemonActions.sendShellCommand).not.toHaveBeenCalled();
    expect(daemonActions.sendPrompt).toHaveBeenCalledWith(
      '!ls',
      expect.anything(),
    );
  });

  it('routes unprefixed text to the prompt path even when the capability is advertised', async () => {
    connectFeatures(['session_shell_command']);
    render();
    await act(async () => {
      latestChatEditorProps.onSubmit('ls');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(daemonActions.sendShellCommand).not.toHaveBeenCalled();
    expect(daemonActions.sendPrompt).toHaveBeenCalledWith(
      'ls',
      expect.anything(),
    );
  });

  it('reports rejected shell commands only while the owner is current', async () => {
    connectFeatures(['session_shell_command']);
    render();
    const error = new Error('shell failed');
    daemonActions.sendShellCommand.mockRejectedValueOnce(error);
    await act(async () => {
      latestChatEditorProps.onSubmit('!ls');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(paneOnError).toHaveBeenCalledWith(
      error,
      'Failed to execute shell command',
    );
    expect(catalogController.invalidateWorkspace).toHaveBeenCalledWith('/w');
    paneOnError.mockClear();

    let reject!: (reason?: unknown) => void;
    daemonActions.sendShellCommand.mockImplementationOnce(
      () =>
        new Promise((_resolve, rejectPromise) => {
          reject = rejectPromise;
        }),
    );
    act(() => latestChatEditorProps.onSubmit('!pwd'));
    ownerIsCurrent = false;
    await act(async () => {
      reject(new Error('stale shell failure'));
      await Promise.resolve();
    });
    expect(paneOnError).not.toHaveBeenCalled();
  });

  it.each(['!', '! '])(
    'refuses a bang-only draft %j without dispatching',
    async (text) => {
      connectFeatures(['session_shell_command']);
      render();
      let accepted: boolean | void;
      await act(async () => {
        accepted = latestChatEditorProps.onSubmit(text);
        await Promise.resolve();
      });
      expect(accepted).toBe(false);
      expect(daemonActions.sendShellCommand).not.toHaveBeenCalled();
      expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('refuses a shell submit with staged attachments and reports the reason', async () => {
    connectFeatures(['session_shell_command']);
    render();
    let accepted: boolean | void;
    act(() => {
      accepted = latestChatEditorProps.onSubmit(
        '!ls',
        [{ data: 'iVBORw0KGgo=', media_type: 'image/png' }],
        undefined,
        undefined,
        undefined,
      );
    });
    expect(accepted).toBe(false);
    expect(daemonActions.sendShellCommand).not.toHaveBeenCalled();
    expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
    expect(paneOnError).toHaveBeenCalledWith(
      expect.any(Error),
      'Remove attachments before running a shell command.',
    );
    paneOnError.mockClear();
    act(() => {
      accepted = latestChatEditorProps.onSubmit('!ls', undefined, [
        { name: 'notes.txt', media_type: 'text/plain', text: 'notes' },
      ]);
    });
    expect(accepted).toBe(false);
    expect(paneOnError).toHaveBeenCalledWith(
      expect.any(Error),
      'Remove attachments before running a shell command.',
    );
    paneOnError.mockClear();
    act(() => {
      accepted = latestChatEditorProps.onSubmit(
        '!ls',
        undefined,
        undefined,
        undefined,
        {
          inputAnnotations: [
            {
              start: 0,
              end: 3,
              text: '@a.ts',
              type: 'file',
              data: { path: 'a.ts' },
            },
          ],
        },
      );
    });
    expect(accepted).toBe(false);
    expect(daemonActions.sendShellCommand).not.toHaveBeenCalled();
    expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
    expect(paneOnError).toHaveBeenCalledWith(
      expect.any(Error),
      'Remove attachments before running a shell command.',
    );
  });

  it('treats multiline bang text as prose unless the composer marks shell mode', async () => {
    connectFeatures(['session_shell_command']);
    render();
    await act(async () => {
      latestChatEditorProps.onSubmit('![diagram](a.png)\nexplain this');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(daemonActions.sendShellCommand).not.toHaveBeenCalled();
    expect(daemonActions.sendPrompt).toHaveBeenCalledWith(
      '![diagram](a.png)\nexplain this',
      expect.anything(),
    );

    daemonActions.sendPrompt.mockClear();
    await act(async () => {
      latestChatEditorProps.onSubmit(
        '!git\nstatus',
        undefined,
        undefined,
        undefined,
        { shellMode: true },
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(daemonActions.sendShellCommand).toHaveBeenCalledWith('git\nstatus');
    expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('refuses shell dispatch while a turn streams and allows it after settling', async () => {
    connectFeatures(['session_shell_command']);
    streamingStateValue = 'streaming';
    render();
    let accepted: boolean | void;
    act(() => {
      accepted = latestChatEditorProps.onSubmit('!ls');
    });
    expect(accepted).toBe(false);
    expect(daemonActions.sendShellCommand).not.toHaveBeenCalled();
    expect(paneOnError).toHaveBeenCalledWith(
      expect.any(Error),
      'Wait for the current response to finish before running a shell command.',
    );

    streamingStateValue = 'idle';
    rerender();
    await act(async () => {
      latestChatEditorProps.onSubmit('!ls');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(daemonActions.sendShellCommand).toHaveBeenCalledWith('ls');
  });

  it('follows capability updates after mount for both the composer prop and dispatch', async () => {
    connectFeatures([]);
    render();
    expect(latestChatEditorProps.shellModeEnabled).toBe(false);
    connectFeatures(['session_shell_command']);
    rerender();
    expect(latestChatEditorProps.shellModeEnabled).toBe(true);
    await act(async () => {
      latestChatEditorProps.onSubmit('!ls');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(daemonActions.sendShellCommand).toHaveBeenCalledWith('ls');
    expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
  });
});

function connectFeatures(features: string[]) {
  connectionState.capabilities = { features };
}
