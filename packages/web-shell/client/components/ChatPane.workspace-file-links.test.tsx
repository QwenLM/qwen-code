// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../customization';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { DAEMON_APPROVAL_MODES } from '../test/sidebarHarness';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

const WORKSPACE_CWD = '/workspace/demo';
const WORKTREE_PATH = `${WORKSPACE_CWD}/.qwen/worktrees/eager-leaf-620e74`;
const WORKTREE_REL =
  '.qwen/worktrees/eager-leaf-620e74/.qwen/e2e-tests/s1-preview-35849/desktop-history.png';
const WORKSPACE_REL = '.qwen/e2e-tests/s1-preview-35849/desktop-history.png';
const TEST_MARKDOWN =
  '| 场景 | 桌面端 |\n|---|---|\n| 正常浏览 | [查看截图](.qwen/e2e-tests/s1-preview-35849/desktop-history.png) |';

const WORKTREE_SUMMARY: DaemonSessionSummary = {
  sessionId: 'pane-links-1',
  workspaceCwd: WORKSPACE_CWD,
  worktree: {
    slug: 'eager-leaf-620e74',
    path: WORKTREE_PATH,
    branch: 'HEAD',
  },
};

let connectionState: {
  sessionId?: string;
  workspaceCwd?: string;
  capabilities?: DaemonCapabilities;
  status: string;
  sessionContext?: { kind: string };
};

const clientMock = {
  workspaceByCwd: vi.fn(() => ({
    workspaceSettings: vi.fn(async () => ({ v: 1, settings: [] })),
  })),
  sessionStatus: vi.fn(),
};
const stat = vi.fn(async (_path: string) => ({ type: 'file' }));
const daemonActions = {
  getContext: vi.fn(),
  refreshModels: vi.fn().mockResolvedValue(undefined),
  loadSession: vi.fn(async () => {}),
  sendPrompt: vi.fn(async () => ({})),
  submitPermission: vi.fn(async () => true),
  respondToPermission: vi.fn(async () => true),
  cancel: vi.fn(async () => {}),
  setApprovalMode: vi.fn(async (mode: string) => ({ mode })),
  setModel: vi.fn(async () => ({})),
  setReasoningEffort: vi.fn(async () => {}),
  setWorkflowMode: vi.fn(async () => {}),
  loadArtifacts: vi.fn(async () => ({ artifacts: [] })),
  addArtifact: vi.fn(async () => ({})),
  getTasks: vi.fn(),
  getWorkflowTasks: vi.fn(),
  getGoal: vi.fn(),
  controlGoal: vi.fn(),
  readAttachment: vi.fn(),
  getContextUsage: vi.fn(),
  bindSessionPr: vi.fn(async () => ({ sessionId: 'pane-links-1', prs: [] })),
};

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
  useWorkspaceActions: () => ({
    stat,
    getSubscriptionConfig: vi.fn().mockResolvedValue({ enabled: false }),
    loadProviders: vi.fn().mockResolvedValue({ current: null }),
    signOutSubscription: vi.fn().mockResolvedValue(undefined),
  }),
  useWorkspace: () => ({
    baseUrl: 'https://pane.example/daemon/proxy',
    capabilities: connectionState.capabilities,
    client: clientMock,
    status: connectionState.status,
    workspaceCwd: WORKSPACE_CWD,
  }),
  useWorkspaceEventSignals: () => ({ artifactsVersion: 0 }),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => true }),
  }),
}));

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => ({
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    sessionCreated: vi.fn(),
    promptAdmitted: vi.fn(),
    promptAdmissionUncertain: vi.fn(),
    renamed: vi.fn(),
    turnCompleted: vi.fn(),
  }),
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
  useMessages: () => [],
  useMessagesFromBlocks: () => [],
}));

vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({ blocks: [] }),
}));

vi.mock('../adapters/transcriptAdapter', () => ({
  extractPendingPermission: () => undefined,
}));

vi.mock('./TranscriptViewport', async () => {
  const { Markdown } = await import('./messages/Markdown');
  return {
    TranscriptViewport: forwardRef(function StubViewport(_props, ref) {
      useImperativeHandle(ref, () => ({ scrollToBottom: vi.fn() }));
      return <Markdown content={TEST_MARKDOWN} />;
    }),
  };
});

vi.mock('./ChatEditor', () => ({
  ChatEditor: forwardRef(function StubEditor(_props, ref) {
    useImperativeHandle(ref, () => ({
      insertText: vi.fn(),
      focus: vi.fn(),
    }));
    return <div data-testid="stub-editor" />;
  }),
}));

vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

const { ChatPane } = await import('./ChatPane');
const EMPTY_CUSTOMIZATION: WebShellCustomization = {};

describe('ChatPane workspace file links', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    connectionState = {
      sessionId: 'pane-links-1',
      workspaceCwd: WORKSPACE_CWD,
      status: 'connected',
      capabilities: {
        features: ['workspace_qualified_rest_core'],
        workspaceCwd: WORKSPACE_CWD,
        workspaces: [
          { id: 'w-p', cwd: WORKSPACE_CWD, primary: true, trusted: true },
        ],
      },
    };
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    portalRoot?.remove();
    container = null;
    portalRoot = null;
  });

  const renderPane = (opts: {
    sessionSummary?: DaemonSessionSummary;
    sessionWorktreePath?: string;
    readOnly?: boolean;
    onRightPanelOpen?: ReturnType<typeof vi.fn>;
  }) => {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    root = createRoot(container);
    act(() => {
      root!.render(
        <WebShellCustomizationProvider value={EMPTY_CUSTOMIZATION}>
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <ChatPane
                title="Worktree file links"
                workspaceCwd={WORKSPACE_CWD}
                sessionSummary={opts.sessionSummary}
                sessionWorktreePath={opts.sessionWorktreePath}
                readOnly={opts.readOnly}
                onRightPanelOpen={opts.onRightPanelOpen}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>
        </WebShellCustomizationProvider>,
      );
    });
  };

  const clickTableScreenshotLink = () => {
    const link = container!.querySelector<HTMLAnchorElement>(
      'table a[role="button"]',
    );
    expect(link).not.toBeNull();
    act(() => {
      link!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
  };

  it('resolves worktree-relative links from sessionSummary through onRightPanelOpen', async () => {
    const onRightPanelOpen = vi.fn();
    renderPane({ sessionSummary: WORKTREE_SUMMARY, onRightPanelOpen });

    clickTableScreenshotLink();
    await vi.waitFor(() => expect(onRightPanelOpen).toHaveBeenCalledTimes(1));

    expect(onRightPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'attachment',
        title: 'desktop-history.png',
        workspacePath: WORKTREE_REL,
        workspaceCwd: WORKSPACE_CWD,
        sourceSessionId: 'pane-links-1',
      }),
    );
  });

  it('uses sessionWorktreePath fallback when no sessionSummary is available', async () => {
    const onRightPanelOpen = vi.fn();
    renderPane({
      sessionWorktreePath: WORKTREE_PATH,
      onRightPanelOpen,
    });

    clickTableScreenshotLink();
    await vi.waitFor(() => expect(onRightPanelOpen).toHaveBeenCalledTimes(1));

    expect(onRightPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'attachment',
        workspacePath: WORKTREE_REL,
        workspaceCwd: WORKSPACE_CWD,
        sourceSessionId: 'pane-links-1',
      }),
    );
  });

  it('uses the displayed session checkout in a local read-only panel', async () => {
    const onRightPanelOpen = vi.fn();
    const pending = Promise.withResolvers<DaemonSessionSummary>();
    clientMock.sessionStatus.mockReturnValueOnce(pending.promise);
    renderPane({ readOnly: true, onRightPanelOpen });
    expect(container!.querySelector('table a[role="button"]')).toBeNull();
    expect(clientMock.sessionStatus).toHaveBeenCalledWith('pane-links-1');
    await act(async () => pending.resolve(WORKTREE_SUMMARY));
    clickTableScreenshotLink();
    await vi.waitFor(() =>
      expect(onRightPanelOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath: WORKTREE_REL,
          workspaceFileChecked: true,
        }),
      ),
    );
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it('leaves remote panels without a local preview target inert', () => {
    renderPane({ readOnly: true });
    expect(container!.querySelector('table a[role="button"]')).toBeNull();
    expect(clientMock.sessionStatus).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
  });

  it.each([{ sessionId: 'another-session' }, { workspaceCwd: '/other' }])(
    'ignores a status response from a different owner %j',
    async (mismatch) => {
      const pending = Promise.withResolvers<DaemonSessionSummary>();
      clientMock.sessionStatus.mockReturnValueOnce(pending.promise);
      renderPane({ readOnly: true, onRightPanelOpen: vi.fn() });
      await act(async () =>
        pending.resolve({ ...WORKTREE_SUMMARY, ...mismatch }),
      );
      expect(container!.querySelector('table a[role="button"]')).toBeNull();
      expect(stat).not.toHaveBeenCalled();
    },
  );

  it('falls back to the workspace-root candidate without worktree context', async () => {
    const onRightPanelOpen = vi.fn();
    renderPane({ onRightPanelOpen });

    clickTableScreenshotLink();
    await vi.waitFor(() => expect(onRightPanelOpen).toHaveBeenCalledTimes(1));

    expect(onRightPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'attachment',
        workspacePath: WORKSPACE_REL,
        workspaceCwd: WORKSPACE_CWD,
        sourceSessionId: 'pane-links-1',
      }),
    );
  });
});
