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
const { workspaceGitHubPullRequests, workspaceClient, mockCapabilities } =
  vi.hoisted(() => {
    const workspaceGitHubPullRequests = vi.fn();
    const workspaceClient = {
      workspaceByCwd: () => ({ workspaceGitHubPullRequests }),
    };
    const mockCapabilities: { features: string[] } = {
      features: ['workspace_github_prs_refresh'],
    };
    return { workspaceGitHubPullRequests, workspaceClient, mockCapabilities };
  });

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: workspaceClient,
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
    onActionTriggered?: () => void;
  },
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const content = (
    <GitHubPrsContent
      workspaceCwd="/repo"
      onSubtitleChange={onSubtitleChange}
      onActionTriggered={options?.onActionTriggered}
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
    expect(buttons[1]?.className).toContain('prominent');

    await act(async () => {
      buttons[1]!.click();
      await Promise.resolve();
    });
    expect(onActionTriggered).toHaveBeenCalledTimes(1);
    expect(startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/43',
      workspaceCwd: '/repo',
      sessionTitle: 'Watch PR #43',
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
});
