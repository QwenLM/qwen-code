// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PrLinkOpenerContext } from '../pr-panel/pr-link';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const {
  workspaceGitDiff,
  workspaceGitHubPullRequests,
  workspaceGitHubPullRequestFiles,
  workspaceJsonRequest,
  workspaceClient,
  mockState,
} = vi.hoisted(() => {
  const workspaceGitDiff = vi.fn();
  const workspaceGitHubPullRequests = vi.fn();
  const workspaceGitHubPullRequestFiles = vi.fn();
  const workspaceJsonRequest = vi.fn();
  const workspaceClient = {
    btwSession: vi.fn(),
    workspaceJsonRequest,
    workspaceByCwd: () => ({
      workspaceGitDiff,
      workspaceGitDiffFile: vi.fn(),
      workspaceGitLog: vi.fn(),
      workspaceGitCommitDetail: vi.fn(),
      workspaceGitHubPullRequests,
      workspaceGitHubPullRequestFiles,
      workspaceGitCommit: vi.fn(),
      workspaceGitPush: vi.fn(),
      workspaceGitBranches: vi.fn(),
      workspaceGitHubDefaultBranch: vi.fn(),
      workspaceGitHubPullRequestTemplate: vi.fn(),
      workspaceGit: vi.fn(),
      workspaceGitHubCreatePullRequest: vi.fn(),
      updateSessionMetadata: vi.fn(),
      workspaceGitWorktrees: vi.fn(),
      workspaceGitWorktreeStatus: vi.fn(),
      workspaceGitRemoveWorktree: vi.fn(),
      listWorkspaceSessions: vi.fn(),
    }),
  };
  const mockState = { capabilities: undefined as unknown };
  return {
    workspaceGitDiff,
    workspaceGitHubPullRequests,
    workspaceGitHubPullRequestFiles,
    workspaceJsonRequest,
    workspaceClient,
    mockState,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: workspaceClient,
      capabilities: mockState.capabilities,
    }),
  };
});

const { GitDialog } = await import('./GitDialog');

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  mockState.capabilities = undefined;
});

describe('GitDialog PR worktree cwd isolation', () => {
  it('omits worktree gitCwd for PR detail, decision, and panel handoff while preserving it for Changes', async () => {
    mockState.capabilities = {
      features: ['workspace_github_prs', 'workspace_github_pr_decision'],
    };
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      pullRequests: [],
      fetchedAt: 1_800_000_000,
    });
    workspaceGitHubPullRequestFiles.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      files: [],
      fetchedAt: 1_800_000_000,
    });
    workspaceJsonRequest.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      fetchedAt: 1_800_000_000,
      decision: null,
    });
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });

    const openPrLink = vi.fn(() => true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <PrLinkOpenerContext.Provider value={openPrLink}>
            <GitDialog
              workspaceCwd="/repo"
              gitCwd="/repo/.qwen/worktrees/bold-pine-e7c34d"
              sessionId="sess-live"
              initialView="prs"
              initialPrNumber={21553}
              initialPrUrl="https://github.com/QwenLM/qwen-code/pull/21553"
              onClose={vi.fn()}
            />
          </PrLinkOpenerContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();
    await flush();

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      21553,
      undefined,
      undefined,
      'github.com/QwenLM/qwen-code',
    );
    const decisionCall = workspaceJsonRequest.mock.calls.find(
      (call) => typeof call[1] === 'string' && call[1].includes('/decision'),
    );
    expect(decisionCall).toBeDefined();
    expect(decisionCall?.[1]).toBe(
      '/github/prs/21553/decision?repo=github.com%2FQwenLM%2Fqwen-code',
    );

    const openInPanel = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="pr-detail-open-in-panel"]',
    );
    expect(openInPanel).not.toBeNull();
    await act(async () => {
      openInPanel!.click();
    });
    expect(openPrLink).toHaveBeenCalledWith(
      expect.objectContaining({
        prNumber: 21553,
        prUrl: 'https://github.com/QwenLM/qwen-code/pull/21553',
        workspaceCwd: '/repo',
      }),
    );
    const panelRequest = openPrLink.mock.calls[0]?.[0] as
      | Record<string, unknown>
      | undefined;
    expect(panelRequest?.gitCwd).toBeUndefined();
    expect(panelRequest?.gitSessionId).toBeUndefined();

    await act(async () => {
      document.getElementById('git-dialog-tab-diff')!.click();
    });
    await flush();
    expect(workspaceGitDiff).toHaveBeenCalledWith(
      '/repo/.qwen/worktrees/bold-pine-e7c34d',
      'sess-live',
    );
  });
});
