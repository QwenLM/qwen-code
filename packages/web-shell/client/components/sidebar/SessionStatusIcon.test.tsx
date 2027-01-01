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
  deriveSidebarRowStatus,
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

  it('renders a dual-track running ring with shared stroke width and animation classes', () => {
    act(() => {
      root.render(<SessionStatusIcon kind="running" label="Running" />);
    });
    const svg = host.querySelector<SVGSVGElement>(
      '[data-web-shell-session-status-icon="running"] svg',
    );
    expect(svg).not.toBeNull();
    const circle = svg!.querySelector('circle');
    const path = svg!.querySelector('path');
    expect(circle).not.toBeNull();
    expect(path).not.toBeNull();
    expect(svg!.getAttribute('stroke-width')).toBe('1.7');
    const svgClass = svg!.getAttribute('class');
    expect(svgClass).toContain('animate-spin');
    expect(svgClass).toContain('[animation-duration:1.15s]');
    expect(svgClass).toContain('motion-reduce:animate-none');
    expect(circle!.getAttribute('stroke-width')).toBeNull();
    expect(path!.getAttribute('stroke-width')).toBeNull();
  });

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
  it('returns the compact tabular ratio when maxRetries is positive and falls back to the localized word otherwise', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    expect(
      formatRetryShortLabel(
        { attempt: 2, maxRetries: 5, delayMs: 1000, retryAt: 0 },
        en,
      ),
    ).toBe('2/5');
    // A daemon that reports a non-finite attempt must not reach the badge as
    // the literal string "NaN/5".
    expect(
      formatRetryShortLabel(
        { attempt: Number.NaN, maxRetries: 5, delayMs: 1000, retryAt: 0 },
        en,
      ),
    ).toBe('0/5');
    expect(
      formatRetryShortLabel(
        {
          attempt: Number.POSITIVE_INFINITY,
          maxRetries: 5,
          delayMs: 1000,
          retryAt: 0,
        },
        en,
      ),
    ).toBe('0/5');
    expect(
      formatRetryShortLabel(
        { attempt: 2, maxRetries: 5, delayMs: 1000, retryAt: 0 },
        zh,
      ),
    ).toBe('2/5');
    expect(
      formatRetryShortLabel(
        { attempt: 1, maxRetries: 0, delayMs: 1000, retryAt: 0 },
        en,
      ),
    ).toBe('Retrying');
    expect(
      formatRetryShortLabel(
        { attempt: 1, maxRetries: 0, delayMs: 1000, retryAt: 0 },
        zh,
      ),
    ).toBe('重试中');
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
    expect(pill!.textContent).toBe('2/5');
    expect(pill!.getAttribute('aria-hidden')).toBe('true');
    expect(pill!.getAttribute('title')).toBe('重试中 (2/5 · 429)');
  });
});

describe('deriveSidebarRowStatus label precedence', () => {
  const t = getTranslator('en');
  const concurrent = makeSession('precedence', {
    hasActivePrompt: true,
    hasRunningBackgroundTasks: true,
  });

  it('keeps the unread name when a snapshot still marks the row unread mid-turn', () => {
    // The unread trackers clear the marker once a turn is running, so this
    // overlap only exists in the snapshot race window; the mobile concurrent
    // override mirrors this label-wins ordering instead of re-deriving it.
    const derived = deriveSidebarRowStatus(concurrent, true, false, t);
    expect(derived.statusIconKind).toBe('unread');
    expect(derived.dotLabel).toBe(t('sidebar.completedUnread'));
  });

  it('keeps the retry label over the plain running name with concurrent background work', () => {
    const derived = deriveSidebarRowStatus(
      makeSession('precedence-retry', {
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
        retryStatus: {
          attempt: 1,
          maxRetries: 5,
          delayMs: 30_000,
          retryAt: 1_800_000_000_000,
          statusCode: 429,
        },
      }),
      false,
      false,
      t,
    );
    expect(derived.dotLabel).toBe('Retrying (1/5 · 429)');
  });
});
