/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DAEMON_APPROVAL_MODES } from '../test/sidebarHarness';
import { buildComposerPrompt } from '../utils/composerTag';
import { I18nProvider } from '../i18n';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let streamingStateValue = 'idle';
let blocksState: any[] = [];
let messagesState: any[] = [];
let latestChatEditorProps: any;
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
const subscriptionActions = {
  getSubscriptionConfig: vi.fn(async () => ({ enabled: false })),
  loadProviders: vi.fn(async () => ({ current: null })),
  signOutSubscription: vi.fn(async () => undefined),
};
const ownerGuard = { capture: vi.fn(() => ({ isCurrent: () => true })) };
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
    baseUrl: 'https://pane.example',
    capabilities: connectionState.capabilities,
    client: { sessionStatus: vi.fn(async () => ({})) },
    status: connectionState.status,
    workspaceCwd: '/w',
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
  useDaemonActivePromptBridge: () => false,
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
    _props: any,
    ref: any,
  ) {
    useImperativeHandle(ref, () => ({ scrollToBottom: vi.fn() }));
    return <div />;
  }),
}));
vi.mock('./StreamingStatus', () => ({ StreamingStatus: () => null }));
vi.mock('./ChatEditor', () => ({
  ChatEditor: forwardRef(function MockChatEditor(props: any, ref: any) {
    latestChatEditorProps = props;
    useImperativeHandle(ref, () => ({ insertText: vi.fn(), focus: vi.fn() }));
    return <div data-web-shell-composer />;
  }),
}));
vi.mock('./QueuedPromptDisplay', () => ({ QueuedPromptDisplay: () => null }));
vi.mock('./messages/ToolApproval', () => ({ ToolApproval: () => null }));
vi.mock('./messages/AskUserQuestion', () => ({ AskUserQuestion: () => null }));
const { ChatPane } = await import('./ChatPane');
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  connectionState = {
    status: 'connected',
    sessionId: 'sess-1',
    displayName: 'Pane',
    workspaceCwd: '/w',
    loadingTranscript: false,
    catchingUp: false,
    goalState: { v: 2, activity: 'idle', goal: null },
    capabilities: { features: [] },
  };
  blocksState = [];
  messagesState = [];
  streamingStateValue = 'idle';
  daemonActions.sendPrompt.mockClear();
  latestChatEditorProps = undefined;
});
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderPane(extra: Record<string, unknown> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <ChatPane sessionId="sess-1" workspaceCwd="/w" {...extra} />
      </I18nProvider>,
    );
  });
}
async function submit(text: string, metadata?: Record<string, unknown>) {
  let accepted: boolean | void;
  const commit = vi.fn();
  await act(async () => {
    accepted = latestChatEditorProps.onSubmit(
      text,
      undefined,
      undefined,
      commit,
      metadata,
    );
    await Promise.resolve();
  });
  return { accepted: accepted!, commit };
}

describe('ChatPane /send managed:', () => {
  it('repro: without a host callback a Managed /send must not reach the model', async () => {
    renderPane();
    const r = await submit('/send --workspace managed:docs secret prompt');
    expect(r.accepted).toBe(false);
    expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
    expect(r.commit).not.toHaveBeenCalled();
  });

  it.each([
    '/SEND --workspace managed:docs secret',
    '/send --workspace "managed:docs secret',
    '/send --workspace local --workspace managed:docs secret',
    '/send --session-id= --workspace managed:docs secret',
    '/send --session-id\n--workspace managed:docs secret',
    '/send --session-id\nfoo --workspace managed:docs run',
    '/send --workspace\n"managed:docs" run',
  ])(
    'reserves malformed managed drafts even without a host callback: %s',
    async (draft) => {
      renderPane();
      const r = await submit(draft);
      expect(r.accepted).toBe(false);
      expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it('refuses a tagged Managed draft using real top-tag serialization', async () => {
    const draft = '/send --workspace managed:docs tagged pane must stay';
    const tag = { id: 'g1', serialized: '<generated-ui-context />' };
    const serialized = buildComposerPrompt(draft, [tag]);
    renderPane();
    const r = await submit(serialized, { draftText: draft, draftTags: [tag] });
    expect(r.accepted).toBe(false);
    expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
    expect(r.commit).not.toHaveBeenCalled();
  });

  it('refuses a Managed /send while streaming without sending or queueing', async () => {
    streamingStateValue = 'streaming';
    renderPane();
    const r = await submit('/send --workspace managed:docs do work');
    expect(r.accepted).toBe(false);
    expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
    expect(r.commit).not.toHaveBeenCalled();
  });

  it('refuses Managed /send with attachments without sending or committing', async () => {
    renderPane();
    await act(async () => {
      latestChatEditorProps.onSubmit(
        '/send --workspace managed:docs look',
        undefined,
        [{ path: '/tmp/a.txt', content: 'x', type: 'text/plain' }],
      );
    });
    expect(daemonActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('still sends ordinary prompts to the model', async () => {
    renderPane();
    await submit('ordinary model question');
    expect(daemonActions.sendPrompt).toHaveBeenCalledOnce();
  });
});
