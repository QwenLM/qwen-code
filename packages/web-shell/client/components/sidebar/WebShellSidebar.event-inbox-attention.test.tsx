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
});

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
});
