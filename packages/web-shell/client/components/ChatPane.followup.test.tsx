// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSidechannelFollowupSuggestion,
  followupGroup,
  publishSidechannelFollowupSuggestion,
} from '../daemon/followupSidechannel.js';
import type { DaemonPromptSettledEvent } from '../daemon/session/types.js';
import {
  SUGGESTION_DELAY_MS,
  useDaemonFollowupSuggestion as useRealFollowup,
} from '../daemon/useDaemonFollowupSuggestion.js';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  mockComposerPointerDevice,
  restoreComposerPointerDevice,
} from '../test/composerHarness';
import { DAEMON_APPROVAL_MODES } from '../test/sidebarHarness';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let latestChatEditorProps: any;
let renderRealChatEditor = false;
let messagesState: any[] = [];
let settleFollowup: ((event: DaemonPromptSettledEvent) => void) | undefined;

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
  loadSession: vi.fn(async () => {}),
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
    usage: { totalTokens: 0, contextWindowSize: 8192 },
  })),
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
    refreshSessionPr: vi.fn(async () => ({})),
  })),
  sessionStatus: vi.fn(async () => ({})),
};
const subscriptionActions = {
  getSubscriptionConfig: vi.fn(async () => ({ enabled: false })),
  loadProviders: vi.fn(async () => ({ current: null })),
  signOutSubscription: vi.fn(async () => undefined),
};
const ownerGuard = { capture: () => ({ isCurrent: () => true }) };

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useActions: () => daemonActions,
  useConnection: () => connectionState,
  useDaemonFollowupSuggestion: (options: any) => useRealFollowup(options),
  useStreamingState: () => 'idle',
  useTranscriptBlocks: () => [],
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
    getSnapshot: () => ({ blocks: [] }),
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
      getSnapshot: () => ({ blocks: [] }),
      subscribe: () => () => {},
    }),
    useDaemonPromptSettled: (
      listener?: (event: DaemonPromptSettledEvent) => void,
    ) => {
      settleFollowup = listener;
    },
  }),
);

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => catalogController,
  useDaemonSessionActivityBridge: () => ({
    hasActivePrompt: false,
    activeWorkState: undefined,
  }),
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
  useAnimationFrameTranscriptSnapshot: () => ({ blocks: [] }),
}));

vi.mock('../adapters/transcriptAdapter', () => ({
  extractPendingPermission: () => null,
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
    useImperativeHandle(ref, () => ({ scrollToBottom: vi.fn() }));
    return <div data-testid="pane-messages">{props.tailContent}</div>;
  }),
}));

vi.mock('./StreamingStatus', () => ({
  StreamingStatus: () => null,
}));

const StubChatEditor = forwardRef(function StubChatEditor(
  _props: any,
  ref: any,
) {
  useImperativeHandle(ref, () => ({ insertText: vi.fn(), focus: vi.fn() }));
  return <div data-web-shell-composer />;
});

vi.mock('./ChatEditor', () => ({
  ChatEditor: forwardRef(function MockChatEditor(props: any, ref: any) {
    latestChatEditorProps = props;
    if (renderRealChatEditor) {
      return <RealChatEditor ref={ref} {...props} visibleToolbarActions={[]} />;
    }
    return <StubChatEditor ref={ref} {...props} />;
  }),
}));

const RealChatEditor = (
  await vi.importActual<typeof import('./ChatEditor')>('./ChatEditor')
).ChatEditor;
const { ChatPane } = await import('./ChatPane');

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  mockComposerPointerDevice(false);
  renderRealChatEditor = false;
  latestChatEditorProps = undefined;
  settleFollowup = undefined;
  messagesState = [];
  connectionState = {
    status: 'connected',
    sessionId: 'pane-followup-1',
    workspaceCwd: '/w',
    currentMode: 'default',
    currentModel: 'qwen',
    models: [],
    commands: [],
    skills: [],
    capabilities: { features: [] },
    runtimeStopped: false,
    loadingTranscript: false,
    catchingUp: false,
  };
});

afterEach(() => {
  act(() => root?.unmount());
  vi.useRealTimers();
  clearSidechannelFollowupSuggestion();
  restoreComposerPointerDevice();
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
});

function mountGroup(
  promptId: string,
  suggestions = ['Show totals', 'Compare costs', 'Open diff'],
) {
  const sessionId: string = connectionState.sessionId;
  messagesState = [
    { id: 'answer', role: 'assistant', content: 'Ready', promptId },
  ];
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
  act(() => {
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">
          <ChatPane />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  act(() =>
    settleFollowup?.({
      sessionId,
      promptId,
      outcome: 'completed',
      stopReason: 'end_turn',
    }),
  );
  act(() =>
    publishSidechannelFollowupSuggestion({
      sessionId,
      daemonPromptId: promptId,
      suggestions,
    }),
  );
  act(() => void vi.advanceTimersByTime(SUGGESTION_DELAY_MS));
}

const chips = () =>
  Array.from(
    container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    ),
  );
const chipTexts = () => chips().map((chip) => chip.textContent);

describe('ChatPane follow-up wiring', () => {
  it('suspends follow-up predictions during shell mode without dismissing them', () => {
    mountGroup('shell-turn');
    expect(chipTexts()).toEqual(['Compare costs', 'Open diff']);
    expect(latestChatEditorProps.followupState).toMatchObject({
      suggestion: 'Show totals',
      isVisible: true,
    });

    act(() => latestChatEditorProps.onShellModeChange?.(true));
    expect(chips()).toHaveLength(0);
    expect(latestChatEditorProps.followupState).toBeUndefined();
    expect(followupGroup(connectionState.sessionId)).toBeDefined();

    act(() => latestChatEditorProps.onShellModeChange?.(false));
    expect(chipTexts()).toEqual(['Compare costs', 'Open diff']);
    expect(latestChatEditorProps.followupState).toMatchObject({
      suggestion: 'Show totals',
      isVisible: true,
    });
  });

  it('forwards hasFollowupGroup and onFollowupCursorChange to ChatEditor', () => {
    mountGroup('cursor-turn');
    expect(latestChatEditorProps.hasFollowupGroup).toBe(true);
    expect(latestChatEditorProps.onFollowupCursorChange).toBeTypeOf('function');
    expect(chipTexts()).toEqual(['Compare costs', 'Open diff']);

    act(() => latestChatEditorProps.onFollowupCursorChange(false));
    expect(chipTexts()).toEqual(['Show totals', 'Compare costs', 'Open diff']);

    act(() => latestChatEditorProps.onFollowupCursorChange(true));
    expect(chipTexts()).toEqual(['Compare costs', 'Open diff']);
  });

  it('dismisses a follow-up group on Escape while tailDisabled is true without clearing the draft', () => {
    renderRealChatEditor = true;
    mountGroup('blocked-escape-turn', ['Show totals', 'Compare costs']);
    expect(chipTexts()).toEqual(['Compare costs']);
    expect(latestChatEditorProps.onDismissFollowup).toBeTypeOf('function');

    act(() => latestChatEditorProps.onSubmitBlockedChange?.(true));
    expect(latestChatEditorProps.onDismissFollowup).toBeTypeOf('function');
    expect(chips().every((chip) => chip.disabled)).toBe(true);

    const editor = container!.querySelector<HTMLElement>(
      '[data-web-shell-composer-editor] .cm-content',
    )!;
    act(() => {
      editor.blur();
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'd',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const draftBefore = editor.textContent;
    expect(draftBefore).toBe('d');
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      editor.focus();
      editor.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(chips()).toHaveLength(0);
    expect(followupGroup(connectionState.sessionId)).toBeUndefined();
    expect(editor.textContent).toBe(draftBefore);

    act(() => latestChatEditorProps.onSubmitBlockedChange?.(false));
    expect(latestChatEditorProps.onDismissFollowup).toBeTypeOf('function');
  });

  it('dismisses the split-pane follow-up group from the list x control', () => {
    mountGroup('list-dismiss-turn');
    expect(chipTexts()).toEqual(['Compare costs', 'Open diff']);
    const dismiss = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-dismiss]',
    );
    expect(dismiss).not.toBeNull();
    act(() => dismiss!.click());
    expect(chips()).toHaveLength(0);
    expect(followupGroup(connectionState.sessionId)).toBeUndefined();
  });
});
