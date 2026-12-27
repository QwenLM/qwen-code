// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// eslint-disable-next-line import/no-extraneous-dependencies
import { render } from '@testing-library/react';
import { StrictMode } from 'react';
import { vi } from 'vitest';
import type {
  DaemonClient,
  DaemonInboxAgentState,
  DaemonInboxAnalysis,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { InboxAskDrawer, type InboxAskDrawerProps } from './InboxAskDrawer';
import type { InboxAskTarget } from './inbox-ask-context';

export const T0 = 1_700_000_000_000;

export const TARGET_WITH_SELECTION: InboxAskTarget = {
  view: 'Needs my decision',
  filter: 'PR',
  workspaceId: 'ws-alpha',
  visibleCount: 3,
  selected: {
    kind: 'case',
    id: 'case-7',
    title: 'Fix PR #7 CI',
    summary: 'Lint failed on worker',
    state: 'awaiting_user',
    workspaceId: 'ws-alpha',
    sessionId: 'sess-7',
    eventIds: ['evt-1'],
  },
};

export const TRUSTED_WORKSPACES: DaemonWorkspaceCapability[] = [
  { id: 'ws-alpha', cwd: '/repo/alpha', primary: true, trusted: true },
  { id: 'ws-beta', cwd: '/repo/beta', primary: false, trusted: false },
];

export function makeClient(overrides: Record<string, unknown> = {}) {
  const getSessionTranscriptPage = vi.fn().mockResolvedValue({
    events: [
      {
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Readonly session transcript body' },
        },
      },
    ],
    hasMore: false,
  });
  return {
    analyzeInbox: vi.fn(),
    executeInboxActions: vi.fn(),
    undoInboxAction: vi.fn(),
    decideInboxCase: vi.fn(),
    updateInboxAgentSettings: vi.fn(),
    setInboxAutopilot: vi.fn(),
    workspaceById: vi.fn(() => ({ getSessionTranscriptPage })),
    getSessionTranscriptPage,
    ...overrides,
  };
}

export function makeInitial(
  overrides: Partial<DaemonInboxAgentState> = {},
): DaemonInboxAgentState {
  return {
    models: [
      { id: 'model-a', label: 'Model A' },
      { id: 'model-b', label: 'Model B' },
    ],
    messages: [],
    defaultModelId: 'model-b',
    ...overrides,
  };
}

export function makeAnalysis(
  overrides: Partial<DaemonInboxAnalysis> = {},
): DaemonInboxAnalysis {
  return {
    answer:
      'Focus on PR #7 first.\n<script>alert("xss")</script> [click](https://example.invalid)',
    events: [
      {
        id: 'evt-1',
        version: 'v1',
        kind: 'permission_requested',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-7',
        summary: 'PR #7 waiting for shell approval',
        occurredAt: T0,
      },
      {
        id: 'evt-2',
        version: 'v1',
        kind: 'pr_attention',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-8',
        summary: 'PR #8 CI still running',
        occurredAt: T0 + 1000,
      },
      {
        id: 'evt-3',
        version: 'v1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-9',
        summary: 'PR #9 merged and idle',
        occurredAt: T0 + 2000,
      },
    ],
    groups: [
      {
        title: 'Merged PRs',
        reason: 'Can be archived later',
        disposition: 'info',
        eventIds: ['evt-3', 'evt-hallucinated'],
      },
      {
        title: 'Blocking approvals',
        reason: 'Needs human review now',
        disposition: 'human',
        eventIds: ['evt-1', 'evt-1'],
      },
      {
        title: 'In-flight checks',
        reason: 'Keep an eye on CI',
        disposition: 'watch',
        eventIds: ['evt-2'],
      },
    ],
    stats: {
      totalEvents: 12,
      clusteredCount: 3,
      autoCleanCandidates: 1,
      suppressedActiveCount: 2,
    },
    actions: [
      {
        actionId: 'act-archive',
        kind: 'archive_session',
        risk: 'low',
        title: 'Archive PR #9 session',
        reason: 'PR #9 is already merged',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-9',
        eventId: 'evt-3',
        eventVersion: 'v1',
        executable: true,
      },
      {
        actionId: 'act-escalate',
        kind: 'escalate_human',
        risk: 'high',
        title: 'Review shell command',
        reason: 'Requires human decision',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-7',
        eventId: 'evt-1',
        eventVersion: 'v1',
        executable: false,
      },
    ],
    ...overrides,
  };
}

export function renderDrawer(
  props: Partial<InboxAskDrawerProps> = {},
  options: {
    language?: WebShellLanguage;
    portalRoot?: HTMLElement | null;
    strict?: boolean;
  } = {},
) {
  const client = (props.client ?? makeClient()) as ReturnType<
    typeof makeClient
  >;
  const onClose = (props.onClose ?? vi.fn()) as ReturnType<typeof vi.fn>;
  const initial = props.initial ?? makeInitial();
  const language = options.language ?? 'en';

  const buildTree = (nextProps: Partial<InboxAskDrawerProps> = {}) => {
    const merged: InboxAskDrawerProps = {
      open: true,
      onClose,
      client: client as unknown as DaemonClient,
      initial,
      narrow: false,
      ...props,
      ...nextProps,
    };
    const content = (
      <I18nProvider language={language}>
        <InboxAskDrawer {...merged} />
      </I18nProvider>
    );
    const wrapped =
      options.portalRoot !== undefined ? (
        <WebShellPortalRootContext.Provider value={options.portalRoot}>
          {content}
        </WebShellPortalRootContext.Provider>
      ) : (
        content
      );
    return options.strict ? <StrictMode>{wrapped}</StrictMode> : wrapped;
  };

  const view = render(buildTree());
  return {
    ...view,
    client,
    onClose,
    rerenderDrawer: (nextProps: Partial<InboxAskDrawerProps>) =>
      view.rerender(buildTree(nextProps)),
  };
}
