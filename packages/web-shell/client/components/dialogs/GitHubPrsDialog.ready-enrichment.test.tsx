// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonGitHubPullRequest } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const {
  workspaceGitHubPullRequests,
  listWorkspaceSessions,
  listPrLinks,
  workspaceClient,
  workspaceActions,
} = vi.hoisted(() => {
  const workspaceGitHubPullRequests = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const listPrLinks = vi.fn();
  const workspaceClient = {
    workspaceByCwd: () => ({
      workspaceGitHubPullRequests,
      workspaceGitHubPullRequestFiles: vi.fn(),
      updateSessionMetadata: vi.fn(),
      listWorkspaceSessions,
    }),
  };
  const workspaceActions = { listPrLinks };
  return {
    workspaceGitHubPullRequests,
    listWorkspaceSessions,
    listPrLinks,
    workspaceClient,
    workspaceActions,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: { features: ['workspace_github_prs_refresh'] },
  }),
}));

const { GitHubPrsContent } = await import('./GitHubPrsDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('GitHubPrsDialog wire & activity enrichment', () => {
  it('routes conflicting and verification-failed PRs to Needs attention, isolates clean PRs in Ready to merge, and resets ready_to_merge on state change', async () => {
    const HEAD_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const HEAD_B = 'b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3';
    const HEAD_C = 'c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
    const HEAD_D = 'd4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5';
    const SAME_TS = '2026-12-19T00:05:00Z';

    const openPrs: DaemonGitHubPullRequest[] = [
      {
        number: 501,
        title: 'Clean merge-ready PR',
        url: 'https://github.com/o/r/pull/501',
        author: 'alice',
        headRefName: 'feat/ready',
        baseRefName: 'main',
        headSha: HEAD_A,
        mergeable: 'mergeable',
        state: 'open',
        reviewDecision: 'approved',
        checks: 'passing',
        updatedAt: 1_700_000_400,
      },
      {
        number: 502,
        title: 'Conflicting PR from wire list',
        url: 'https://github.com/o/r/pull/502',
        author: 'bob',
        headRefName: 'feat/conflict',
        baseRefName: 'main',
        headSha: HEAD_B,
        mergeable: 'conflicting',
        state: 'open',
        reviewDecision: 'approved',
        checks: 'passing',
        updatedAt: 1_700_000_300,
      },
      {
        number: 503,
        title: 'Session-linked verification failed PR',
        url: 'https://github.com/o/r/pull/503',
        author: 'carol',
        headRefName: 'feat/verify-fail',
        baseRefName: 'main',
        headSha: HEAD_C,
        mergeable: 'mergeable',
        state: 'open',
        reviewDecision: 'approved',
        checks: 'passing',
        updatedAt: 1_700_000_200,
      },
      {
        number: 504,
        title: 'Unbound PR enriched server-side from PR watch store',
        url: 'https://github.com/o/r/pull/504',
        author: 'dave',
        headRefName: 'feat/unbound-verify-fail',
        baseRefName: 'main',
        headSha: HEAD_D,
        mergeable: 'mergeable',
        state: 'open',
        reviewDecision: 'approved',
        checks: 'passing',
        updatedAt: 1_700_000_100,
        verification: {
          status: 'failed',
          headSha: HEAD_D.slice(0, 7),
          updatedAt: SAME_TS,
        },
      },
    ];

    workspaceGitHubPullRequests.mockImplementation(
      async (query?: { state?: string }) => ({
        v: 1,
        workspaceCwd: '/repo',
        available: true,
        pullRequests:
          query?.state === 'merged'
            ? [
                {
                  ...openPrs[0]!,
                  number: 600,
                  title: 'Already merged PR',
                  state: 'merged',
                },
              ]
            : openPrs,
      }),
    );
    // Realistic production payload: stripped legacy /pr-links entry and full /sessions entry share identical observedAt.
    listPrLinks.mockResolvedValue({
      partial: false,
      links: [
        {
          url: 'https://github.com/o/r/pull/503',
          sessionId: 'sess-503',
          kind: 'binding',
          role: 'fix',
          activity: {
            observedAt: SAME_TS,
            checks: 'passing',
            mergeable: 'mergeable',
          },
        },
      ],
    });
    listWorkspaceSessions.mockResolvedValue([
      {
        sessionId: 'sess-503',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 503,
            url: 'https://github.com/o/r/pull/503',
            state: 'open',
            activity: {
              observedAt: SAME_TS,
              headSha: HEAD_C,
              checks: 'passing',
              mergeable: 'mergeable',
              unresolvedReviewThreads: 1,
              verification: {
                status: 'failed',
                headSha: HEAD_C.slice(0, 7),
                updatedAt: SAME_TS,
              },
            },
          },
        ],
      },
    ]);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <GitHubPrsContent workspaceCwd="/repo" />
        </I18nProvider>,
      );
    });
    await flush();

    // Badges render directly on affected rows (wire conflict, equal-timestamp session verification, and unbound server-enriched verification).
    expect(
      container.querySelector('[data-testid="github-pr-conflict-badge-502"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="github-pr-verification-failed-badge-503"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="github-pr-verification-failed-badge-504"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="github-pr-conflict-badge-501"]'),
    ).toBeNull();

    // Ready to merge isolates only PR #501 (count = 1).
    const readyFilter = container.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-filter-ready_to_merge"]',
    )!;
    expect(readyFilter.textContent).toContain('1');
    act(() => readyFilter.click());
    await flush();
    expect(
      Array.from(
        container.querySelectorAll('[data-testid^="github-pr-row-"]'),
      ).map((el) => el.getAttribute('data-testid')),
    ).toEqual(['github-pr-row-501']);

    // Needs attention includes #502 (conflicting), #503 (session verification failed), and #504 (unbound watch-store verification failed).
    const attentionFilter = container.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-filter-attention"]',
    )!;
    expect(attentionFilter.textContent).toContain('3');
    act(() => attentionFilter.click());
    await flush();
    expect(
      Array.from(
        container.querySelectorAll('[data-testid^="github-pr-row-"]'),
      ).map((el) => el.getAttribute('data-testid')),
    ).toEqual(['github-pr-row-502', 'github-pr-row-503', 'github-pr-row-504']);

    // Switching from ready_to_merge to Merged state resets quickFilter to all so merged PRs stay visible.
    act(() => readyFilter.click());
    await flush();
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="github-prs-state-merged"]',
        )!
        .click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="github-pr-row-600"]'),
    ).not.toBeNull();
  });
});
