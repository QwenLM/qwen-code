// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonGitHubPullRequest } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type TauriWindow = { __TAURI__?: { core?: { invoke?: unknown } } };

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// A STABLE client object: the dialog's fetch effect depends on `client`, so a
// fresh object per render would re-fire it in a loop.
const {
  workspaceGitHubPullRequests,
  workspaceGitHubPullRequestFiles,
  updateSessionMetadata,
  listWorkspaceSessions,
  listWorkspaceSessionsPage,
  sessionPageMock,
  listPrLinks,
  workspaceClient,
  workspaceActions,
  mockCapabilities,
} = vi.hoisted(() => {
  const workspaceGitHubPullRequests = vi.fn();
  const workspaceGitHubPullRequestFiles = vi.fn();
  const updateSessionMetadata = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const listWorkspaceSessionsPage = vi.fn();
  const sessionPageMock = { enabled: false };
  const listPrLinks = vi.fn();
  const workspaceClient = {
    workspaceByCwd: () => ({
      workspaceGitHubPullRequests,
      workspaceGitHubPullRequestFiles,
      updateSessionMetadata,
      listWorkspaceSessions,
      ...(sessionPageMock.enabled ? { listWorkspaceSessionsPage } : {}),
    }),
  };
  const workspaceActions = { listPrLinks };
  const mockCapabilities: { features: string[] } = {
    features: ['workspace_github_prs_refresh'],
  };
  return {
    workspaceGitHubPullRequests,
    workspaceGitHubPullRequestFiles,
    updateSessionMetadata,
    listWorkspaceSessions,
    listWorkspaceSessionsPage,
    sessionPageMock,
    listPrLinks,
    workspaceClient,
    workspaceActions,
    mockCapabilities,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: mockCapabilities,
  }),
}));

const { GitHubPrsContent } = await import('./GitHubPrsDialog');

let container: HTMLDivElement;
let root: Root;

function mount(
  language: 'en' | 'zh-CN' = 'en',
  onSubtitleChange?: (subtitle: string | undefined) => void,
  options?: {
    autofixCtx?: AutofixPrContextValue;
    sessionId?: string;
    onOpenSession?: (sessionId: string) => void;
    onNewWorktreeSession?: () => void;
    onActionTriggered?: () => void;
    onCreatePr?: () => void;
  },
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const content = (
    <GitHubPrsContent
      workspaceCwd="/repo"
      sessionId={options?.sessionId}
      onOpenSession={options?.onOpenSession}
      onNewWorktreeSession={options?.onNewWorktreeSession}
      onSubtitleChange={onSubtitleChange}
      onActionTriggered={options?.onActionTriggered}
      onCreatePr={options?.onCreatePr}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language={language}>
        {options?.autofixCtx ? (
          <AutofixPrContext.Provider value={options.autofixCtx}>
            {content}
          </AutofixPrContext.Provider>
        ) : (
          content
        )}
      </I18nProvider>,
    );
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as TauriWindow).__TAURI__;
  mockCapabilities.features = ['workspace_github_prs_refresh'];
  sessionPageMock.enabled = false;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function pr(overrides: Partial<DaemonGitHubPullRequest> = {}) {
  return {
    number: 42,
    title: 'Fix the flaky test',
    url: 'https://github.com/o/r/pull/42',
    author: 'octocat',
    headRefName: 'fix/flaky-test',
    state: 'open' as const,
    reviewDecision: 'approved' as const,
    checks: 'passing' as const,
    updatedAt: Math.floor(Date.now() / 1000) - 120,
    ...overrides,
  };
}

function listPayload(
  pullRequests: DaemonGitHubPullRequest[],
  available = true,
  fetchedAt?: number,
) {
  return {
    v: 1 as const,
    workspaceCwd: '/repo',
    available,
    pullRequests,
    ...(fetchedAt !== undefined ? { fetchedAt } : {}),
  };
}

describe('GitHubPrsContent', () => {
  it('renders pull requests with review badge, checks icon, and relative time', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    mount();
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('Fix the flaky test');
    expect(text).toContain('#42');
    expect(text).toContain('fix/flaky-test');
    expect(text).toContain('octocat');
    expect(text).toContain('2 minutes ago');
    expect(text).toContain('Approved');
    const rowButton = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="pr-row-42"]',
    );
    expect(rowButton?.getAttribute('aria-label')).toBeNull();
    expect(
      rowButton?.getAttribute('aria-label') ?? rowButton?.textContent ?? '',
    ).toContain('Fix the flaky test');
  });

  it('opens the pull request through the desktop opener when a row is clicked', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    mount();
    await flush();

    const row = document.body.querySelector(
      'a[aria-label*="pull request #42"]',
    );
    expect(row).toBeTruthy();
    let event: MouseEvent | undefined;
    await act(async () => {
      event = new MouseEvent('click', { bubbles: true, cancelable: true });
      row?.dispatchEvent(event);
    });

    expect(event?.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/o/r/pull/42',
    });
  });

  it('keeps pull request rows as native links in plain browsers', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    mount();
    await flush();

    const row = document.body.querySelector<HTMLAnchorElement>(
      'a[aria-label*="pull request #42"]',
    );
    expect(row?.href).toBe('https://github.com/o/r/pull/42');
    expect(row?.target).toBe('_blank');
    let event: MouseEvent | undefined;
    await act(async () => {
      event = new MouseEvent('click', { bubbles: true, cancelable: true });
      row?.dispatchEvent(event);
    });

    expect(event?.defaultPrevented).toBe(false);
  });

  it('renders draft and changes-requested pull requests', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([
        pr({
          number: 7,
          title: 'WIP: rewrite the parser',
          state: 'draft',
          reviewDecision: 'changes_requested',
          checks: 'failing',
        }),
      ]),
    );
    mount();
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('WIP: rewrite the parser');
    expect(text).toContain('Changes requested');
  });

  it('renders the review-required badge', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([pr({ number: 9, reviewDecision: 'review_required' })]),
    );
    mount();
    await flush();

    const badge = document.body.querySelector('[class*="badgeReviewRequired"]');
    expect(badge).toBeTruthy();
    expect(badge?.textContent).toBe('Review required');
  });

  it('renders the pending checks indicator', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([pr({ checks: 'pending' })]),
    );
    mount();
    await flush();

    const pending = document.body.querySelector('[class*="checksPending"]');
    expect(pending).toBeTruthy();
  });

  it('reports the open count through onSubtitleChange', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([pr(), pr({ number: 43 })]),
    );
    const onSubtitleChange = vi.fn();
    mount('en', onSubtitleChange);
    await flush();

    expect(onSubtitleChange).toHaveBeenCalledWith('2 open');
  });

  it('shows the empty state', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([]));
    mount();
    await flush();

    expect(document.body.textContent).toContain('No open pull requests');
  });

  it('shows the not-a-repository state', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([], false));
    mount();
    await flush();

    expect(document.body.textContent).toContain(
      'This workspace is not a git repository',
    );
  });

  it('shows gh install guidance when the daemon reports github_cli_unavailable', async () => {
    workspaceGitHubPullRequests.mockRejectedValue({
      body: { code: 'github_cli_unavailable' },
    });
    mount();
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('GitHub CLI (gh) is not installed');
    expect(text).toContain('gh auth login');
  });

  it('shows the generic error state for other failures', async () => {
    workspaceGitHubPullRequests.mockRejectedValue(new Error('network down'));
    mount();
    await flush();

    expect(document.body.textContent).toContain('Failed to load pull requests');
  });

  it('localizes the interface', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    mount('zh-CN');
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('已批准');
    expect(text).toContain('2分钟前');
  });

  it('shows autofix action buttons, highlights failing PRs, and launches or opens watches', async () => {
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const openWatch = vi.fn().mockResolvedValue(undefined);
    const onActionTriggered = vi.fn();
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 42,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/42',
              headRefName: 'fix/flaky-test',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'watch-session',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee12',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const autofixCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/repo']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch,
    };

    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([
        pr({ number: 42, checks: 'passing', reviewDecision: 'approved' }),
        pr({
          number: 43,
          url: 'https://github.com/o/r/pull/43',
          checks: 'failing',
          reviewDecision: 'changes_requested',
        }),
      ]),
    );
    mount('en', undefined, { autofixCtx, onActionTriggered });
    await flush();

    const buttons = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[data-testid="autofix-pr-action"]',
      ),
    );
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.textContent).toBe('Watching');
    expect(buttons[1]?.textContent).toBe('Watch and fix');
    expect(buttons[1]!.className).toContain('prominent');

    await act(async () => {
      buttons[1]!.click();
      await Promise.resolve();
    });
    expect(onActionTriggered).toHaveBeenCalledTimes(1);
    expect(startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/43',
      workspaceCwd: '/repo',
      sessionTitle: 'Watch PR #43',
      surfaceFailure: true,
    });

    await act(async () => {
      buttons[0]!.click();
      await Promise.resolve();
    });
    expect(onActionTriggered).toHaveBeenCalledTimes(1);
    expect(openWatch).not.toHaveBeenCalled();
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-details"] [data-testid="autofix-pr-watch"] button',
        )!
        .click(),
    );
    expect(onActionTriggered).toHaveBeenCalledTimes(2);
    expect(openWatch).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'watching' }),
    );
  });

  it('switches state, queries My PRs (@me), filters locally, submits server search, and sorts attention first', async () => {
    const olderFailing = pr({
      number: 10,
      title: 'Fix OAuth retry',
      headRefName: 'feat/oauth-child',
      baseRefName: 'feat/oauth-parent',
      checks: 'failing',
      reviewDecision: 'changes_requested',
      updatedAt: Math.floor(Date.now() / 1000) - 600,
    });
    const newerClean = pr({
      number: 20,
      title: 'Docs typo',
      headRefName: 'docs/typo',
      baseRefName: 'main',
      checks: 'passing',
      reviewDecision: 'approved',
      updatedAt: Math.floor(Date.now() / 1000) - 60,
    });
    workspaceGitHubPullRequests.mockResolvedValue({
      ...listPayload([newerClean, olderFailing]),
      truncated: true,
      limit: 30,
    });
    mount();
    await flush();

    // Stacked PR target branch displayed for non-default base branch
    expect(document.body.textContent).toContain(
      'feat/oauth-child → feat/oauth-parent',
    );
    expect(document.body.textContent).not.toContain('docs/typo → main');

    // Truncated banner and Load more step 30 -> 60
    const loadMoreBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-load-more"]',
    );
    expect(loadMoreBtn).toBeTruthy();
    await act(async () => {
      loadMoreBtn!.click();
    });
    await flush();
    expect(workspaceGitHubPullRequests).toHaveBeenLastCalledWith({
      state: 'open',
      limit: 60,
      signal: expect.any(AbortSignal),
    });

    // Sort toggle moves failing PR #10 ahead of #20
    const sortToggle = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-sort-toggle"]',
    )!;
    await act(async () => {
      sortToggle.click();
    });
    const rowsAfterSort = Array.from(
      document.body.querySelectorAll('[data-testid^="github-pr-row-"]'),
    ).map((el) => el.getAttribute('data-testid'));
    expect(rowsAfterSort).toEqual(['github-pr-row-10', 'github-pr-row-20']);

    // Quick filter My PRs triggers server author: '@me' and resets limit to 30
    const mineChip = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-filter-mine"]',
    )!;
    await act(async () => {
      mineChip.click();
    });
    await flush();
    expect(workspaceGitHubPullRequests).toHaveBeenLastCalledWith({
      state: 'open',
      author: '@me',
      limit: 30,
      signal: expect.any(AbortSignal),
    });

    // State switch to Merged passes state: 'merged'
    workspaceGitHubPullRequests.mockResolvedValue({
      ...listPayload([
        pr({ number: 55, title: 'Shipped PR', state: 'merged' }),
      ]),
      truncated: false,
      limit: 30,
    });
    const mergedBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-state-merged"]',
    )!;
    await act(async () => {
      mergedBtn.click();
    });
    await flush();
    expect(workspaceGitHubPullRequests).toHaveBeenLastCalledWith({
      state: 'merged',
      author: '@me',
      limit: 30,
      signal: expect.any(AbortSignal),
    });
    expect(
      document.body.querySelector(
        '[data-testid="github-pr-state-badge-merged-55"]',
      )?.textContent,
    ).toBe('Merged');

    // Local search + Enter triggers server search immediately
    const searchInput = document.body.querySelector<HTMLInputElement>(
      '[data-testid="github-prs-search"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(searchInput, 'Shipped');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
    expect(workspaceGitHubPullRequests).toHaveBeenLastCalledWith({
      state: 'merged',
      author: '@me',
      search: 'Shipped',
      limit: 30,
      signal: expect.any(AbortSignal),
    });
  });

  it('keeps first-page session activity for an incomplete session page without enabling stack compare', async () => {
    sessionPageMock.enabled = true;
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'sess-linked-1',
          workspaceCwd: '/repo',
          displayName: 'Linked task',
          prs: [
            {
              number: 42,
              url: 'https://github.com/o/r/pull/42',
              state: 'open',
              activity: {
                observedAt: '2026-12-29T00:00:00.000Z',
                mergeable: 'conflicting',
              },
            },
          ],
        },
      ],
      nextCursor: 'next-page',
    });
    listPrLinks.mockResolvedValue({ links: [] });
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    workspaceGitHubPullRequestFiles.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      number: 42,
      headSha: 'a'.repeat(40),
      files: [],
      truncated: false,
    });

    mount();
    await flush();
    expect(
      container.querySelector('[data-testid="github-pr-conflict-badge-42"]'),
    ).toBeTruthy();

    act(() => {
      (
        container.querySelector('[data-testid="pr-row-42"]') as HTMLElement
      ).click();
    });
    await flush();
    const diffLinks = container.querySelectorAll(
      '[data-testid="pr-detail-diffs"] a',
    );
    expect(diffLinks).toHaveLength(1);
    expect(diffLinks[0]?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/42/files',
    );
  });

  it('shows linked session badges, navigates on click, and supports binding/copying via row actions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText },
    });
    listPrLinks.mockResolvedValue({
      links: [
        {
          url: 'https://github.com/o/r/pull/42',
          sessionId: 'sess-linked-1',
          kind: 'binding',
          role: 'fix',
        },
      ],
    });
    listWorkspaceSessions.mockResolvedValue([
      {
        sessionId: 'sess-linked-1',
        workspaceCwd: '/repo',
        displayName: 'Auth PR fix',
      },
    ]);
    updateSessionMetadata.mockResolvedValue({});
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([
        pr({ number: 42 }),
        pr({
          number: 43,
          title: 'Unbound PR',
          url: 'https://github.com/o/r/pull/43',
          headRefName: 'feat/unbound',
        }),
      ]),
    );
    const onOpenSession = vi.fn();
    const onNewWorktreeSession = vi.fn();

    mount('en', undefined, {
      sessionId: 'sess-current',
      onOpenSession,
      onNewWorktreeSession,
    });
    await flush();

    // Linked session badge on PR #42
    const badge = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-pr-linked-session-42"]',
    );
    expect(badge?.textContent).toContain('Auth PR fix');
    await act(async () => {
      badge!.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('sess-linked-1');

    // Open More actions on PR #43 and bind to current session
    const moreBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-pr-more-actions-43"]',
    )!;
    await act(async () => {
      moreBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    const bindItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Bind to current session'));
    expect(bindItem).toBeTruthy();
    await act(async () => {
      bindItem!.click();
    });
    await flush();

    expect(updateSessionMetadata).toHaveBeenCalledWith('sess-current', {
      pr: {
        number: 43,
        url: 'https://github.com/o/r/pull/43',
        state: 'open',
      },
    });
    expect(
      document.body.querySelector('[data-testid="github-pr-feedback-43"]')
        ?.textContent,
    ).toContain('Bound #43 to current session');
    expect(
      document.body.querySelector(
        '[data-testid="github-pr-linked-session-43"]',
      ),
    ).toBeTruthy();

    // Open menu again to copy branch and trigger new worktree session
    await act(async () => {
      moreBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();
    const copyBranchItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Copy branch name'));
    expect(copyBranchItem).toBeTruthy();
    await act(async () => {
      copyBranchItem!.click();
    });
    await flush();
    expect(writeText).toHaveBeenCalledWith('feat/unbound');

    await act(async () => {
      moreBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();
    const worktreeItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) =>
      el.textContent?.includes('New worktree session for this PR'),
    );
    expect(worktreeItem).toBeTruthy();
    await act(async () => {
      worktreeItem!.click();
    });
    expect(onNewWorktreeSession).toHaveBeenCalledOnce();
  });

  it('renders row-scoped merged and closed badges distinctly from segmented state controls', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([
        pr({ number: 55, title: 'Shipped PR', state: 'merged' }),
        pr({ number: 56, title: 'Closed PR', state: 'closed' }),
      ]),
    );
    mount();
    await flush();

    expect(
      document.body.querySelector(
        '[data-testid="github-pr-state-badge-merged-55"]',
      )?.textContent,
    ).toBe('Merged');
    expect(
      document.body.querySelector(
        '[data-testid="github-pr-state-badge-closed-56"]',
      )?.textContent,
    ).toBe('Closed');
  });

  it('treats the server search answer as authoritative instead of re-filtering by local fields', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([]));
    mount();
    await flush();
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([
        pr({
          number: 77,
          title: 'Matched by GitHub free-text body search',
          headRefName: 'feat/unrelated-branch',
          baseRefName: 'main',
          author: 'someone',
        }),
      ]),
    );
    const searchInput = document.body.querySelector<HTMLInputElement>(
      '[data-testid="github-prs-search"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(searchInput, 'body-only-token');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();

    expect(workspaceGitHubPullRequests).toHaveBeenLastCalledWith({
      state: 'open',
      search: 'body-only-token',
      limit: 30,
      signal: expect.any(AbortSignal),
    });
    expect(
      document.body.querySelector('[data-testid="github-pr-row-77"]'),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain(
      'No pull requests match the current filters',
    );
  });

  it('keeps the current rows visible while a refetch is in flight', async () => {
    const firstPayload = {
      ...listPayload([pr({ number: 10 })]),
      truncated: true,
      limit: 30,
    };
    workspaceGitHubPullRequests.mockResolvedValue(firstPayload);
    mount();
    await flush();
    expect(
      document.body.querySelector('[data-testid="github-pr-row-10"]'),
    ).toBeTruthy();

    let resolveNext!: (value: typeof firstPayload) => void;
    workspaceGitHubPullRequests.mockReturnValueOnce(
      new Promise<typeof firstPayload>((resolve) => {
        resolveNext = resolve;
      }),
    );
    const loadMore = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-load-more"]',
    )!;
    await act(async () => {
      loadMore.click();
    });
    expect(
      document.body.querySelector('[data-testid="github-pr-row-10"]'),
    ).toBeTruthy();
    expect(document.body.querySelector('[class*="prList"]')).toBeTruthy();

    await act(async () => {
      resolveNext({
        ...listPayload([pr({ number: 10 }), pr({ number: 11 })]),
        truncated: false,
        limit: 60,
      });
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="github-pr-row-11"]'),
    ).toBeTruthy();
  });

  it('falls back to document.execCommand for row copy actions when navigator.clipboard is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    const execCommand = vi.fn(() => true);
    const originalExecCommand = document.execCommand;
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
      writable: true,
    });
    try {
      workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
      mount();
      await flush();
      const moreBtn = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="github-pr-more-actions-42"]',
      )!;
      await act(async () => {
        moreBtn.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      await flush();
      const copyUrlItem = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.includes('Copy PR URL'));
      expect(copyUrlItem).toBeTruthy();
      await act(async () => {
        copyUrlItem!.click();
      });
      await flush();
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(
        document.body.querySelector('[data-testid="github-pr-feedback-42"]')
          ?.textContent,
      ).toContain('PR URL copied');
    } finally {
      if (originalExecCommand) {
        document.execCommand = originalExecCommand;
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('persists merged and closed states when binding a row to the current session', async () => {
    updateSessionMetadata.mockResolvedValue({});
    workspaceGitHubPullRequests.mockResolvedValue({
      ...listPayload([
        pr({
          number: 44,
          title: 'Merged PR',
          url: 'https://github.com/o/r/pull/44',
          state: 'merged',
        }),
        pr({
          number: 45,
          title: 'Closed PR',
          url: 'https://github.com/o/r/pull/45',
          state: 'closed',
        }),
      ]),
      truncated: false,
      limit: 30,
    });
    mount('en', undefined, { sessionId: 'sess-current' });
    await flush();

    const bindRow = async (number: number) => {
      const moreBtn = document.body.querySelector<HTMLButtonElement>(
        `[data-testid="github-pr-more-actions-${number}"]`,
      )!;
      await act(async () => {
        moreBtn.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      await flush();
      const bindItem = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.includes('Bind to current session'));
      expect(bindItem).toBeTruthy();
      await act(async () => {
        bindItem!.click();
      });
      await flush();
    };

    await bindRow(44);
    expect(updateSessionMetadata).toHaveBeenLastCalledWith('sess-current', {
      pr: {
        number: 44,
        url: 'https://github.com/o/r/pull/44',
        state: 'merged',
      },
    });

    await bindRow(45);
    expect(updateSessionMetadata).toHaveBeenLastCalledWith('sess-current', {
      pr: {
        number: 45,
        url: 'https://github.com/o/r/pull/45',
        state: 'closed',
      },
    });
  });

  it('debounces server search and queries the server after 400ms without pressing Enter', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    mount();
    await flush();
    expect(workspaceGitHubPullRequests).toHaveBeenCalledTimes(1);
    const searchInput = document.body.querySelector<HTMLInputElement>(
      '[data-testid="github-prs-search"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    const typeValue = async (value: string) => {
      await act(async () => {
        setter.call(searchInput, value);
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await typeValue('first');
    await typeValue('second');
    expect(workspaceGitHubPullRequests).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    await flush();
    expect(workspaceGitHubPullRequests).toHaveBeenCalledTimes(2);
    expect(workspaceGitHubPullRequests).toHaveBeenLastCalledWith({
      state: 'open',
      search: 'second',
      limit: 30,
      signal: expect.any(AbortSignal),
    });
    expect(
      workspaceGitHubPullRequests.mock.calls.filter(
        (call) =>
          (call[0] as { search?: string } | undefined)?.search === 'first',
      ),
    ).toHaveLength(0);
  });

  it('shows the local-only hint only for leading-dash queries and caps search length', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    mount();
    await flush();
    const searchInput = document.body.querySelector<HTMLInputElement>(
      '[data-testid="github-prs-search"]',
    )!;
    expect(searchInput.maxLength).toBe(256);
    expect(document.body.textContent).not.toContain('Leading "-" filters');
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(searchInput, 'a'.repeat(260));
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.textContent).not.toContain('Leading "-" filters');
    await act(async () => {
      setter.call(searchInput, '-exclude');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('Leading "-" filters');
  });

  it('localizes the Slice 2 filter bar and truncation controls in zh-CN', async () => {
    workspaceGitHubPullRequests.mockResolvedValue({
      ...listPayload([pr()]),
      truncated: true,
      limit: 30,
    });
    mount('zh-CN');
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('我的 PR');
    expect(text).toContain('需关注');
    expect(text).toContain('加载更多（最多 60 条）');
  });
  it('shows the updated timestamp and refreshes without blanking existing PRs', async () => {
    const initialFetchedAt = Date.now() - 120_000;
    let resolveRefresh!: (value: ReturnType<typeof listPayload>) => void;
    workspaceGitHubPullRequests
      .mockResolvedValueOnce(listPayload([pr()], true, initialFetchedAt))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );

    mount();
    await flush();

    expect(
      document.body.querySelector('[data-testid="github-prs-updated-at"]')
        ?.textContent,
    ).toContain('Updated 2 minutes ago');

    const refreshBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-refresh"]',
    )!;
    expect(refreshBtn).toBeTruthy();

    await act(async () => {
      refreshBtn.click();
    });

    expect(workspaceGitHubPullRequests).toHaveBeenLastCalledWith({
      refresh: true,
      signal: expect.any(AbortSignal),
    });
    expect(refreshBtn.disabled).toBe(true);
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(refreshBtn.textContent).toContain('Refreshing…');
    // Existing list must stay rendered while refreshing.
    expect(document.body.textContent).toContain('Fix the flaky test');

    const nextFetchedAt = Date.now();
    await act(async () => {
      resolveRefresh(
        listPayload(
          [pr(), pr({ number: 99, title: 'Newly opened PR' })],
          true,
          nextFetchedAt,
        ),
      );
      await Promise.resolve();
    });
    await flush();

    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.getAttribute('aria-busy')).toBeNull();
    expect(document.body.textContent).toContain('Newly opened PR');
    expect(
      document.body.querySelector('[data-testid="github-prs-updated-at"]')
        ?.textContent,
    ).toContain('Updated now');
  });

  it('keeps existing PRs visible and shows a non-blocking sanitized error banner when refresh fails', async () => {
    workspaceGitHubPullRequests
      .mockResolvedValueOnce(listPayload([pr()], true, Date.now() - 60_000))
      .mockRejectedValueOnce({
        body: {
          code: 'github_prs_failed',
          error: 'API rate limit exceeded for <workspace>',
        },
      })
      .mockResolvedValueOnce(
        listPayload(
          [pr(), pr({ number: 55, title: 'Recovered PR' })],
          true,
          Date.now(),
        ),
      );

    mount();
    await flush();

    const refreshBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-refresh"]',
    )!;
    await act(async () => {
      refreshBtn.click();
    });
    await flush();

    const banner = document.body.querySelector(
      '[data-testid="github-prs-refresh-error"]',
    );
    expect(banner?.getAttribute('role')).toBe('alert');
    expect(banner?.textContent).toContain('Failed to refresh pull requests');
    expect(
      banner?.querySelector('[data-testid="github-prs-error-detail"]')
        ?.textContent,
    ).toBe('API rate limit exceeded for <workspace>');
    // Existing PR remains visible beneath the banner.
    expect(document.body.textContent).toContain('Fix the flaky test');

    const retryBtn = banner?.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-retry"]',
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    await flush();

    expect(
      document.body.querySelector('[data-testid="github-prs-refresh-error"]'),
    ).toBeNull();
    expect(document.body.textContent).toContain('Recovered PR');
  });

  it('shows sanitized diagnostic text and a working retry button on initial load failure', async () => {
    workspaceGitHubPullRequests
      .mockRejectedValueOnce({
        body: {
          code: 'github_prs_failed',
          error:
            'gh: To get started with GitHub CLI, please run: gh auth login',
        },
      })
      .mockResolvedValueOnce(listPayload([pr()], true, Date.now()));

    mount();
    await flush();

    expect(document.body.textContent).toContain('Failed to load pull requests');
    expect(
      document.body.querySelector('[data-testid="github-prs-error-detail"]')
        ?.textContent,
    ).toBe('gh: To get started with GitHub CLI, please run: gh auth login');

    const retryBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-retry"]',
    )!;
    await act(async () => {
      retryBtn.click();
    });
    await flush();

    expect(workspaceGitHubPullRequests).toHaveBeenLastCalledWith({
      refresh: true,
      signal: expect.any(AbortSignal),
    });
    expect(document.body.textContent).toContain('Fix the flaky test');
  });

  it('shows sanitized detail and retry button when gh CLI is unavailable', async () => {
    workspaceGitHubPullRequests
      .mockRejectedValueOnce({
        body: {
          code: 'github_cli_unavailable',
          error: 'gh binary missing on host',
        },
      })
      .mockResolvedValueOnce(listPayload([pr()], true, Date.now()));

    mount();
    await flush();

    expect(document.body.textContent).toContain(
      'GitHub CLI (gh) is not installed',
    );
    expect(
      document.body.querySelector('[data-testid="github-prs-error-detail"]')
        ?.textContent,
    ).toBe('gh binary missing on host');

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="github-prs-retry"]')!
        .click();
    });
    await flush();

    expect(document.body.textContent).toContain('Fix the flaky test');
  });

  it('keeps the toolbar and refresh action available on an empty PR list', async () => {
    workspaceGitHubPullRequests
      .mockResolvedValueOnce(listPayload([], true, Date.now() - 60_000))
      .mockResolvedValueOnce(listPayload([pr()], true, Date.now()));

    mount();
    await flush();

    expect(document.body.textContent).toContain('No open pull requests');
    const refreshBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-refresh"]',
    )!;
    expect(refreshBtn).toBeTruthy();

    await act(async () => {
      refreshBtn.click();
    });
    await flush();

    expect(document.body.textContent).toContain('Fix the flaky test');
  });

  it('aborts an in-flight pull requests fetch when unmounted', async () => {
    let observedSignal: AbortSignal | undefined;
    workspaceGitHubPullRequests.mockImplementationOnce(
      (opts?: { signal?: AbortSignal }) => {
        observedSignal = opts?.signal;
        return new Promise(() => {});
      },
    );

    mount();
    await flush();

    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    act(() => root.unmount());
    expect(observedSignal?.aborted).toBe(true);
  });

  it('localizes the toolbar labels in zh-CN', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([pr()], true, Date.now() - 120_000),
    );
    mount('zh-CN');
    await flush();

    expect(
      document.body.querySelector('[data-testid="github-prs-updated-at"]')
        ?.textContent,
    ).toContain('更新于');
    expect(
      document.body.querySelector('[data-testid="github-prs-refresh"]')
        ?.textContent,
    ).toBe('刷新');
  });

  it('shows github_cli_unavailable guidance once when a legacy canned sentence is present', async () => {
    workspaceGitHubPullRequests.mockRejectedValueOnce({
      body: {
        code: 'github_cli_unavailable',
        error:
          'The GitHub CLI (gh) is not installed on the daemon host; install it and run `gh auth login`.',
      },
    });
    mount();
    await flush();

    const state = document.body.querySelector(
      '[data-testid="github-prs-error-state"]',
    );
    expect(
      state?.textContent?.match(/The GitHub CLI \(gh\) is not installed/g),
    ).toHaveLength(1);
    expect(
      state?.querySelector('[data-testid="github-prs-error-detail"]'),
    ).toBeNull();
  });

  it('shows github_cli_unavailable guidance once in the refresh error banner', async () => {
    workspaceGitHubPullRequests
      .mockResolvedValueOnce(listPayload([pr()], true, Date.now() - 60_000))
      .mockRejectedValueOnce({
        body: {
          code: 'github_cli_unavailable',
          error:
            'The GitHub CLI (gh) is not installed on the daemon host; install it and run `gh auth login`.',
        },
      });
    mount();
    await flush();

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="github-prs-refresh"]')!
        .click();
    });
    await flush();

    const banner = document.body.querySelector(
      '[data-testid="github-prs-refresh-error"]',
    );
    expect(banner?.getAttribute('role')).toBe('alert');
    expect(
      banner?.textContent?.match(/The GitHub CLI \(gh\) is not installed/g),
    ).toHaveLength(1);
    expect(
      banner?.querySelector('[data-testid="github-prs-error-detail"]'),
    ).toBeNull();
    expect(document.body.textContent).toContain('Fix the flaky test');
  });

  it('hides the toolbar and omits the refresh flag on a legacy daemon', async () => {
    mockCapabilities.features = [];
    workspaceGitHubPullRequests
      .mockRejectedValueOnce({
        body: { code: 'github_prs_failed', error: 'boom' },
      })
      .mockResolvedValueOnce(listPayload([pr()], true));

    mount();
    await flush();

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="github-prs-retry"]')!
        .click();
    });
    await flush();

    expect(workspaceGitHubPullRequests).toHaveBeenLastCalledWith({
      signal: expect.any(AbortSignal),
    });
    expect(
      document.body.querySelector('[data-testid="github-prs-refresh"]'),
    ).toBeNull();
    expect(
      document.body.querySelector('[data-testid="github-prs-toolbar"]'),
    ).toBeNull();
    expect(document.body.textContent).toContain('Fix the flaky test');
  });

  it('keeps the + New PR shortcut on a legacy daemon while hiding refresh and timestamp', async () => {
    mockCapabilities.features = [];
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()], true));
    const onCreatePr = vi.fn();
    mount('en', undefined, { onCreatePr });
    await flush();

    expect(
      document.body.querySelector('[data-testid="github-prs-toolbar"]'),
    ).toBeTruthy();
    expect(
      document.body.querySelector('[data-testid="prs-new-pr-button"]'),
    ).toBeTruthy();
    expect(
      document.body.querySelector('[data-testid="github-prs-refresh"]'),
    ).toBeNull();
    expect(
      document.body
        .querySelector('[data-testid="github-prs-updated-at"]')
        ?.textContent?.trim(),
    ).toBe('');
  });

  it('opens the in-app detail view when clicking a PR row and returns without re-fetching the list', async () => {
    const upper = pr({ baseRefName: 'main' });
    const lower = pr({
      number: 41,
      url: 'https://github.com/o/r/pull/41',
      headRefName: 'lower',
      baseRefName: 'main',
    });
    listWorkspaceSessions.mockResolvedValueOnce([
      {
        sessionId: 'multi',
        workspaceCwd: '/repo',
        prs: [
          { ...lower, source: 'worktree' },
          {
            ...upper,
            source: 'create',
            dependsOnPrs: [{ number: lower.number, url: lower.url }],
          },
        ],
      },
    ]);
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([lower, upper]));
    workspaceGitHubPullRequestFiles.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      number: 42,
      files: [{ path: 'src/flaky.test.ts', additions: 5, deletions: 2 }],
      hiddenCount: 0,
      additions: 5,
      deletions: 2,
      headSha: '1234567890',
    });
    const onSubtitleChange = vi.fn();
    mount('en', onSubtitleChange);
    await flush();

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="pr-row-42"]')!
        .click();
    });
    await flush();

    expect(
      document.querySelector('[data-testid="pr-detail-view"]'),
    ).toBeTruthy();
    expect(document.body.textContent).toContain('src/flaky.test.ts');
    expect(
      container
        .querySelector('[data-testid="pr-detail-diffs"] a')
        ?.getAttribute('href'),
    ).toBe('https://github.com/o/r/pull/42/files');
    expect(
      container.querySelector('a[href*="/compare/"]')?.getAttribute('href'),
    ).toBe(
      'https://github.com/o/r/compare/refs/pull/41/head...refs/pull/42/head',
    );
    expect(listWorkspaceSessions).toHaveBeenCalledTimes(1);
    expect(onSubtitleChange).toHaveBeenLastCalledWith('#42');
    expect(document.activeElement).toBe(
      document.querySelector('[data-testid="pr-detail-back"]'),
    );

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="pr-detail-back"]')!
        .click();
    });
    await flush();

    expect(document.querySelector('[data-testid="pr-detail-view"]')).toBeNull();
    expect(document.querySelector('[data-testid="pr-row-42"]')).toBeTruthy();
    expect(document.activeElement).toBe(
      document.querySelector('[data-testid="pr-row-42"]'),
    );
    expect(workspaceGitHubPullRequests).toHaveBeenCalledTimes(1);
  });

  it.each([
    { truncated: true, expectCompare: true },
    { truncated: false, expectCompare: false },
  ])(
    'handles an omitted upstream when the default PR list is truncated=$truncated',
    async ({ truncated, expectCompare }) => {
      const upper = pr({ baseRefName: 'main' });
      const lower = pr({
        number: 41,
        url: 'https://github.com/o/r/pull/41',
        headRefName: 'lower',
        baseRefName: 'main',
      });
      listWorkspaceSessions.mockResolvedValueOnce([
        {
          sessionId: 'multi',
          workspaceCwd: '/repo',
          prs: [
            { ...lower, source: 'worktree' },
            {
              ...upper,
              source: 'create',
              dependsOnPrs: [{ number: lower.number, url: lower.url }],
            },
          ],
        },
      ]);
      workspaceGitHubPullRequests.mockResolvedValue({
        ...listPayload([upper]),
        truncated,
        limit: 30,
      });
      workspaceGitHubPullRequestFiles.mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        available: true,
        number: 42,
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '1234567890',
      });
      mount();
      await flush();

      await act(async () => {
        document
          .querySelector<HTMLButtonElement>('[data-testid="pr-row-42"]')!
          .click();
      });
      await flush();

      expect(
        container.querySelector('a[href*="/compare/"]')?.getAttribute('href') ??
          null,
      ).toBe(
        expectCompare
          ? 'https://github.com/o/r/compare/refs/pull/41/head...refs/pull/42/head'
          : null,
      );
    },
  );

  it('renders a + New PR shortcut in both populated and empty PR lists when onCreatePr is provided', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([]));
    const onCreatePr = vi.fn();
    mount('en', undefined, { onCreatePr });
    await flush();

    const newPrBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="prs-new-pr-button"]',
    );
    expect(newPrBtn).toBeTruthy();
    expect(newPrBtn?.textContent).toContain('New PR');
    expect(newPrBtn?.getAttribute('aria-label')).toBeNull();
    expect(
      newPrBtn?.getAttribute('aria-label') ?? newPrBtn?.textContent ?? '',
    ).toContain('New PR');
    await act(async () => {
      newPrBtn!.click();
    });
    expect(onCreatePr).toHaveBeenCalledTimes(1);
  });

  it('keeps the + New PR shortcut mounted while a filter refresh is pending', async () => {
    workspaceGitHubPullRequests.mockResolvedValueOnce(listPayload([pr()]));
    const onCreatePr = vi.fn();
    mount('en', undefined, { onCreatePr });
    await flush();

    let resolveRefresh!: (value: ReturnType<typeof listPayload>) => void;
    const refresh = new Promise<ReturnType<typeof listPayload>>((resolve) => {
      resolveRefresh = resolve;
    });
    workspaceGitHubPullRequests.mockImplementationOnce(() => refresh);

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="github-prs-state-merged"]',
        )!
        .click();
    });
    expect(
      document.querySelector('[data-testid="prs-new-pr-button"]'),
    ).toBeTruthy();

    await act(async () => {
      resolveRefresh(listPayload([]));
      await refresh;
    });
    await flush();
    expect(
      document.querySelector('[data-testid="prs-new-pr-button"]'),
    ).toBeTruthy();
  });

  it('omits the + New PR shortcut when onCreatePr is not provided', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    mount();
    await flush();

    expect(
      document.querySelector('[data-testid="prs-new-pr-button"]'),
    ).toBeNull();
  });

  it('omits the + New PR shortcut when the workspace is unavailable', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([], false));
    mount('en', undefined, { onCreatePr: vi.fn() });
    await flush();

    expect(
      document.querySelector('[data-testid="prs-new-pr-button"]'),
    ).toBeNull();
  });
});
