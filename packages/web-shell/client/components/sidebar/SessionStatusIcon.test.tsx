// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../../i18n';
import { formatRetryShortLabel } from './retry-status-label';
import {
  resolveSidebarSessionStatus,
  SessionStatusIcon,
  type SidebarSessionStatusKind,
} from './SessionStatusIcon';
import sidebarStyles from './WebShellSidebar.module.css';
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

const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

describe('resolveSidebarSessionStatus', () => {
  it('follows the canonical precedence order across all session states', () => {
    const retryStatus = {
      attempt: 2,
      maxRetries: 5,
      delayMs: 1000,
      retryAt: 1_800_000_000_000,
    };
    expect(
      resolveSidebarSessionStatus(
        {
          isWaitingForPermission: true,
          isWaitingForUserQuestion: true,
          hasActivePrompt: true,
          hasRunningBackgroundTasks: true,
          hasTurnError: true,
          retryStatus,
        },
        true,
      ),
    ).toBe('approval');
    expect(
      resolveSidebarSessionStatus(
        {
          isWaitingForUserQuestion: true,
          hasRunningBackgroundTasks: true,
          hasTurnError: true,
        },
        true,
      ),
    ).toBe('question');
    expect(
      resolveSidebarSessionStatus(
        {
          hasActivePrompt: false,
          hasRunningBackgroundTasks: true,
          hasTurnError: true,
        },
        true,
      ),
    ).toBe('background');
    expect(
      resolveSidebarSessionStatus(
        {
          hasActivePrompt: true,
          retryStatus,
          hasTurnError: true,
        },
        false,
      ),
    ).toBe('retrying');
    expect(
      resolveSidebarSessionStatus(
        {
          hasActivePrompt: true,
          hasRunningBackgroundTasks: true,
          hasTurnError: true,
        },
        false,
      ),
    ).toBe('running');
    expect(
      resolveSidebarSessionStatus(
        {
          hasActivePrompt: false,
          hasRunningBackgroundTasks: false,
          hasTurnError: true,
        },
        true,
      ),
    ).toBe('error');
    expect(resolveSidebarSessionStatus({ hasActivePrompt: false }, true)).toBe(
      'unread',
    );
    expect(
      resolveSidebarSessionStatus({ activeWorkState: 'active' }, false),
    ).toBe('running');
    expect(resolveSidebarSessionStatus({}, false)).toBeNull();
  });
});

describe('SessionStatusIcon glyphs', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it.each([
    ['approval', sidebarStyles.sessionApprovalDot, true],
    ['question', sidebarStyles.sessionQuestionDot, true],
    ['retrying', sidebarStyles.sessionStatusDotRetrying, true],
    ['error', sidebarStyles.sessionErrorDot, true],
    ['running', sidebarStyles.sessionStatusDotRunning, true],
    ['background', sidebarStyles.sessionBackgroundRunning, true],
    ['unread', undefined, false],
  ] as ReadonlyArray<
    readonly [SidebarSessionStatusKind, string | undefined, boolean]
  >)(
    'renders shape svg only for non-unread states (%s)',
    (kind, modifierClass, expectsSvg) => {
      act(() => {
        root.render(<SessionStatusIcon kind={kind} label={kind} />);
      });
      const el = host.querySelector<HTMLElement>(
        `[data-web-shell-session-status-icon="${kind}"]`,
      );
      expect(el).not.toBeNull();
      expect(el!.classList.contains(sidebarStyles.sessionStatusDot)).toBe(true);
      expect(el!.classList.contains(sidebarStyles.sessionStatusShape)).toBe(
        expectsSvg,
      );
      if (modifierClass) {
        expect(el!.classList.contains(modifierClass)).toBe(true);
      }
      expect(el!.querySelector('svg') !== null).toBe(expectsSvg);
    },
  );

  it('omits row-level selector hooks when rowHooks is false (details popover)', () => {
    act(() => {
      root.render(
        <>
          <SessionStatusIcon kind="unread" decorative />
          <SessionStatusIcon kind="retrying" decorative />
          <SessionStatusIcon kind="background" decorative />
          <SessionStatusIcon kind="error" decorative />
          <SessionStatusIcon kind="running" decorative hasActivePrompt />
        </>,
      );
    });
    expect(
      host.querySelectorAll('[data-web-shell-session-status-icon]').length,
    ).toBe(5);
    expect(
      host.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    expect(host.querySelector('[data-web-shell-session-retrying]')).toBeNull();
    expect(
      host.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
    expect(host.querySelector('[data-web-shell-session-error]')).toBeNull();
    expect(host.querySelector('[data-web-shell-session-running]')).toBeNull();
  });
});

describe('formatRetryShortLabel', () => {
  it('formats compact attempt ratio in English and Chinese', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    expect(
      formatRetryShortLabel(
        { attempt: 2, maxRetries: 5, delayMs: 1000, retryAt: 0 },
        en,
      ),
    ).toBe('Retrying 2/5');
    expect(
      formatRetryShortLabel(
        { attempt: 2, maxRetries: 5, delayMs: 1000, retryAt: 0 },
        zh,
      ),
    ).toBe('重试中 2/5');
    expect(
      formatRetryShortLabel(
        { attempt: 1, maxRetries: 0, delayMs: 1000, retryAt: 0 },
        en,
      ),
    ).toBe('Retrying');
  });
});

describe('WebShellSidebar Option A status cues', () => {
  let container: HTMLDivElement;
  let root: Root;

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
    connection.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    workspace.capabilities = connection.capabilities;
    useSessionCatalogQueries.mockReset();
    useSessionCatalogQueries.mockReturnValue([]);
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
  });

  it('surfaces hasTurnError on top-level rows with an error icon and outranks unread', async () => {
    const failedSession = makeSession('failed-session', {
      displayName: 'Crashed turn',
      hasActivePrompt: true,
    });
    active.sessions = [failedSession];
    active.data = active.sessions;
    renderSidebar('zh-CN');
    await flushSidebar();

    // Transition active -> failed (which would otherwise mark completedUnread).
    active.sessions = [
      { ...failedSession, hasActivePrompt: false, hasTurnError: true },
    ];
    active.data = active.sessions;
    renderSidebar('zh-CN');
    await flushSidebar();

    const row = rowByTitle('Crashed turn');
    const errorIcon = row.querySelector<HTMLElement>(
      '[data-web-shell-session-error]',
    );
    expect(errorIcon).not.toBeNull();
    expect(errorIcon!.dataset.status).toBe('error');
    expect(errorIcon!.classList.contains(sidebarStyles.sessionErrorDot)).toBe(
      true,
    );
    expect(errorIcon!.querySelector('svg')).not.toBeNull();
    expect(errorIcon!.getAttribute('aria-label')).toBe('报错');
    expect(
      row.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
  });

  it('renders a trailing compact retry pill alongside the rotating retry icon', async () => {
    active.sessions = [
      makeSession('retry-row', {
        displayName: 'Rate limited review',
        hasActivePrompt: true,
        retryStatus: {
          attempt: 2,
          maxRetries: 5,
          delayMs: 30_000,
          retryAt: 1_800_000_000_000,
          statusCode: 429,
        },
      }),
    ];
    active.data = active.sessions;
    renderSidebar('zh-CN');
    await flushSidebar();

    const row = rowByTitle('Rate limited review');
    const icon = row.querySelector<HTMLElement>(
      '[data-web-shell-session-retrying]',
    );
    const pill = row.querySelector<HTMLElement>(
      '[data-web-shell-session-retrying-badge]',
    );
    expect(icon?.querySelector('svg')).not.toBeNull();
    expect(pill).not.toBeNull();
    expect(pill!.textContent).toBe('重试中 2/5');
    expect(pill!.getAttribute('aria-hidden')).toBe('true');
    expect(pill!.getAttribute('title')).toBe('重试中 (2/5 · 429)');
  });

  it('hides the Pinned header when status filter excludes every pinned session', async () => {
    pinned.sessions = [
      makeSession('pinned-idle', {
        displayName: 'Pinned idle chat',
        isPinned: true,
      }),
    ];
    pinned.data = pinned.sessions;
    active.sessions = [
      ...pinned.sessions,
      makeSession('active-err', {
        displayName: 'Errored chat',
        hasTurnError: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar('en');
    await flushSidebar();

    expect(container.textContent).toContain('Pinned');
    expect(container.textContent).toContain('Pinned idle chat');

    // Open Display options -> Status -> Error
    const displayTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Display options"]',
    )!;
    expect(displayTrigger).not.toBeNull();
    await act(async () => {
      displayTrigger.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true }),
      );
      displayTrigger.click();
    });
    const statusTrigger = document.querySelector<HTMLElement>(
      '[data-web-shell-status-filter-trigger]',
    )!;
    await act(async () => {
      statusTrigger.focus();
      statusTrigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const errorOption = document.querySelector<HTMLElement>(
      '[data-web-shell-status-filter-option="error"]',
    )!;
    await act(async () => {
      errorOption.click();
    });
    await flushSidebar();

    expect(container.textContent).toContain('Errored chat');
    expect(container.textContent).not.toContain('Pinned idle chat');
    expect(container.querySelector('[class*="pinnedSessionList"]')).toBeNull();
  });
});
