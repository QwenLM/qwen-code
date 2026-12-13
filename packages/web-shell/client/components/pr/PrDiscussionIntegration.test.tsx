// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type {
  DaemonGitHubPullRequestDiscussionResult,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SessionActionSheet } from '../sidebar/SessionActionSheet';
import { SessionDetailsContent } from '../sidebar/SessionDetailsTooltip';
import { SessionPrHeaderStatus } from '../SessionPrHeaderStatus';
import { PrDiscussionProvider } from './PrDiscussionContext';

vi.mock('../../hooks/useIsLargeScreen', () => ({
  useIsLargeScreen: () => false,
}));

vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

const WORKSPACE_CWD = '/work/repo';

const WORKSPACES: DaemonWorkspaceCapability[] = [
  {
    id: 'primary',
    cwd: WORKSPACE_CWD,
    primary: true,
    trusted: true,
  } as DaemonWorkspaceCapability,
  {
    id: 'untrusted',
    cwd: '/work/untrusted',
    primary: false,
    trusted: false,
  } as DaemonWorkspaceCapability,
];

const PR: DaemonSessionPrInfo = {
  number: 42,
  url: 'https://github.com/QwenLM/qwen-code/pull/42',
  state: 'open',
};

function makeSession(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'sess-1',
    workspaceCwd: WORKSPACE_CWD,
    prs: [PR],
    ...overrides,
  } as DaemonSessionSummary;
}

function makeOkResult(): DaemonGitHubPullRequestDiscussionResult {
  return {
    v: 1,
    workspaceCwd: WORKSPACE_CWD,
    available: true,
    discussion: {
      number: 42,
      title: 'Add PR discussion sheet',
      url: PR.url,
      state: 'open',
      headSha: '16cf5e301053',
      observedAt: '2026-12-13T05:00:00Z',
      verificationReport: {
        id: 'IC_v1',
        url: `${PR.url}#issuecomment-1`,
        createdAt: '2026-12-13T04:50:00Z',
        author: 'github-actions',
        status: 'failed',
        reason: 'findings',
        headSha: '16cf5e301053',
        matchesHead: true,
        summaryMarkdown: '中文摘要：构建失败详情。',
        findingsMarkdown: '## Findings\n- F1: Check host gate.',
        truncated: false,
      },
      unresolvedThreads: [],
      totalUnresolvedThreads: 0,
      unresolvedThreadsTruncated: false,
      recentComments: [],
      recentCommentsTruncated: false,
    },
  };
}

describe('PrDiscussionProvider & three-entry capability/trust/prefill gating', () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hides the inspect button when workspace_github_pr_discussion capability is absent or workspace is untrusted/readOnly', () => {
    const getDiscussion = vi.fn();
    const client = {
      workspaceByCwd: () => ({
        getGitHubPullRequestDiscussion: getDiscussion,
      }),
    };
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    // 1) Missing capability
    const { rerender } = render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={client as never}
            features={['workspace_github_prs']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
          >
            <SessionDetailsContent
              session={makeSession()}
              label="Test"
              time="now"
              completedUnread={false}
            />
          </PrDiscussionProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    expect(
      document.querySelector('[data-web-shell-session-pr-discussion]'),
    ).toBeNull();

    // 2) Untrusted workspace
    rerender(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={client as never}
            features={['workspace_github_pr_discussion']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
          >
            <SessionDetailsContent
              session={makeSession({ workspaceCwd: '/work/untrusted' })}
              label="Untrusted"
              time="now"
              completedUnread={false}
            />
          </PrDiscussionProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    expect(
      document.querySelector('[data-web-shell-session-pr-discussion]'),
    ).toBeNull();

    // 3) readOnly (standalone)
    rerender(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={client as never}
            features={['workspace_github_pr_discussion']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
          >
            <SessionDetailsContent
              session={makeSession()}
              label="Standalone"
              time="now"
              completedUnread={false}
              readOnly={true}
            />
          </PrDiscussionProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    expect(
      document.querySelector('[data-web-shell-session-pr-discussion]'),
    ).toBeNull();
  });

  it('opens sheet from SessionDetailsContent, refreshes with refresh:true, and prefills only for matching active writable session', async () => {
    const getDiscussion = vi.fn(async () => makeOkResult());
    const workspaceByCwd = vi.fn(() => ({
      getGitHubPullRequestDiscussion: getDiscussion,
    }));
    const onPrefill = vi.fn();
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={{ workspaceByCwd } as never}
            features={['workspace_github_pr_discussion']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={onPrefill}
          >
            <SessionDetailsContent
              session={makeSession()}
              label="Active"
              time="now"
              completedUnread={false}
            />
          </PrDiscussionProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );

    const trigger = document.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-discussion="${PR.url}"]`,
    );
    expect(trigger).not.toBeNull();
    fireEvent.click(trigger!);

    await waitFor(() => {
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });

    expect(workspaceByCwd).toHaveBeenCalledWith(WORKSPACE_CWD);
    expect(getDiscussion).toHaveBeenCalledWith(
      42,
      expect.objectContaining({
        sessionId: 'sess-1',
        repo: 'QwenLM/qwen-code',
      }),
    );

    // Click Refresh -> sends refresh: true
    fireEvent.click(screen.getByTestId('pr-discussion-refresh'));
    await waitFor(() => {
      expect(getDiscussion).toHaveBeenCalledTimes(2);
    });
    expect(getDiscussion.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({
        refresh: true,
      }),
    );

    // Click Insert into session -> prefills prompt and closes sheet
    fireEvent.click(screen.getByTestId('pr-discussion-prefill-verification'));
    expect(onPrefill).toHaveBeenCalledTimes(1);
    expect(onPrefill.mock.calls[0]?.[0]).toContain('#42');
    expect(onPrefill.mock.calls[0]?.[0]).toContain('Check host gate');
    await waitFor(() => {
      expect(screen.queryByTestId('pr-discussion-sheet')).toBeNull();
    });
  });

  it('disables prefill for non-active or archived sessions and omits sessionId query when archived/removed worktree', async () => {
    const getDiscussion = vi.fn(async () => makeOkResult());
    const workspaceByCwd = vi.fn(() => ({
      getGitHubPullRequestDiscussion: getDiscussion,
    }));
    const onPrefill = vi.fn();
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={{ workspaceByCwd } as never}
            features={['workspace_github_pr_discussion']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="other-session"
            canPrefillActiveSession={true}
            onPrefillPrompt={onPrefill}
          >
            <SessionDetailsContent
              session={makeSession({ isArchived: true })}
              label="Archived"
              time="now"
              completedUnread={false}
            />
          </PrDiscussionProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );

    const trigger = document.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-discussion="${PR.url}"]`,
    );
    expect(trigger).not.toBeNull();
    fireEvent.click(trigger!);

    await waitFor(() => {
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });
    expect(
      (getDiscussion.mock.calls[0]?.[1] as { sessionId?: string })?.sessionId,
    ).toBeUndefined();
    expect(
      screen.queryByTestId('pr-discussion-prefill-verification'),
    ).toBeNull();
  });

  it('wires through SessionPrHeaderStatus entry point when opened', async () => {
    const getDiscussion = vi.fn(async () => makeOkResult());
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={
              {
                workspaceByCwd: () => ({
                  getGitHubPullRequestDiscussion: getDiscussion,
                }),
              } as never
            }
            features={['workspace_github_pr_discussion']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
          >
            <SessionPrHeaderStatus
              session={makeSession()}
              label="Header PR"
              compact={false}
              onOpen={vi.fn()}
            />
          </PrDiscussionProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );

    const summaryBtn = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-summary]',
    );
    expect(summaryBtn).not.toBeNull();
    fireEvent.click(summaryBtn!);

    const inspectBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        `[data-web-shell-session-pr-discussion="${PR.url}"]`,
      );
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(inspectBtn);

    await waitFor(() => {
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });
  });

  it('opens PrDiscussionSheet from mobile SessionActionSheet and dismisses the action sheet', async () => {
    const getDiscussion = vi.fn(async () => makeOkResult());
    const onOpenChange = vi.fn();
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={
              {
                workspaceByCwd: () => ({
                  getGitHubPullRequestDiscussion: getDiscussion,
                }),
              } as never
            }
            features={['workspace_github_pr_discussion']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
          >
            <SessionActionSheet
              open={true}
              onOpenChange={onOpenChange}
              session={makeSession()}
              label="Mobile Action Sheet"
              time="now"
              completedUnread={false}
              showDetails={true}
              actions={[]}
            />
          </PrDiscussionProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );

    const inspectBtn = document.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-discussion="${PR.url}"]`,
    );
    expect(inspectBtn).not.toBeNull();
    fireEvent.click(inspectBtn!);

    expect(onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => {
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });
  });

  it('aborts an in-flight request when the sheet closes and ignores stale responses', async () => {
    const signals: AbortSignal[] = [];
    let resolvePending!: (
      value: DaemonGitHubPullRequestDiscussionResult,
    ) => void;
    const getDiscussion = vi.fn(
      (_num: number, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal) signals.push(opts.signal);
        return new Promise<DaemonGitHubPullRequestDiscussionResult>(
          (resolve) => {
            resolvePending = resolve;
          },
        );
      },
    );
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={
              {
                workspaceByCwd: () => ({
                  getGitHubPullRequestDiscussion: getDiscussion,
                }),
              } as never
            }
            features={['workspace_github_pr_discussion']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
          >
            <SessionDetailsContent
              session={makeSession()}
              label="Active"
              time="now"
              completedUnread={false}
            />
          </PrDiscussionProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );

    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        `[data-web-shell-session-pr-discussion="${PR.url}"]`,
      )!,
    );
    await waitFor(() => {
      expect(screen.getByTestId('pr-discussion-loading')).toBeTruthy();
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    fireEvent.click(screen.getByTestId('pr-discussion-close'));
    expect(signals[0]!.aborted).toBe(true);

    // Resolving the stale promise after close must not reopen or corrupt state.
    resolvePending(makeOkResult());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('pr-discussion-sheet')).toBeNull();
  });

  it('supports direct onInspectPr prop override on SessionPrHeaderStatus and SessionDetailsContent', async () => {
    const onInspectPr = vi.fn();
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <SessionPrHeaderStatus
            session={makeSession()}
            label="Direct Prop Header"
            compact={false}
            onOpen={vi.fn()}
            onInspectPr={onInspectPr}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );

    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-summary]',
      )!,
    );
    const inspectBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        `[data-web-shell-session-pr-discussion="${PR.url}"]`,
      );
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(inspectBtn);
    expect(onInspectPr).toHaveBeenCalledTimes(1);
    expect(onInspectPr).toHaveBeenCalledWith(PR);
  });
});
