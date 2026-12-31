// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebShellLanguage } from '../../i18n';
import sidebarStyles from './WebShellSidebar.module.css';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({ connection: { capabilities: undefined } });
const {
  connection,
  workspace,
  active,
  pinned,
  archived,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;
const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useStreamingState: () => 'idle',
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => sessionCatalogController,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [],
};

const retryStatus = {
  attempt: 3,
  maxRetries: 10,
  delayMs: 60_000,
  retryAt: 1_800_000_000_000,
  statusCode: 503,
};

let root: Root;
let container: HTMLDivElement;

function renderSidebar(language: WebShellLanguage = 'en') {
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellSidebar
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenWorkflows={() => {}}
          onOpenGoals={() => {}}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onLeaveCurrentStandaloneForDelete={async () => false}
          onNewSession={() => false}
          onLoadSession={loadSession}
          onError={() => {}}
        />
      </I18nProvider>,
    );
  });
}

function rowByTitle(title: string): HTMLElement {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
  ).find((row) => row.textContent?.includes(title))!;
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.status = 'connected';
  connection.loadingTranscript = false;
  connection.error = undefined;
  connection.sessionId = null;
  connection.sessionContext = undefined;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = capabilities;
  workspace.capabilities = capabilities;
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  active.sessions = [
    makeSession('retrying-session', {
      displayName: 'Retry backlog',
      hasActivePrompt: true,
      retryStatus,
    }),
    makeSession('running-session', {
      displayName: 'Normal turn',
      hasActivePrompt: true,
    }),
  ];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
  window.localStorage.clear();
  vi.useRealTimers();
});

describe('WebShellSidebar retrying status dot', () => {
  it('reuses the single status dot in amber with an accessible retry label', async () => {
    renderSidebar();
    await flushSidebar();

    const retryingRow = rowByTitle('Retry backlog');
    const dot = retryingRow.querySelector<HTMLElement>(
      '[data-web-shell-session-retrying]',
    );
    expect(dot).not.toBeNull();
    expect(dot!.dataset.status).toBe('retrying');
    expect(
      dot!.classList.contains(sidebarStyles.sessionStatusDotRetrying),
    ).toBe(true);
    expect(dot!.getAttribute('aria-label')).toBe('Retrying (3/10 · 503)');
    expect(dot!.getAttribute('title')).toBe('Retrying (3/10 · 503)');
    expect(
      retryingRow.querySelector('[data-web-shell-session-running]'),
    ).toBeNull();
    const slot = retryingRow.querySelector('[class*="sessionStatusSlot"]');
    expect(slot?.textContent).toBe('');

    const runningRow = rowByTitle('Normal turn');
    const runningDot = runningRow.querySelector<HTMLElement>(
      '[data-web-shell-session-running]',
    );
    expect(runningDot).not.toBeNull();
    expect(
      runningDot!.classList.contains(sidebarStyles.sessionStatusDotRunning),
    ).toBe(true);
    expect(
      runningRow.querySelector('[data-web-shell-session-retrying]'),
    ).toBeNull();
  });

  it('renders the localized retry label in Chinese', async () => {
    renderSidebar('zh-CN');
    await flushSidebar();
    const dot = rowByTitle('Retry backlog').querySelector<HTMLElement>(
      '[data-web-shell-session-retrying]',
    );
    expect(dot?.getAttribute('title')).toBe('重试中 (3/10 · 503)');
    expect(dot?.getAttribute('aria-label')).toBe('重试中 (3/10 · 503)');
  });

  it('shows the compact retry status and amber dot in the details tooltip', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tooltipRoot = createRoot(host);
    try {
      act(() =>
        tooltipRoot.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'retrying-session',
                workspaceCwd: '/tmp/project',
                hasActivePrompt: true,
                retryStatus,
              }}
              label="Retry backlog"
              time=""
              completedUnread={false}
            >
              <button type="button">Retry backlog</button>
            </SessionDetailsTooltip>
            ,
          </I18nProvider>,
        ),
      );
      const trigger = host.querySelector('button')!;
      await act(async () => {
        trigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain('Retrying (3/10 · 503)');
      const dot = details?.querySelector('[class*="sessionDetailsStatusDot"]');
      expect(
        dot?.querySelector(
          `[class*="${sidebarStyles.sessionStatusDotRetrying}"]`,
        ),
      ).not.toBeNull();
    } finally {
      act(() => tooltipRoot.unmount());
    }
  });
});
