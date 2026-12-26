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

const PR_SECOND: DaemonSessionPrInfo = {
  number: 99,
  url: 'https://github.com/QwenLM/qwen-code/pull/99',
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

function makeOkResult(
  prNumber = 42,
  title = 'Add PR discussion sheet',
): DaemonGitHubPullRequestDiscussionResult {
  const url = `https://github.com/QwenLM/qwen-code/pull/${prNumber}`;
  return {
    v: 1,
    workspaceCwd: WORKSPACE_CWD,
    available: true,
    discussion: {
      number: prNumber,
      title,
      url,
      state: 'open',
      headSha: '16cf5e301053',
      observedAt: '2026-12-13T05:00:00Z',
      verificationReportWindowTruncated: false,
      verificationReport: {
        id: `IC_v_${prNumber}`,
        url: `${url}#issuecomment-1`,
        createdAt: '2026-12-13T04:50:00Z',
        author: 'github-actions',
        status: 'failed',
        reason: 'findings',
        headSha: '16cf5e301053',
        matchesHead: true,
        summaryMarkdown: `Summary for #${prNumber}`,
        findingsMarkdown: `- F1 for #${prNumber}: Check host gate.`,
        truncated: false,
      },
      unresolvedThreads: [],
      totalUnresolvedThreads: 0,
      unresolvedThreadsTruncated: false,
      unresolvedThreadsWindowTruncated: false,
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

  it('hides the inspect button when capability is absent, workspace is untrusted, or session is readOnly', () => {
    const getDiscussion = vi.fn();
    const client = {
      workspaceByCwd: () => ({
        getGitHubPullRequestDiscussionSummary: getDiscussion,
      }),
    };
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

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

    rerender(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={client as never}
            features={['workspace_github_pr_discussion_summary']}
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

    rerender(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={client as never}
            features={['workspace_github_pr_discussion_summary']}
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

  it('passes cwd+sessionId only for live worktree sessions, obeys WCAG 2.5.3 Label in Name, refreshes, and prefills matching active session', async () => {
    const getDiscussion = vi.fn(async () => makeOkResult());
    const workspaceByCwd = vi.fn(() => ({
      getGitHubPullRequestDiscussionSummary: getDiscussion,
    }));
    const onPrefill = vi.fn();
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    const worktreeSession = makeSession({
      worktree: {
        slug: 'wt-1',
        path: '/work/repo/.qwen/worktrees/wt-1',
        branch: 'feat/wt-1',
      },
    });

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={{ workspaceByCwd } as never}
            features={['workspace_github_pr_discussion_summary']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            activeSession={worktreeSession}
            canPrefillActiveSession={true}
            onPrefillPrompt={onPrefill}
          >
            <SessionDetailsContent
              session={worktreeSession}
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
    )!;
    expect(trigger).not.toBeNull();
    // WCAG 2.5.3 Label in Name: aria-label contains visible text.
    expect(trigger.getAttribute('aria-label')).toContain(
      trigger.textContent?.trim() ?? '',
    );
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });

    expect(workspaceByCwd).toHaveBeenCalledWith(WORKSPACE_CWD);
    expect(getDiscussion).toHaveBeenCalledWith(
      42,
      expect.objectContaining({
        cwd: '/work/repo/.qwen/worktrees/wt-1',
        sessionId: 'sess-1',
        repo: 'github.com/QwenLM/qwen-code',
      }),
    );

    fireEvent.click(screen.getByTestId('pr-discussion-refresh'));
    await waitFor(() => {
      expect(getDiscussion).toHaveBeenCalledTimes(2);
    });
    expect(getDiscussion.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ refresh: true }),
    );

    fireEvent.click(screen.getByTestId('pr-discussion-prefill-verification'));
    expect(onPrefill).toHaveBeenCalledTimes(1);
    expect(onPrefill.mock.calls[0]?.[0]).toContain('#42');
    expect(onPrefill.mock.calls[0]?.[0]).toContain('Check host gate');
    await waitFor(() => {
      expect(screen.queryByTestId('pr-discussion-sheet')).toBeNull();
    });
  });

  it('omits inert sessionId when session has no live worktree, disables prefill for non-active/archived, and shows loading skeleton on Retry after initial failure', async () => {
    let resolveRetry!: (value: DaemonGitHubPullRequestDiscussionResult) => void;
    const getDiscussion = vi
      .fn()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockImplementationOnce(
        () =>
          new Promise<DaemonGitHubPullRequestDiscussionResult>((resolve) => {
            resolveRetry = resolve;
          }),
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
                  getGitHubPullRequestDiscussionSummary: getDiscussion,
                }),
              } as never
            }
            features={['workspace_github_pr_discussion_summary']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="other-session"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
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

    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        `[data-web-shell-session-pr-discussion="${PR.url}"]`,
      )!,
    );
    await waitFor(() => {
      expect(screen.getByTestId('pr-discussion-error').textContent).toContain(
        'network blip',
      );
    });
    expect(
      (getDiscussion.mock.calls[0]?.[1] as { sessionId?: string })?.sessionId,
    ).toBeUndefined();

    // Retry after initial error shows loading skeleton while pending (not blank body).
    fireEvent.click(screen.getByTestId('pr-discussion-retry'));
    await waitFor(() => {
      expect(screen.getByTestId('pr-discussion-loading')).toBeTruthy();
    });
    resolveRetry(makeOkResult());
    await waitFor(() => {
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });
    expect(
      screen.queryByTestId('pr-discussion-prefill-verification'),
    ).toBeNull();
  });

  it('drops stale responses from an earlier slow PR when reopened for a second PR', async () => {
    const resolvers: Array<
      (value: DaemonGitHubPullRequestDiscussionResult) => void
    > = [];
    const signals: AbortSignal[] = [];
    const getDiscussion = vi.fn(
      (_num: number, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal) signals.push(opts.signal);
        return new Promise<DaemonGitHubPullRequestDiscussionResult>(
          (resolve) => {
            resolvers.push(resolve);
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
                  getGitHubPullRequestDiscussionSummary: getDiscussion,
                }),
              } as never
            }
            features={['workspace_github_pr_discussion_summary']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
          >
            <SessionDetailsContent
              session={makeSession({ prs: [PR, PR_SECOND] })}
              label="Two PRs"
              time="now"
              completedUnread={false}
            />
          </PrDiscussionProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );

    // 1) Open PR #42 (slow pending)
    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        `[data-web-shell-session-pr-discussion="${PR.url}"]`,
      )!,
    );
    await waitFor(() => {
      expect(screen.getByTestId('pr-discussion-loading')).toBeTruthy();
    });

    // 2) Close and open PR #99
    fireEvent.click(screen.getByTestId('pr-discussion-close'));
    expect(signals[0]?.aborted).toBe(true);
    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        `[data-web-shell-session-pr-discussion="${PR_SECOND.url}"]`,
      )!,
    );
    await waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });

    // 3) Resolve PR #99 first, then settle stale PR #42 -> PR #99 MUST stay displayed!
    resolvers[1]!(makeOkResult(99, 'Second PR Title'));
    await waitFor(() => {
      expect(screen.getByTestId('pr-discussion-sheet').textContent).toContain(
        'Second PR Title',
      );
    });

    resolvers[0]!(makeOkResult(42, 'Stale First PR Title'));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('pr-discussion-sheet').textContent).toContain(
      'Second PR Title',
    );
    expect(screen.getByTestId('pr-discussion-sheet').textContent).not.toContain(
      'Stale First PR Title',
    );
  });

  it('wires through SessionActionSheet and SessionPrHeaderStatus via PrDiscussionProvider (production path)', async () => {
    const getDiscussion = vi.fn(async () => makeOkResult());
    const onOpenChange = vi.fn();
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    const { unmount } = render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={
              {
                workspaceByCwd: () => ({
                  getGitHubPullRequestDiscussionSummary: getDiscussion,
                }),
              } as never
            }
            features={['workspace_github_pr_discussion_summary']}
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
              label="Mobile Sheet"
              time="now"
              completedUnread={false}
              showDetails={true}
              actions={[]}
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
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => {
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });
    unmount();

    const headerGetDiscussion = vi.fn(async () => makeOkResult());
    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={
              {
                workspaceByCwd: () => ({
                  getGitHubPullRequestDiscussionSummary: headerGetDiscussion,
                }),
              } as never
            }
            features={['workspace_github_pr_discussion_summary']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
          >
            <SessionPrHeaderStatus
              session={makeSession()}
              label="Header Entry"
              compact={false}
              onOpen={vi.fn()}
            />
          </PrDiscussionProvider>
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
    await waitFor(() => {
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });
    expect(headerGetDiscussion).toHaveBeenCalledTimes(1);
  });

  it('surfaces a retryable error when the transport rejects with an unrequested AbortError (e.g. request timeout)', async () => {
    const getDiscussion = vi
      .fn()
      .mockRejectedValueOnce(
        new DOMException('Request timed out', 'AbortError'),
      )
      .mockResolvedValueOnce(makeOkResult());
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={
              {
                workspaceByCwd: () => ({
                  getGitHubPullRequestDiscussionSummary: getDiscussion,
                }),
              } as never
            }
            features={['workspace_github_pr_discussion_summary']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={true}
            onPrefillPrompt={vi.fn()}
          >
            <SessionDetailsContent
              session={makeSession()}
              label="Timeout Case"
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
      expect(screen.getByTestId('pr-discussion-error')).toBeTruthy();
    });
    expect(screen.getByTestId('pr-discussion-error').textContent).toContain(
      'Request timed out',
    );
    fireEvent.click(screen.getByTestId('pr-discussion-retry'));
    await waitFor(() => {
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });
    expect(getDiscussion).toHaveBeenCalledTimes(2);
  });

  it('retries once without cwd/sessionId when a cold worktree session draws invalid_cwd', async () => {
    const invalidCwd = Object.assign(
      new Error('The supplied cwd is invalid or outside the workspace'),
      {
        status: 400,
        body: {
          error: 'invalid_cwd',
          message: 'The supplied cwd is invalid or outside the workspace',
        },
      },
    );
    const getDiscussion = vi
      .fn()
      .mockRejectedValueOnce(invalidCwd)
      .mockResolvedValue(makeOkResult());
    const workspaceByCwd = vi.fn(() => ({
      getGitHubPullRequestDiscussionSummary: getDiscussion,
    }));
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    const coldSession = makeSession({
      sessionId: 'sess-cold',
      worktree: {
        slug: 'wt-cold',
        path: '/work/repo/.qwen/worktrees/wt-cold',
        branch: 'feat/cold',
      },
    });

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={{ workspaceByCwd } as never}
            features={['workspace_github_pr_discussion_summary']}
            workspaces={WORKSPACES}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="sess-1"
            canPrefillActiveSession={false}
            onPrefillPrompt={vi.fn()}
          >
            <SessionDetailsContent
              session={coldSession}
              label="Cold"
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
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });
    expect(getDiscussion).toHaveBeenCalledTimes(2);
    const firstOpts = getDiscussion.mock.calls[0][1];
    const secondOpts = getDiscussion.mock.calls[1][1];
    expect(firstOpts.cwd).toBe('/work/repo/.qwen/worktrees/wt-cold');
    expect(firstOpts.sessionId).toBe('sess-cold');
    expect(secondOpts.cwd).toBeUndefined();
    expect(secondOpts.sessionId).toBeUndefined();
  });

  it('withholds composer prefill when activeSession shares the sessionId in a different workspace', async () => {
    const getDiscussion = vi.fn(async () => makeOkResult());
    const onPrefill = vi.fn();
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);

    const otherWorkspaceCwd = '/work/other-repo';
    const sessionInPrimary: DaemonSessionSummary = {
      sessionId: 'shared-sess',
      workspaceCwd: WORKSPACE_CWD,
      prs: [PR],
    } as unknown as DaemonSessionSummary;
    const activeSessionInOther: DaemonSessionSummary = {
      sessionId: 'shared-sess',
      workspaceCwd: otherWorkspaceCwd,
    } as unknown as DaemonSessionSummary;

    render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionProvider
            client={
              {
                workspaceByCwd: () => ({
                  getGitHubPullRequestDiscussionSummary: getDiscussion,
                }),
              } as never
            }
            features={['workspace_github_pr_discussion_summary']}
            workspaces={[
              ...WORKSPACES,
              { id: 'other', cwd: otherWorkspaceCwd, trusted: true },
            ]}
            primaryWorkspaceCwd={WORKSPACE_CWD}
            activeSessionId="shared-sess"
            activeSession={activeSessionInOther}
            canPrefillActiveSession={true}
            onPrefillPrompt={onPrefill}
          >
            <SessionDetailsContent
              session={sessionInPrimary}
              label="Primary"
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
      expect(
        screen.getByTestId('pr-discussion-verification-panel'),
      ).toBeTruthy();
    });
    expect(
      screen.queryByTestId('pr-discussion-prefill-verification'),
    ).toBeNull();
  });
});
