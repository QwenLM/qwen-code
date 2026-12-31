// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  derivePrAttention,
  ensurePrAttentionBaseline,
  resetPrAttentionAckForTests,
} from '../../utils/prAttention';
import { PrLinkOpenerContext, type PrLinkOpener } from '../pr-panel/pr-link';
import {
  SESSION_PR_ACTIONS_FEATURE,
  SESSION_PR_RETARGET_FEATURE,
  type SessionPrActionHandlers,
} from '../sidebar/session-pr-actions';
import { SESSION_PR_REFRESH_FEATURE } from '../sidebar/session-pr-refresh';
import { StackCatalogSessionsContext } from '../sidebar/session-pr-stack-context';
import { prMessages } from './pr-messages';
import { resetPrSuggestionDismissForTests } from './pr-suggestion-dismiss';
import { useStatusTail, type StatusTailPrHost } from './StatusTail';

afterEach(() => {
  resetPrAttentionAckForTests();
  resetPrSuggestionDismissForTests();
  vi.useRealTimers();
});

const BASE_TIME = Date.parse('2026-12-20T05:00:00.000Z');
const BASE_ISO = '2026-12-20T05:00:00.000Z';

function makePr(
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number: 55,
    url: 'https://github.com/test/repo/pull/55',
    state: 'open',
    activity: {
      observedAt: BASE_ISO,
      commentsObservedAt: BASE_ISO,
      headSha: 'a'.repeat(40),
      checks: 'failing',
      failingChecks: ['Unit tests'],
      latestComment: { id: 'comment-1', createdAt: BASE_ISO, author: 'alice' },
    },
    ...overrides,
  };
}

const makeSummary = (pr: DaemonSessionPrInfo): DaemonSessionSummary => ({
  sessionId: 's1',
  workspaceCwd: '/repo',
  displayName: 'Session S1',
  prs: [pr],
});

function StatusTailProbe({
  pr,
  prs,
  portalRoot,
  language = 'en',
  contextOpener,
  openPrLink,
  onRefreshPr,
  prActions,
  prHost,
  submit = vi.fn(() => true),
}: {
  pr: DaemonSessionPrInfo;
  prs?: DaemonSessionPrInfo[];
  portalRoot: HTMLElement;
  language?: WebShellLanguage;
  contextOpener?: PrLinkOpener;
  openPrLink?: PrLinkOpener | null;
  onRefreshPr?: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrInfo | void>;
  prActions?: SessionPrActionHandlers;
  prHost?: StatusTailPrHost;
  submit?: (prompt: string, onAccepted?: () => void) => boolean;
}) {
  const { leadingTail, prBar } = useStatusTail({
    language,
    workspaceCwd: '/repo',
    connection: { sessionId: 's1', workspaceCwd: '/repo' },
    summary: { ...makeSummary(pr), ...(prs ? { prs } : {}) },
    primary: true,
    idle: true,
    showTasks: false,
    workspaceSettingsState: { status: { settings: [] } },
    leading: null,
    sessionKey: 's1',
    blocked: false,
    empty: true,
    editorRef: { current: { getText: () => '', insertText: vi.fn() } },
    expand: vi.fn(),
    onGit: vi.fn(),
    openPrLink,
    onRefreshPr,
    prActions,
    prHost,
    prOptions: {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
    },
  });
  const body = (
    <WebShellPortalRootContext.Provider value={portalRoot}>
      {leadingTail}
      {prBar}
    </WebShellPortalRootContext.Provider>
  );
  return (
    <I18nProvider language={language}>
      {contextOpener ? (
        <PrLinkOpenerContext.Provider value={contextOpener}>
          {body}
        </PrLinkOpenerContext.Provider>
      ) : (
        body
      )}
    </I18nProvider>
  );
}

function createStage() {
  const host = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(host, portalRoot);
  return { host, portalRoot, root: createRoot(host) };
}

describe('StatusTail PR summary inspection and stale refresh', () => {
  it('opens the right PR panel directly from the summary button and acknowledges PR attention', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const { host, portalRoot, root } = createStage();
    const pr = makePr({
      number: 77,
      url: 'https://git.corp.example/org/proj/pull/77',
      activity: {
        observedAt: BASE_ISO,
        commentsObservedAt: BASE_ISO,
        headSha: 'b'.repeat(40),
        isDraft: true,
        checks: 'failing',
        failingChecks: ['Build'],
        latestComment: {
          id: 'comment-77',
          createdAt: new Date(BASE_TIME + 1_000).toISOString(),
          author: 'reviewer',
        },
      },
    });
    ensurePrAttentionBaseline('s1', {
      ...pr,
      activity: {
        ...pr.activity!,
        latestComment: {
          id: 'comment-0',
          createdAt: new Date(BASE_TIME - 60_000).toISOString(),
          author: 'reviewer',
        },
      },
    });
    const openPrLink = vi.fn<PrLinkOpener>(() => true);
    try {
      // Mount PrLinkOpenerContext inside JSX (matching App.tsx provider boundary).
      act(() =>
        root.render(
          <StatusTailProbe
            pr={pr}
            portalRoot={portalRoot}
            language="zh-CN"
            contextOpener={openPrLink}
          />,
        ),
      );
      expect(derivePrAttention('s1', pr).hasNewComment).toBe(true);
      const summaryBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-summary]',
      )!;
      expect(summaryBtn.getAttribute('aria-label')).toContain(
        prMessages['zh-CN'].bar.openPrPanel,
      );
      expect(summaryBtn.getAttribute('title')).toContain(
        prMessages['zh-CN'].bar.openPrPanel,
      );
      act(() => summaryBtn.click());
      expect(openPrLink).toHaveBeenCalledOnce();
      expect(openPrLink).toHaveBeenCalledWith({
        prNumber: 77,
        prUrl: 'https://git.corp.example/org/proj/pull/77',
        repo: 'git.corp.example/org/proj',
        prState: 'draft',
        workspaceCwd: '/repo',
      });
      expect(derivePrAttention('s1', pr).hasNewComment).toBe(false);
      expect(portalRoot.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
      portalRoot.remove();
    }
  });
  it('falls back to an actionable SessionActionSheet when panel opener returns false or is unavailable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const { host, portalRoot, root } = createStage();
    let activeRoot: ReturnType<typeof createRoot> | null = root;
    const pr = makePr({
      activity: {
        observedAt: BASE_ISO,
        commentsObservedAt: BASE_ISO,
        headSha: 'c'.repeat(40),
        checks: 'failing',
        failingChecks: ['Lint'],
        mergeStateStatus: 'BEHIND',
        latestComment: {
          id: 'comment-2',
          createdAt: new Date(BASE_TIME + 1_000).toISOString(),
          author: 'bob',
        },
      },
    });
    ensurePrAttentionBaseline('s1', {
      ...pr,
      activity: {
        ...pr.activity!,
        latestComment: {
          id: 'comment-1',
          createdAt: new Date(BASE_TIME - 60_000).toISOString(),
          author: 'bob',
        },
      },
    });
    const openPrLink = vi.fn<PrLinkOpener>(() => false);
    const onRefreshPr = vi.fn(async () => pr);
    const prActions: SessionPrActionHandlers = { updateBranch: vi.fn() };
    const assertActionableSheet = (dialog: Element) => {
      expect(
        dialog.querySelector(`[data-web-shell-session-pr-refresh="${pr.url}"]`),
      ).not.toBeNull();
      expect(
        dialog.querySelector(
          `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
        ),
      ).not.toBeNull();
      expect(
        dialog.querySelector('[data-web-shell-followup-chip]'),
      ).not.toBeNull();
    };
    try {
      act(() =>
        activeRoot!.render(
          <StatusTailProbe
            pr={pr}
            portalRoot={portalRoot}
            openPrLink={openPrLink}
            onRefreshPr={onRefreshPr}
            prActions={prActions}
          />,
        ),
      );
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-summary]',
          )!
          .click(),
      );
      expect(openPrLink).toHaveBeenCalledOnce();
      expect(derivePrAttention('s1', pr).hasNewComment).toBe(true);
      const dialog = portalRoot.querySelector('[role="dialog"]')!;
      expect(dialog).not.toBeNull();
      assertActionableSheet(dialog);
      await act(async () => {
        dialog
          .querySelector<HTMLButtonElement>(
            `[data-web-shell-session-pr-refresh="${pr.url}"]`,
          )!
          .click();
        await Promise.resolve();
      });
      expect(onRefreshPr).toHaveBeenCalledWith(pr);
      // With no opener at all (e.g. managed mode), remounting uses inspect copy and opens actionable sheet.
      const firstRoot = activeRoot!;
      activeRoot = null;
      act(() => firstRoot.unmount());
      activeRoot = createRoot(host);
      act(() =>
        activeRoot.render(
          <StatusTailProbe
            pr={pr}
            portalRoot={portalRoot}
            openPrLink={null}
            onRefreshPr={onRefreshPr}
            prActions={prActions}
          />,
        ),
      );
      expect(portalRoot.querySelector('[role="dialog"]')).toBeNull();
      const summaryBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-summary]',
      )!;
      expect(summaryBtn.getAttribute('aria-label')).toContain(
        prMessages.en.bar.inspectPr,
      );
      act(() => summaryBtn.click());
      const fallbackDialog = portalRoot.querySelector('[role="dialog"]')!;
      expect(fallbackDialog).not.toBeNull();
      assertActionableSheet(fallbackDialog);
    } finally {
      if (activeRoot) act(() => activeRoot!.unmount());
      host.remove();
      portalRoot.remove();
    }
  });
  it('pairs fallback sheet details with the visible suggestion bar PR after an earlier PR was dismissed', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const { host, portalRoot, root } = createStage();
    const pr11Passing = makePr({
      number: 11,
      url: 'https://github.com/test/repo/pull/11',
      activity: {
        observedAt: BASE_ISO,
        commentsObservedAt: BASE_ISO,
        headSha: '1'.repeat(40),
        checks: 'passing',
      },
    });
    const pr11Failing = {
      ...pr11Passing,
      activity: {
        ...pr11Passing.activity!,
        checks: 'failing' as const,
        failingChecks: ['Unit'],
      },
    };
    const pr12Failing = makePr({
      number: 12,
      url: 'https://github.com/test/repo/pull/12',
      activity: {
        observedAt: BASE_ISO,
        commentsObservedAt: BASE_ISO,
        headSha: '2'.repeat(40),
        checks: 'failing',
        failingChecks: ['Lint'],
      },
    });
    const submit = vi.fn(() => true);
    try {
      act(() =>
        root.render(
          <StatusTailProbe
            pr={pr11Passing}
            prs={[pr11Passing, pr12Failing]}
            portalRoot={portalRoot}
            openPrLink={null}
            submit={submit}
          />,
        ),
      );
      expect(
        host
          .querySelector('[data-web-shell-pr-suggestion-bar]')
          ?.getAttribute('data-pr-number'),
      ).toBe('12');
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-dismiss]',
          )!
          .click(),
      );
      act(() =>
        root.render(
          <StatusTailProbe
            pr={pr11Failing}
            prs={[pr11Failing, pr12Failing]}
            portalRoot={portalRoot}
            openPrLink={null}
            submit={submit}
          />,
        ),
      );
      expect(
        host
          .querySelector('[data-web-shell-pr-suggestion-bar]')
          ?.getAttribute('data-pr-number'),
      ).toBe('11');
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-summary]',
          )!
          .click(),
      );
      const dialog = portalRoot.querySelector('[role="dialog"]')!;
      expect(dialog).not.toBeNull();
      const chip = dialog.querySelector<HTMLButtonElement>(
        '[data-web-shell-followup-chip]',
      )!;
      expect(chip.textContent).toContain('PR #11:');
      expect(chip.textContent).not.toContain('PR #12:');
      act(() => chip.click());
      expect(submit).toHaveBeenCalledWith(
        expect.stringContaining('https://github.com/test/repo/pull/11'),
        expect.any(Function),
      );
    } finally {
      act(() => root.unmount());
      host.remove();
      portalRoot.remove();
    }
  });
  it('keeps read-only and untrusted workspaces read-only on fallback sheet, panel click, and stale refresh', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME + 6 * 60_000);
    const { host, portalRoot, root } = createStage();
    const pr = makePr();
    const openPrLink = vi.fn<PrLinkOpener>(() => true);
    const untrusted: readonly DaemonWorkspaceCapability[] = [
      { id: 'ws-1', cwd: '/repo', primary: true, trusted: false },
    ];
    const prHost: StatusTailPrHost = {
      workspaces: untrusted,
      workspaceCapabilities: { workspaceCwd: '/repo', workspaces: untrusted },
      features: [SESSION_PR_REFRESH_FEATURE, SESSION_PR_ACTIONS_FEATURE],
      client: {
        workspaceByCwd: () =>
          ({
            refreshSessionPr: vi.fn(async () => pr),
            updateSessionPrBranch: vi.fn(),
            listSessionPrBlockingReviews: vi.fn(),
            dismissSessionPrReview: vi.fn(),
          }) as unknown as ReturnType<DaemonClient['workspaceByCwd']>,
      },
      refreshWorkspace: vi.fn(),
    };
    try {
      act(() =>
        root.render(
          <StatusTailProbe
            pr={pr}
            portalRoot={portalRoot}
            openPrLink={openPrLink}
            prHost={prHost}
          />,
        ),
      );
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-refresh]'),
      ).toBeNull();
      const summaryBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-summary]',
      )!;
      expect(summaryBtn.getAttribute('aria-label')).toContain(
        prMessages.en.bar.inspectPr,
      );
      act(() => summaryBtn.click());
      expect(openPrLink).not.toHaveBeenCalled();
      const dialog = portalRoot.querySelector('[role="dialog"]')!;
      expect(dialog).not.toBeNull();
      expect(
        dialog.querySelector('[data-web-shell-session-pr-refresh]'),
      ).toBeNull();
      expect(
        dialog.querySelector('[data-web-shell-session-pr-update-branch]'),
      ).toBeNull();
      expect(
        dialog.querySelector('[data-web-shell-session-pr-quick-actions]'),
      ).toBeNull();
      expect(dialog.querySelector('[data-web-shell-followup-chip]')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
      portalRoot.remove();
    }
  });
  it('wires prHost stale refresh through daemon client and clears stale state once summary updates', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME + 6 * 60_000);
    const { host, portalRoot, root } = createStage();
    const freshObservedAt = new Date(BASE_TIME + 6 * 60_000).toISOString();
    const stalePr = makePr();
    const freshPr = makePr({
      activity: {
        observedAt: freshObservedAt,
        commentsObservedAt: freshObservedAt,
        headSha: 'a'.repeat(40),
        checks: 'failing',
        failingChecks: ['Unit tests'],
      },
    });
    const refreshSessionPr = vi.fn(async () => freshPr);
    const refreshWorkspace = vi.fn();
    const onRefreshed = vi.fn();
    const trusted: readonly DaemonWorkspaceCapability[] = [
      { id: 'ws-1', cwd: '/repo', primary: true, trusted: true },
    ];
    const prHost: StatusTailPrHost = {
      workspaces: trusted,
      workspaceCapabilities: { workspaceCwd: '/repo', workspaces: trusted },
      features: [SESSION_PR_REFRESH_FEATURE, SESSION_PR_ACTIONS_FEATURE],
      client: {
        workspaceByCwd: () =>
          ({ refreshSessionPr }) as unknown as ReturnType<
            DaemonClient['workspaceByCwd']
          >,
      },
      refreshWorkspace,
      onRefreshed,
    };
    try {
      act(() =>
        root.render(
          <StatusTailProbe
            pr={stalePr}
            portalRoot={portalRoot}
            prHost={prHost}
          />,
        ),
      );
      const bar = host.querySelector('[data-web-shell-pr-suggestion-bar]')!;
      expect(bar.getAttribute('data-stale')).toBe('true');
      const refreshBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-refresh]',
      )!;
      expect(refreshBtn).not.toBeNull();
      await act(async () => {
        refreshBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(refreshSessionPr).toHaveBeenCalledWith('s1', 55);
      expect(refreshWorkspace).toHaveBeenCalledWith('/repo');
      expect(onRefreshed).toHaveBeenCalledOnce();
      act(() =>
        root.render(
          <StatusTailProbe
            pr={freshPr}
            portalRoot={portalRoot}
            prHost={prHost}
          />,
        ),
      );
      expect(
        host
          .querySelector('[data-web-shell-pr-suggestion-bar]')
          ?.getAttribute('data-stale'),
      ).toBeNull();
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-refresh]'),
      ).toBeNull();
      const resolvedPr = makePr({
        activity: {
          observedAt: freshObservedAt,
          commentsObservedAt: freshObservedAt,
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      act(() =>
        root.render(
          <StatusTailProbe
            pr={resolvedPr}
            portalRoot={portalRoot}
            prHost={prHost}
          />,
        ),
      );
      expect(
        host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
      portalRoot.remove();
    }
  });

  it('wires session_pr_retarget into status action sheet actions without reporting direct retargeting unavailable', async () => {
    const { host, portalRoot, root } = createStage();
    const pr = makePr({
      number: 66,
      url: 'https://github.com/test/repo/pull/66',
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
    });
    const summary = makeSummary(pr);
    const upstream = {
      sessionId: 's-up',
      workspaceCwd: '/repo',
      displayName: 'Upstream',
      prs: [
        {
          number: 99,
          url: 'https://github.com/test/repo/pull/99',
          state: 'merged',
          headRefName: 'feat/parent',
          baseRefName: 'main',
        },
      ],
    } as DaemonSessionSummary;
    const source = {
      subscribe: () => () => undefined,
      getRevision: () => 1,
      peek: () => [upstream, summary],
    };
    const getSessionPrRetargetInfo = vi.fn(async () => ({
      state: 'open',
      isDraft: false,
      isCrossRepository: false,
      title: 'feat: stacked',
      headSha: 'a'.repeat(40),
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
      defaultBranch: 'main',
      branches: ['main', 'feat/parent'],
      viewerLogin: 'wenshao',
      viewerCanUpdate: true,
    }));
    const trusted: readonly DaemonWorkspaceCapability[] = [
      { id: 'ws-1', cwd: '/repo', primary: true, trusted: true },
    ];
    const prHost: StatusTailPrHost = {
      workspaces: trusted,
      workspaceCapabilities: { workspaceCwd: '/repo', workspaces: trusted },
      features: [SESSION_PR_RETARGET_FEATURE],
      client: {
        workspaceByCwd: () =>
          ({
            getSessionPrRetargetInfo,
            retargetSessionPr: vi.fn(),
          }) as unknown as ReturnType<DaemonClient['workspaceByCwd']>,
        workspaceJsonRequest: vi.fn(),
      },
      refreshWorkspace: vi.fn(),
    };
    try {
      act(() =>
        root.render(
          <StackCatalogSessionsContext.Provider value={source}>
            <StatusTailProbe
              pr={pr}
              portalRoot={portalRoot}
              openPrLink={vi.fn(() => false)}
              prHost={prHost}
            />
          </StackCatalogSessionsContext.Provider>,
        ),
      );
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-summary]',
          )!
          .click(),
      );
      await act(async () => {
        await Promise.resolve();
      });
      const dialog = portalRoot.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      const retargetBtn = dialog!.querySelector<HTMLButtonElement>(
        `[data-web-shell-session-pr-retarget="${pr.url}"]`,
      );
      expect(retargetBtn).not.toBeNull();
      await act(async () => {
        retargetBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        portalRoot.querySelector(
          '[data-web-shell-retarget-direct-unavailable]',
        ),
      ).toBeNull();
      expect(getSessionPrRetargetInfo).toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      portalRoot.remove();
    }
  });
});
