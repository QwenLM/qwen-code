// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  makeSidebarSession,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import type {
  DaemonSessionSummary,
  DaemonStatusReportIssue,
} from '@qwen-code/sdk/daemon';
import { getSessionIdentity } from '../overview/overview-model';
import {
  daemonIssueInboxKey,
  makeEventInboxId,
  writeInboxAckMap,
} from '../event-inbox/event-inbox-model';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';

const mocks = createSidebarMocks({
  connectionCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: ['session_organization'],
  },
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => 'idle',
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

mocks.useSessionCatalogQueries.mockReturnValue([]);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function sidebarElement(
  props: ComponentProps<typeof WebShellSidebar>,
  autofixContext?: AutofixPrContextValue,
) {
  const content = (
    <I18nProvider language="en">
      <WebShellSidebar {...props} />
    </I18nProvider>
  );
  return autofixContext ? (
    <AutofixPrContext.Provider value={autofixContext}>
      {content}
    </AutofixPrContext.Provider>
  ) : (
    content
  );
}

function mountSidebar(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
  options: { autofixContext?: AutofixPrContextValue } = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const props: ComponentProps<typeof WebShellSidebar> = {
    collapsed: false,
    layout: 'rail',
    activePage: 'home',
    onOpenHome: vi.fn(),
    onCollapsedChange: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenPlugins: vi.fn(),
    onOpenChannels: vi.fn(),
    onOpenDaemonStatus: vi.fn(),
    onOpenScheduledTasks: vi.fn(),
    onOpenWorkflows: vi.fn(),
    onOpenGoals: vi.fn(),
    onOpenSessions: vi.fn(),
    onOpenSplitView: vi.fn(),
    onNewSession: vi.fn(() => false),
    onLeaveCurrentStandaloneForDelete: async () => false,
    onLoadSession: vi.fn(),
    onError: vi.fn(),
    theme: 'dark',
    onThemeChange: vi.fn(),
    ...overrides,
  };
  const renderWith = (nextProps: ComponentProps<typeof WebShellSidebar>) => {
    act(() => {
      root.render(sidebarElement(nextProps, options.autofixContext));
    });
  };
  renderWith(props);
  mounted.push({ root, container });
  return {
    container,
    props,
    rerender: (next: Partial<ComponentProps<typeof WebShellSidebar>> = {}) =>
      renderWith({ ...props, ...next }),
  };
}

function makeAutofixContext(needsHumanCount: number): AutofixPrContextValue {
  return {
    watchIndex: new Map([['owner/repo#1', { needsHumanCount } as never]]),
    lists: new Map(),
    error: null,
    loaded: true,
    reload: vi.fn().mockResolvedValue(undefined),
    canStartInWorkspace: () => false,
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    startInSession: vi.fn().mockResolvedValue(undefined),
    openWatch: vi.fn().mockResolvedValue(undefined),
  };
}

function setSessions(sessions: DaemonSessionSummary[]) {
  mocks.active.sessions = sessions;
  mocks.active.data = sessions;
}

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  writeInboxAckMap({});
  window.localStorage.clear();
  mocks.active.sessions = [];
  mocks.active.data = [];
  mocks.connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['session_organization'],
  };
  mocks.workspace.capabilities = undefined;
  mocks.workspace.client.listStandaloneSessionsPage.mockResolvedValue({
    sessions: [],
  });
});

// The Recent list's standalone fetch resolves through a chain of microtasks.
// Mount and drain them inside a single async act so the reported summaries
// reach the badge without state updates escaping act(...).
async function mountStandaloneSidebar(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
) {
  mocks.connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['session_organization', 'workspace_qualified_rest_core'],
  };
  mocks.workspace.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['standalone_sessions_v1'],
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const props: ComponentProps<typeof WebShellSidebar> = {
    collapsed: false,
    layout: 'single',
    activePage: 'home',
    onOpenHome: vi.fn(),
    onCollapsedChange: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenPlugins: vi.fn(),
    onOpenChannels: vi.fn(),
    onOpenDaemonStatus: vi.fn(),
    onOpenScheduledTasks: vi.fn(),
    onOpenWorkflows: vi.fn(),
    onOpenGoals: vi.fn(),
    onOpenSessions: vi.fn(),
    onOpenSplitView: vi.fn(),
    onNewSession: vi.fn(() => false),
    onLoadSession: vi.fn(),
    onError: vi.fn(),
    theme: 'dark',
    onThemeChange: vi.fn(),
    primaryNav: { items: ['newTask', 'eventInbox'] },
    onOpenEventInbox: vi.fn(),
    onLoadStandaloneSession: vi.fn(),
    onStandaloneNotice: vi.fn(),
    ...overrides,
  };
  await act(async () => {
    root.render(sidebarElement(props));
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  });
  mounted.push({ root, container });
  return { container };
}

describe('WebShellSidebar Event Inbox attention badge', () => {
  it('shows the actionable count, dot overlay, and accessible label, and clears at zero', () => {
    setSessions([
      makeSidebarSession('blocked', { isWaitingForPermission: true }),
      makeSidebarSession('failed', {
        hasTurnError: true,
        updatedAt: '2026-12-17T10:00:00.000Z',
      }),
    ]);
    const onOpenEventInbox = vi.fn();
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox,
    });
    const rail = container.querySelector('[data-web-shell-navigation-rail]')!;
    expect(
      rail.querySelector('[data-event-inbox-attention-dot]'),
    ).not.toBeNull();
    const entry = rail.querySelector<HTMLButtonElement>(
      'button[aria-label^="Event Inbox"]',
    )!;
    expect(entry.getAttribute('aria-label')).toBe(
      'Event Inbox · 2 needing attention',
    );
    const expanded = mountSidebar({
      layout: 'single',
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox,
    });
    const expandedBadge = expanded.container.querySelector(
      '[data-event-inbox-attention-badge]',
    )!;
    expect(expandedBadge.textContent).toBe('2');
    const expandedEntry = expandedBadge.closest('button')!;
    expect(expandedEntry.textContent).toContain('Event Inbox');
    expect(expandedEntry.textContent).not.toContain('needing attention');
    expect(expandedEntry.getAttribute('aria-label')).toBe(
      'Event Inbox · 2 needing attention',
    );

    setSessions([]);
    const clean = mountSidebar({
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox,
    });
    expect(
      clean.container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
    const cleanExpanded = mountSidebar({
      layout: 'single',
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox,
    });
    expect(
      cleanExpanded.container.querySelector(
        '[data-event-inbox-attention-badge]',
      ),
    ).toBeNull();
    expect(
      clean.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox"]',
      ),
    ).not.toBeNull();
  });

  it('drops turn errors once they are acknowledged', () => {
    const failed = makeSidebarSession('failed', {
      hasTurnError: true,
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    setSessions([failed]);
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox: vi.fn(),
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).not.toBeNull();

    act(() => {
      writeInboxAckMap({
        [makeEventInboxId(
          getSessionIdentity({
            sessionId: failed.sessionId,
            workspaceCwd: failed.workspaceCwd,
          }),
          'turn_errored',
        )]: { fingerprint: `err:${failed.updatedAt}`, ackedAt: 1 },
      });
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
  });

  it('applies live-state blockers only to sessions in the loaded catalog', async () => {
    const { getSessionCatalogStore } = await import(
      '../../session-catalog/session-catalog-store'
    );
    setSessions([makeSidebarSession('known')]);
    const store = getSessionCatalogStore(mocks.workspace.client);
    const onOpenEventInbox = vi.fn();
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox,
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
    const liveRow = (sessionId: string) =>
      ({
        sessionId,
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      }) as never;
    act(() => {
      store.applyLiveState('/tmp/project', [liveRow('live-only')]);
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
    act(() => {
      store.applyLiveState('/tmp/project', [
        liveRow('known'),
        liveRow('live-only'),
      ]);
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).not.toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox · 1 needing attention"]',
      ),
    ).not.toBeNull();
    act(() => {
      store.applyLiveState('/tmp/project', []);
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
  });

  it('clears a stale catalog blocker when the live row reports the approval answered', async () => {
    const { getSessionCatalogStore } = await import(
      '../../session-catalog/session-catalog-store'
    );
    setSessions([
      makeSidebarSession('answered', { isWaitingForPermission: true }),
    ]);
    const store = getSessionCatalogStore(mocks.workspace.client);
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox: vi.fn(),
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).not.toBeNull();

    // The live row survives the approval and only flips its flag, so the
    // overlay must replace the catalog flag rather than OR it.
    act(() => {
      store.applyLiveState('/tmp/project', [
        {
          sessionId: 'answered',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        } as never,
      ]);
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox"]',
      ),
    ).not.toBeNull();
  });

  it('counts daemon issues and PR watches through the sidebar wiring', () => {
    setSessions([]);
    const daemonIssue: DaemonStatusReportIssue = {
      code: 'channel_restore_failed',
      severity: 'error',
      message: 'GitHub rate limit exceeded',
      section: 'channels',
    };
    const { container } = mountSidebar(
      {
        primaryNav: { items: ['newTask', 'eventInbox'] },
        onOpenEventInbox: vi.fn(),
        daemonIssueCount: 1,
        daemonIssues: [daemonIssue],
      },
      { autofixContext: makeAutofixContext(2) },
    );
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox · 3 needing attention"]',
      ),
    ).not.toBeNull();
  });

  it('does not rescan attention inputs on unrelated re-renders', async () => {
    const { getSessionCatalogStore } = await import(
      '../../session-catalog/session-catalog-store'
    );
    setSessions([
      makeSidebarSession('blocked', { isWaitingForPermission: true }),
    ]);
    const { container, rerender } = mountSidebar({
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox: vi.fn(),
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).not.toBeNull();
    const store = getSessionCatalogStore(mocks.workspace.client);
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    const peekSpy = vi.spyOn(store, 'peekWorkspaceSessions');
    try {
      rerender({ onOpenHome: vi.fn() });
      expect(peekSpy).not.toHaveBeenCalled();
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-event-inbox-attention-dot]'),
      ).not.toBeNull();
    } finally {
      getItemSpy.mockRestore();
      peekSpy.mockRestore();
    }
  });

  it('clears turn errors once acknowledged when localStorage rejects writes', () => {
    const failed = makeSidebarSession('failed', {
      hasTurnError: true,
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    setSessions([failed]);
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox: vi.fn(),
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).not.toBeNull();
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
    try {
      act(() => {
        writeInboxAckMap({
          [makeEventInboxId(
            getSessionIdentity({
              sessionId: failed.sessionId,
              workspaceCwd: failed.workspaceCwd,
            }),
            'turn_errored',
          )]: { fingerprint: `err:${failed.updatedAt}`, ackedAt: 1 },
        });
      });
      expect(
        container.querySelector('[data-event-inbox-attention-dot]'),
      ).toBeNull();
    } finally {
      setItemSpy.mockRestore();
      act(() => {
        writeInboxAckMap({});
      });
    }
  });

  it('drops daemon issues once the Event Inbox acknowledges them', () => {
    setSessions([]);
    const daemonIssue: DaemonStatusReportIssue = {
      code: 'channel_restore_failed',
      severity: 'error',
      message: 'GitHub rate limit exceeded',
      section: 'channels',
    };
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox: vi.fn(),
      daemonIssueCount: 1,
      daemonIssues: [daemonIssue],
    });
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox · 1 needing attention"]',
      ),
    ).not.toBeNull();
    const { id, fingerprint } = daemonIssueInboxKey(daemonIssue);
    act(() => {
      writeInboxAckMap({ [id]: { fingerprint, ackedAt: 1 } });
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
  });

  it('counts a standalone turn error reported by the Recent list and clears it on ack', async () => {
    setSessions([]);
    const standalone = makeSidebarSession('standalone-error', {
      // The wire summary carries a real working directory; the badge must
      // still key it on the inbox's empty-cwd `\0<sessionId>` identity.
      workspaceCwd: '/home/user/.qwen/standalone/standalone-error',
      sourceType: 'standalone',
      hasTurnError: true,
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    mocks.workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [standalone],
    });
    const { container } = await mountStandaloneSidebar();
    const badge = container.querySelector('[data-event-inbox-attention-badge]');
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe('1');
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox · 1 needing attention"]',
      ),
    ).not.toBeNull();

    act(() => {
      writeInboxAckMap({
        [makeEventInboxId('\0standalone-error', 'turn_errored')]: {
          fingerprint: `err:${standalone.updatedAt}`,
          ackedAt: 1,
        },
      });
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-event-inbox-attention-badge]'),
    ).toBeNull();
  });

  it('counts a standalone session waiting for permission', async () => {
    setSessions([]);
    mocks.workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        makeSidebarSession('standalone-blocked', {
          workspaceCwd: '/home/user/.qwen/standalone/standalone-blocked',
          sourceType: 'standalone',
          isWaitingForPermission: true,
        }),
      ],
    });
    const { container } = await mountStandaloneSidebar();
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox · 1 needing attention"]',
      ),
    ).not.toBeNull();
  });

  it('does not count a standalone session with no actionable signal', async () => {
    setSessions([]);
    mocks.workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        makeSidebarSession('standalone-idle', {
          workspaceCwd: '/home/user/.qwen/standalone/standalone-idle',
          sourceType: 'standalone',
        }),
      ],
    });
    const { container } = await mountStandaloneSidebar();
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-event-inbox-attention-badge]'),
    ).toBeNull();
  });

  it('preserves parentSessionId through attentionSession so failed sub-sessions clear only on sub_session_failed ack', () => {
    const child = makeSidebarSession('child-failed', {
      parentSessionId: 'parent-1',
      hasTurnError: true,
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    setSessions([child]);
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox: vi.fn(),
    });
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox · 1 needing attention"]',
      ),
    ).not.toBeNull();

    const identity = getSessionIdentity({
      sessionId: child.sessionId,
      workspaceCwd: child.workspaceCwd,
    });
    act(() => {
      writeInboxAckMap({
        [makeEventInboxId(identity, 'turn_errored')]: {
          fingerprint: `err:${child.updatedAt}`,
          ackedAt: 1,
        },
      });
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).not.toBeNull();

    act(() => {
      writeInboxAckMap({
        [makeEventInboxId(identity, 'sub_session_failed')]: {
          fingerprint: `err:${child.updatedAt}`,
          ackedAt: 2,
        },
      });
    });
    expect(
      container.querySelector('[data-event-inbox-attention-dot]'),
    ).toBeNull();
  });

  it('counts standalone permission and sub-session blockers via StandaloneRecents even without workspace_qualified_rest_core', async () => {
    setSessions([]);
    const parentBlocker = makeSidebarSession('sa-perm', {
      workspaceCwd: '/home/user/.qwen/standalone/sa-perm',
      sourceType: 'standalone',
      isWaitingForPermission: true,
    });
    const childError = makeSidebarSession('sa-child-err', {
      workspaceCwd: '/home/user/.qwen/standalone/sa-child-err',
      sourceType: 'standalone',
      parentSessionId: 'sa-perm',
      hasTurnError: true,
      updatedAt: '2026-12-17T11:00:00.000Z',
    });
    mocks.workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [parentBlocker, childError],
    });
    mocks.connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
    };
    mocks.workspace.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['standalone_sessions_v1'],
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const props: ComponentProps<typeof WebShellSidebar> = {
      collapsed: false,
      layout: 'single',
      activePage: 'home',
      onOpenHome: vi.fn(),
      onCollapsedChange: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenPlugins: vi.fn(),
      onOpenChannels: vi.fn(),
      onOpenDaemonStatus: vi.fn(),
      onOpenScheduledTasks: vi.fn(),
      onOpenWorkflows: vi.fn(),
      onOpenGoals: vi.fn(),
      onOpenSessions: vi.fn(),
      onOpenSplitView: vi.fn(),
      onNewSession: vi.fn(() => false),
      onLoadSession: vi.fn(),
      onError: vi.fn(),
      theme: 'dark',
      onThemeChange: vi.fn(),
      primaryNav: { items: ['newTask', 'eventInbox'] },
      onOpenEventInbox: vi.fn(),
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    };
    await act(async () => {
      root.render(sidebarElement(props));
      for (let i = 0; i < 30; i += 1) await Promise.resolve();
    });
    mounted.push({ root, container });

    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox · 2 needing attention"]',
      ),
    ).not.toBeNull();

    act(() => {
      writeInboxAckMap({
        [makeEventInboxId('\0sa-child-err', 'sub_session_failed')]: {
          fingerprint: `err:${childError.updatedAt}`,
          ackedAt: 1,
        },
      });
    });
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Event Inbox · 1 needing attention"]',
      ),
    ).not.toBeNull();
  });

  it('adds grouped awaiting scheduler decisions across pages to manual attention and falls back when off', async () => {
    const manualBlocker = makeSidebarSession('manual-perm', {
      isWaitingForPermission: true,
    });
    setSessions([manualBlocker]);
    const prevCaps = mocks.connection.capabilities;
    const prevWsCaps = mocks.workspace.capabilities;
    const client = mocks.workspace.client as Record<string, unknown>;
    const prevStatus = client['getInboxAgentStatus'];
    const prevList = client['listInboxCases'];
    mocks.connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
      workspaces: [
        { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
        { id: 'beta', cwd: '/repo/beta', primary: false, trusted: true },
      ],
    };
    mocks.workspace.capabilities = mocks.connection.capabilities;
    const baseCase = (
      id: string,
      workspaceId: string,
      correlationKey: string,
      revision = 3,
    ) => ({
      id,
      workspaceId,
      correlationKey,
      eventRefs: [{ id: `e-${id}`, version: 'v1' }],
      policyIds: ['triage'],
      state: 'awaiting_user',
      title: `Case ${id}`,
      summary: 'Needs review',
      revision,
      attempts: 0,
      createdAt: 1000,
      updatedAt: 2000,
    });
    const getInboxAgentStatus = vi
      .fn()
      .mockResolvedValueOnce({ mode: 'assist' })
      .mockResolvedValueOnce({ mode: 'off' });
    const listInboxCases = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          baseCase('c0', 'alpha', 'pr:1', 3),
          baseCase('c1', 'alpha', 'pr:1', 3),
          baseCase('c2', 'beta', 'pr:1', 3),
        ],
        nextCursor: 'p2',
      })
      .mockResolvedValueOnce({
        items: [baseCase('c0', 'alpha', 'pr:1', 2)],
      });
    client['getInboxAgentStatus'] = getInboxAgentStatus;
    client['listInboxCases'] = listInboxCases;
    try {
      const { container, rerender } = mountSidebar({
        primaryNav: { items: ['newTask', 'eventInbox'] },
        onOpenEventInbox: vi.fn(),
      });
      await act(async () => {
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      });
      // 2 decision groups (alpha:pr:1 + beta:pr:1, with stale c0 r2 deduped) + 1 manual permission = 3
      expect(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Event Inbox · 3 needing attention"]',
        ),
      ).not.toBeNull();

      // Disable and re-enable navigation when mode is off: falls back to manual-only count (1).
      rerender({ primaryNav: { items: ['newTask'] } });
      rerender({ primaryNav: { items: ['newTask', 'eventInbox'] } });
      await act(async () => {
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      });
      expect(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Event Inbox · 1 needing attention"]',
        ),
      ).not.toBeNull();
    } finally {
      mocks.connection.capabilities = prevCaps;
      mocks.workspace.capabilities = prevWsCaps;
      client['getInboxAgentStatus'] = prevStatus;
      client['listInboxCases'] = prevList;
    }
  });
});
