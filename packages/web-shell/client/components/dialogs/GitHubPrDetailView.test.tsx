// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonGitHubPrDecisionResponse,
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestFiles,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type TauriWindow = { __TAURI__?: { core?: { invoke?: unknown } } };

const {
  workspaceGitHubPullRequestFiles,
  workspaceJsonRequest,
  workspaceMockState,
  workspaceClient,
} = vi.hoisted(() => {
  const workspaceGitHubPullRequestFiles = vi.fn();
  const workspaceJsonRequest = vi.fn();
  const workspaceMockState = { features: [] as string[] };
  const workspaceClient = {
    workspaceByCwd: () => ({ workspaceGitHubPullRequestFiles }),
    workspaceJsonRequest,
  };
  return {
    workspaceGitHubPullRequestFiles,
    workspaceJsonRequest,
    workspaceMockState,
    workspaceClient,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: { features: workspaceMockState.features },
  }),
}));

const { GitHubPrDetailView } = await import('./GitHubPrDetailView');

let container: HTMLDivElement;
let root: Root;

const NOW_SECONDS = 1_800_000_000;

function samplePr(
  overrides: Partial<DaemonGitHubPullRequest> = {},
): DaemonGitHubPullRequest {
  return {
    number: 108,
    title:
      'feat(web-shell): add in-app pull request detail view with full untruncated title wrapping',
    url: 'https://github.com/o/r/pull/108',
    author: 'octocat',
    headRefName: 'feat/pr-detail-drawer',
    baseRefName: 'main',
    state: 'open',
    reviewDecision: 'approved',
    checks: 'passing',
    updatedAt: NOW_SECONDS - 300,
    ...overrides,
  };
}

function filesPayload(
  overrides: Partial<DaemonGitHubPullRequestFiles> = {},
): DaemonGitHubPullRequestFiles {
  return {
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    files: [
      {
        path: 'packages/core/src/utils/github-pr-template.ts',
        additions: 120,
        deletions: 0,
      },
      {
        path: 'packages/serve/src/routes/workspace-github-prs.ts',
        additions: 42,
        deletions: 6,
      },
      { path: 'packages/web-shell/old-unused.ts', additions: 0, deletions: 35 },
      { path: 'assets/logo.png', additions: 0, deletions: 0 },
    ],
    hiddenCount: 0,
    additions: 162,
    deletions: 41,
    headSha: 'abcdef1234567890',
    ...overrides,
  };
}

function mount(
  props: {
    pr?: DaemonGitHubPullRequest;
    language?: WebShellLanguage;
    onBack?: () => void;
    extraActions?: React.ReactNode;
    extraSections?: React.ReactNode;
  } = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onBack = props.onBack ?? vi.fn();
  act(() => {
    root.render(
      <I18nProvider language={props.language ?? 'en'}>
        <GitHubPrDetailView
          pr={props.pr ?? samplePr()}
          workspaceCwd="/repo"
          now={NOW_SECONDS}
          onBack={onBack}
          extraActions={props.extraActions}
          extraSections={props.extraSections}
        />
      </I18nProvider>,
    );
  });
  return { onBack };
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
  workspaceMockState.features = [];
  vi.clearAllMocks();
});

describe('GitHubPrDetailView', () => {
  it('renders full metadata, branch flow, changed file summary, status badges, and headSha', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      filesPayload({ hiddenCount: 12 }),
    );
    const { onBack } = mount();
    await flush();

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      108,
      undefined,
      undefined,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('#108');
    expect(text).toContain(
      'feat(web-shell): add in-app pull request detail view with full untruncated title wrapping',
    );
    expect(
      container.querySelector('[data-testid="pr-detail-state"]')?.textContent,
    ).toBe('Open');
    expect(text).toContain('feat/pr-detail-drawer');
    expect(text).toContain('main');
    expect(text).toContain('@octocat');
    expect(text).toContain('Approved');
    expect(text).toContain('Checks passing');
    expect(text).toContain('16 files');
    expect(text).toContain('+162');
    expect(text).toContain('−41');
    expect(
      container.querySelector('[data-testid="pr-detail-head-sha"]')
        ?.textContent,
    ).toBe('abcdef1');
    expect(
      container.querySelector('[data-testid="pr-detail-files-truncated"]')
        ?.textContent,
    ).toContain('+12 more files');

    const badges = Array.from(
      container.querySelectorAll(
        '[data-testid="pr-detail-file-row"] [role="img"]',
      ),
    ).map((el) => [el.textContent, el.getAttribute('aria-label')]);
    expect(badges).toEqual([
      ['+', 'Additions only'],
      ['±', 'Modified'],
      ['−', 'Deletions only'],
      ['•', 'No line diff'],
    ]);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pr-detail-back"]')!
        .click();
    });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('omits an unsafe head branch from the branch flow', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue(filesPayload());
    mount({
      pr: samplePr({ headRefName: 'feat/\u3164spoof', baseRefName: 'main' }),
    });
    await flush();
    expect(
      container.querySelector('[data-testid="pr-detail-branches"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('\u3164');
  });

  it('keeps a safe head while omitting an unsafe base branch', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue(filesPayload());
    mount({
      pr: samplePr({ headRefName: 'feat/child', baseRefName: 'main\u3164' }),
    });
    await flush();
    const branches = container.querySelector(
      '[data-testid="pr-detail-branches"]',
    )?.textContent;
    expect(branches).toContain('feat/child');
    expect(branches).not.toContain('\u3164');
  });

  it('filters changed files by path and supports clearing the filter', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue(filesPayload());
    mount();
    await flush();

    const filterInput = container.querySelector<HTMLInputElement>(
      '[data-testid="pr-detail-file-filter"]',
    )!;
    expect(
      container.querySelectorAll('[data-testid="pr-detail-file-row"]'),
    ).toHaveLength(4);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(filterInput, 'workspace-github');
      filterInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      container.querySelectorAll('[data-testid="pr-detail-file-row"]'),
    ).toHaveLength(1);
    expect(container.textContent).toContain('1 of 4 shown');

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(filterInput, 'nonexistent-file-xyz');
      filterInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain(
      'No changed files match that path filter.',
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Clear file filter"]',
        )!
        .click();
    });
    expect(
      container.querySelectorAll('[data-testid="pr-detail-file-row"]'),
    ).toHaveLength(4);
  });

  it('handles unavailable and error + retry states', async () => {
    workspaceGitHubPullRequestFiles
      .mockRejectedValueOnce({ body: { error: 'rate limit exceeded' } })
      .mockResolvedValueOnce(filesPayload());
    mount();
    await flush();

    expect(container.textContent).toContain('Failed to load changed files.');
    expect(container.textContent).toContain('rate limit exceeded');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-detail-files-retry"]',
        )!
        .click();
    });
    await flush();

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(
      container.querySelectorAll('[data-testid="pr-detail-file-row"]'),
    ).toHaveLength(4);
  });

  it('shows gh install guidance and suppresses raw detail for github_cli_unavailable', async () => {
    workspaceGitHubPullRequestFiles.mockRejectedValue({
      body: {
        code: 'github_cli_unavailable',
        error: 'raw /secret/path from gh',
      },
    });
    mount();
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      'The GitHub CLI (gh) is not installed',
    );
    expect(alert?.textContent).not.toContain('/secret/path');
    expect(alert?.textContent).not.toContain('github_cli_unavailable');
  });

  it('scopes filter counter and no-match copy to loaded files when files are truncated', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      filesPayload({ hiddenCount: 12 }),
    );
    mount();
    await flush();

    const filterInput = container.querySelector<HTMLInputElement>(
      '[data-testid="pr-detail-file-filter"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(filterInput, 'hidden-only-file');
      filterInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(container.textContent).toContain('0 of 4 loaded shown');
    expect(container.textContent).toContain(
      'No loaded changed files match that path filter.',
    );
    expect(container.textContent).not.toContain(
      'No changed files match that path filter.',
    );
  });

  it.each([
    ['open', 'Open'],
    ['draft', 'Draft'],
    ['merged', 'Merged'],
    ['closed', 'Closed'],
  ] as const)(
    'renders the %s PR state badge with its own label',
    async (state, label) => {
      workspaceGitHubPullRequestFiles.mockResolvedValue(
        filesPayload({ files: [], additions: 0, deletions: 0 }),
      );
      mount({ pr: samplePr({ state }) });
      await flush();

      expect(
        container.querySelector('[data-testid="pr-detail-state"]')?.textContent,
      ).toBe(label);
    },
  );

  it('renders unavailable state when daemon reports available:false', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      filesPayload({ available: false, files: [] }),
    );
    mount();
    await flush();

    expect(container.textContent).toContain(
      'Changed files are unavailable for this workspace.',
    );
  });

  it('renders Draft, Merged, and Closed PR states, extension slots, and zh-CN copy', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      filesPayload({ files: [], additions: 0, deletions: 0 }),
    );
    mount({
      pr: samplePr({
        state: 'merged',
        reviewDecision: 'changes_requested',
        checks: 'failing',
      }),
      language: 'zh-CN',
      extraActions: <button type="button">Update branch</button>,
      extraSections: <div data-testid="discussion-slot">Discussion panel</div>,
    });
    await flush();

    expect(container.textContent).toContain('返回列表');
    expect(container.textContent).toContain('在 GitHub 打开');
    expect(container.textContent).toContain('已合并');
    expect(container.textContent).toContain('改动文件');
    expect(container.textContent).toContain('Update branch');
    expect(
      container.querySelector('[data-testid="discussion-slot"]')?.textContent,
    ).toBe('Discussion panel');
  });

  it('routes Open on GitHub through the Tauri desktop opener when present', async () => {
    workspaceGitHubPullRequestFiles.mockResolvedValue(filesPayload());
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    mount();
    await flush();

    const link = container.querySelector<HTMLAnchorElement>(
      '[data-testid="pr-detail-open-github"]',
    )!;
    expect(link.href).toBe('https://github.com/o/r/pull/108');
    let event: MouseEvent | undefined;
    await act(async () => {
      event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
    });
    expect(event?.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/o/r/pull/108',
    });
  });

  it('syncs the PR state badge from live decision updates after close', async () => {
    const decisionResponse = (
      state: 'open' | 'closed',
    ): DaemonGitHubPrDecisionResponse => ({
      v: 1,
      workspaceCwd: '/repo',
      fetchedAt: NOW_SECONDS * 1000,
      decision: {
        viewerPermission: 'maintain',
        number: 108,
        url: 'https://github.com/o/r/pull/108',
        title: 'Close me',
        state,
        isDraft: false,
        author: 'octocat',
        headSha: 'abcdef1234567890abcdef1234567890abcdef12',
        headRefName: 'feat/pr-detail-drawer',
        baseRefName: 'main',
        labels: [],
        mergeable: 'mergeable',
        mergeStateStatus: 'blocked',
        allowedMergeMethods: ['squash'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        checks: {
          items: [],
          overall: 'passing',
          passingCount: 0,
          failingCount: 0,
          pendingCount: 0,
          skippedCount: 0,
          totalCount: 0,
        },
        reviewDecision: null,
        approvedBy: [],
        approvedByTotal: 0,
        blockingReviews: [],
        unresolvedReviewThreads: 0,
        recentComments: [],
      },
      automationReports: [],
    });
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      filesPayload({ files: [], additions: 0, deletions: 0 }),
    );
    workspaceMockState.features = [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
    ];
    workspaceJsonRequest
      .mockResolvedValueOnce(decisionResponse('open'))
      .mockResolvedValueOnce({
        action: 'close',
        state: 'closed',
        isDraft: false,
      })
      .mockResolvedValueOnce(decisionResponse('closed'));
    mount();
    await flush();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-detail-state"]')?.textContent,
    ).toBe('Open');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-decision-close-btn"]',
        )!
        .click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-decision-close-confirm-btn"]',
        )!
        .click();
      await Promise.resolve();
    });
    await flush();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-detail-state"]')?.textContent,
    ).toBe('Closed');
    expect(
      container.querySelector('[data-testid="pr-decision-reopen-btn"]'),
    ).not.toBeNull();
  });
});
