// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../customization';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { DAEMON_APPROVAL_MODES } from '../test/sidebarHarness';
import { SESSION_PR_ACTIONS_FEATURE } from './sidebar/session-pr-actions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

const catalogController = vi.hoisted(() => ({
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  sessionCreated: vi.fn(),
  promptAdmitted: vi.fn(),
  promptAdmissionUncertain: vi.fn(),
  renamed: vi.fn(),
  turnCompleted: vi.fn(),
}));

let connectionState: {
  sessionId?: string;
  capabilities?: DaemonCapabilities;
  status: string;
  sessionContext?: { kind: string };
};

const updatePrimary = vi.fn(async () => ({
  updated: true,
  message: 'Updating primary.',
}));
const updateSecondary = vi.fn(async () => ({
  updated: true,
  message: 'Updating secondary.',
}));
const workspaceByCwd = vi.fn((cwd: string) => ({
  workspaceSettings: vi.fn(async () => ({ v: 1, settings: [] })),
  workspaceGitHubResolvePullRequest: vi.fn(async () => ({
    v: 1,
    workspaceCwd: cwd,
    status: 'error',
    reason: 'failed',
  })),
  updateSessionMetadata: vi.fn(async () => ({
    sessionId: 'pane-pr-1',
    prs: [],
  })),
  refreshSessionPr: vi.fn(async () => ({
    number: 77,
    url: 'https://github.com/o/r/pull/77',
    state: 'open' as const,
  })),
  updateSessionPrBranch:
    cwd === '/work/second' ? updateSecondary : updatePrimary,
  listSessionPrBlockingReviews: vi.fn(async () => ({
    state: 'open' as const,
    reviews: [],
  })),
  dismissSessionPrReview: vi.fn(async () => ({
    dismissed: true,
    reviewId: '1',
  })),
}));
const workspaceClient = { workspaceByCwd, sessionStatus: vi.fn() };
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
  bindSessionPr: vi.fn(async () => ({ sessionId: 'pane-pr-1', prs: [] })),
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
    getSubscriptionConfig: vi.fn().mockResolvedValue({ enabled: false }),
    loadProviders: vi.fn().mockResolvedValue({ current: null }),
    signOutSubscription: vi.fn().mockResolvedValue(undefined),
  }),
  useWorkspace: () => ({
    baseUrl: 'https://pane.example/daemon/proxy',
    capabilities: connectionState.capabilities,
    client: workspaceClient,
    status: connectionState.status,
    workspaceCwd: '/primary',
  }),
  useWorkspaceEventSignals: () => ({ artifactsVersion: 0 }),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => true }),
  }),
}));

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => catalogController,
  useDaemonSessionActivityBridge: () => ({
    hasActivePrompt: false,
    activeWorkState: 'idle',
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
  useMessages: () => [],
  useMessagesFromBlocks: () => [],
}));

vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({ blocks: [] }),
}));

vi.mock('../adapters/transcriptAdapter', () => ({
  extractPendingPermission: () => undefined,
}));

vi.mock('./TranscriptViewport', () => ({
  TranscriptViewport: forwardRef(function StubViewport(_props, ref) {
    useImperativeHandle(ref, () => ({ scrollToBottom: vi.fn() }));
    return <div data-testid="stub-viewport" />;
  }),
}));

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

describe('ChatPane PR actions workspace routing and gating', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    connectionState = {
      sessionId: 'pane-pr-1',
      status: 'connected',
      capabilities: {
        features: ['workspace_qualified_rest_core', SESSION_PR_ACTIONS_FEATURE],
        workspaceCwd: '/primary',
        workspaces: [
          { id: 'w-p', cwd: '/primary', primary: true, trusted: true },
          { id: 'w-s', cwd: '/work/second', primary: false, trusted: true },
          { id: 'w-u', cwd: '/work/untrusted', primary: false, trusted: false },
        ],
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    portalRoot?.remove();
    container = null;
    portalRoot = null;
  });

  it('routes secondary-workspace PR actions through the secondary cwd and withholds them for untrusted, standalone, and legacy daemons', async () => {
    vi.useFakeTimers();
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    root = createRoot(container);

    const prUrl = 'https://github.com/o/r/pull/77';
    const prSummary = {
      sessionId: 'pane-pr-1',
      workspaceCwd: '/work/second',
      createdAt: '2026-12-14T00:00:00Z',
      prs: [
        {
          number: 77,
          url: prUrl,
          state: 'open' as const,
          activity: {
            observedAt: '2026-12-14T01:00:00Z',
            headSha: 'a'.repeat(40),
            mergeable: 'mergeable' as const,
            mergeStateStatus: 'behind' as const,
          },
        },
      ],
    };

    const renderPane = (
      overrides: {
        workspaceCwd?: string;
        sessionWorkspaceCwd?: string;
        readOnly?: boolean;
      } = {},
    ) => {
      act(() => {
        root!.render(
          <WebShellCustomizationProvider value={EMPTY_CUSTOMIZATION}>
            <I18nProvider language="en">
              <WebShellPortalRootContext.Provider value={portalRoot}>
                <ChatPane
                  title="Header PR Actions"
                  workspaceCwd={overrides.workspaceCwd ?? '/work/second'}
                  readOnly={overrides.readOnly}
                  sessionSummary={{
                    ...prSummary,
                    workspaceCwd:
                      overrides.sessionWorkspaceCwd ?? '/work/second',
                  }}
                />
              </WebShellPortalRootContext.Provider>
            </I18nProvider>
          </WebShellCustomizationProvider>,
        );
      });
    };

    const openHeaderDetails = () => {
      const anchor = container!.querySelector<HTMLElement>(
        '[data-slot="popover-anchor"]',
      )!;
      act(() => {
        anchor.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
      });
    };

    renderPane();
    openHeaderDetails();

    const trigger = portalRoot.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-actions-trigger="${prUrl}"]`,
    )!;
    expect(trigger).not.toBeNull();
    act(() => {
      trigger.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'mouse',
        }),
      );
      trigger.click();
    });
    const updateItem = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-pr-menu-update-branch]',
    )!;
    expect(updateItem).not.toBeNull();
    await act(async () => {
      updateItem.click();
      await Promise.resolve();
    });

    expect(workspaceByCwd).toHaveBeenCalledWith('/work/second');
    expect(updateSecondary).toHaveBeenCalledWith('pane-pr-1', 77, {
      expectedHeadSha: 'a'.repeat(40),
    });
    expect(updatePrimary).not.toHaveBeenCalled();
    expect(catalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/work/second',
    );

    // Untrusted workspace withholds PR actions.
    renderPane({
      workspaceCwd: '/work/untrusted',
      sessionWorkspaceCwd: '/work/untrusted',
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-pr-actions-trigger]'),
    ).toBeNull();

    // Standalone session withholds PR actions.
    connectionState.sessionContext = { kind: 'standalone' };
    renderPane();
    expect(
      portalRoot.querySelector('[data-web-shell-session-pr-actions-trigger]'),
    ).toBeNull();

    // Missing session_pr_actions capability withholds PR actions.
    connectionState.sessionContext = undefined;
    connectionState.capabilities = {
      ...connectionState.capabilities!,
      features: ['workspace_qualified_rest_core'],
    };
    renderPane();
    expect(
      portalRoot.querySelector('[data-web-shell-session-pr-actions-trigger]'),
    ).toBeNull();
  });
});
