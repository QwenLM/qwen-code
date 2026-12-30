// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { DaemonGitHubPullRequest } from '@qwen-code/sdk/daemon';
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  flush,
  testState,
} from './test/app-fixture';
import {
  makeSampleDecisionResponse,
  makeSampleFilesPayload,
} from './test/pr-panel-fixtures';

function pr(
  overrides: Partial<DaemonGitHubPullRequest> = {},
): DaemonGitHubPullRequest {
  return {
    number: 21553,
    title: 'PR one',
    url: 'https://github.com/QwenLM/qwen-code/pull/21553',
    author: 'wenshao',
    headRefName: 'feat/one',
    state: 'open',
    reviewDecision: 'approved',
    checks: 'passing',
    updatedAt: 1_800_000_000,
    ...overrides,
  };
}

interface WorkspacePrApi {
  workspaceGitHubPullRequests: ReturnType<typeof vi.fn>;
  workspaceGitHubPullRequestFiles: ReturnType<typeof vi.fn>;
  updateSessionMetadata: ReturnType<typeof vi.fn>;
  listWorkspaceSessions: ReturnType<typeof vi.fn>;
}

function installPrMocks(
  prsByCwd: Record<string, DaemonGitHubPullRequest[]>,
): Map<string, WorkspacePrApi> {
  const apis = new Map<string, WorkspacePrApi>();
  const apiFor = (cwd: string): WorkspacePrApi => {
    let api = apis.get(cwd);
    if (!api) {
      api = {
        workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: cwd,
          available: true,
          fetchedAt: 1_800_000_000,
          pullRequests: prsByCwd[cwd] ?? [],
        }),
        workspaceGitHubPullRequestFiles: vi
          .fn()
          .mockResolvedValue(makeSampleFilesPayload({ workspaceCwd: cwd })),
        updateSessionMetadata: vi.fn().mockResolvedValue({
          sessionId: 'session-a',
          prs: [],
        }),
        listWorkspaceSessions: vi.fn().mockResolvedValue([]),
      };
      apis.set(cwd, api);
    }
    return api;
  };

  const originalByCwd =
    mockWorkspace.client.workspaceByCwd.getMockImplementation();
  mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
    ...(originalByCwd?.(cwd) as Record<string, unknown>),
    ...apiFor(cwd),
  }));

  mockWorkspace.client.workspaceJsonRequest.mockImplementation(
    async (_selector: string, path: string) => {
      const match = /^\/github\/prs\/(\d+)\/decision(?:\?|$)/.exec(path);
      if (!match) {
        throw new Error(`Unexpected workspaceJsonRequest: ${path}`);
      }
      const number = Number(match[1]);
      const url = `https://github.com/QwenLM/qwen-code/pull/${number}`;
      const cwd =
        Object.keys(prsByCwd).find((candidate) =>
          (prsByCwd[candidate] ?? []).some((entry) => entry.number === number),
        ) ?? '/workspace-a';
      return makeSampleDecisionResponse(
        { workspaceCwd: cwd, fetchedAt: 1_800_000_000_000 },
        { number, url },
      );
    },
  );

  return apis;
}

function configureTwoWorkspaces(
  prsByCwd: Record<string, DaemonGitHubPullRequest[]>,
): Map<string, WorkspacePrApi> {
  mockConnection.sessionId = 'session-a';
  mockConnection.workspaceCwd = '/workspace-a';
  mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace-a' };
  mockWorkspace.capabilities = {
    features: [
      'workspace_github_prs',
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
    ],
    workspaces: [
      { id: 'ws-a', cwd: '/workspace-a', primary: true, trusted: true },
      { id: 'ws-b', cwd: '/workspace-b', trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  return installPrMocks(prsByCwd);
}

describe('App PR console workspace session scope', () => {
  it('omits the connected workspace session when opening PRs from another workspace and keeps binding hidden after returning from detail', async () => {
    const apis = configureTwoWorkspaces({
      '/workspace-b': [
        pr(),
        pr({
          number: 21554,
          title: 'PR two',
          url: 'https://github.com/QwenLM/qwen-code/pull/21554',
          headRefName: 'feat/two',
        }),
      ],
    });

    renderApp();
    await flush();
    await flush();

    expect(testState.openPrConsole).toBeTypeOf('function');
    act(() => {
      expect(
        testState.openPrConsole!({
          number: 21553,
          url: 'https://github.com/QwenLM/qwen-code/pull/21553',
          workspaceCwd: '/workspace-b',
        }),
      ).toBe(true);
    });
    await flush();
    await flush();

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="pr-detail-back"]'),
      ).not.toBeNull();
    });

    const apiB = apis.get('/workspace-b')!;
    expect(apiB.workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      21553,
      undefined,
      undefined,
      'github.com/QwenLM/qwen-code',
    );
    const decisionCalls =
      mockWorkspace.client.workspaceJsonRequest.mock.calls.filter(
        (call) =>
          typeof call[1] === 'string' &&
          call[1].includes('/github/prs/21553/decision'),
      );
    expect(decisionCalls.length).toBeGreaterThan(0);
    for (const call of decisionCalls) {
      expect(call[0]).toBe(encodeURIComponent('/workspace-b'));
      expect(call[1]).not.toContain('cwd=');
      expect(call[1]).not.toContain('sessionId=');
    }

    act(() => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="pr-detail-back"]')!
        .click();
    });
    await flush();

    await vi.waitFor(() => {
      expect(
        document.body.querySelector(
          '[data-testid="github-pr-more-actions-21554"]',
        ),
      ).not.toBeNull();
    });
    const moreBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-pr-more-actions-21554"]',
    )!;
    act(() => {
      moreBtn.focus();
      moreBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    const items = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    );
    expect(items.some((el) => el.textContent?.includes('Copy PR URL'))).toBe(
      true,
    );
    expect(
      items.some((el) => el.textContent?.includes('Bind to current session')),
    ).toBe(false);
    for (const api of apis.values()) {
      expect(api.updateSessionMetadata).not.toHaveBeenCalled();
    }
  });

  it('keeps the connected session binding when the dialog workspace matches the connected session', async () => {
    const apis = configureTwoWorkspaces({
      '/workspace-a': [
        pr({
          number: 300,
          url: 'https://github.com/QwenLM/qwen-code/pull/300',
          headRefName: 'feat/a',
        }),
      ],
    });

    renderApp();
    await flush();
    await flush();

    act(() => {
      expect(
        testState.openPrConsole!({
          number: 300,
          url: 'https://github.com/QwenLM/qwen-code/pull/300',
          workspaceCwd: '/workspace-a',
        }),
      ).toBe(true);
    });
    await flush();
    await flush();

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="pr-detail-back"]'),
      ).not.toBeNull();
    });
    act(() => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="pr-detail-back"]')!
        .click();
    });
    await flush();

    await vi.waitFor(() => {
      expect(
        document.body.querySelector(
          '[data-testid="github-pr-more-actions-300"]',
        ),
      ).not.toBeNull();
    });
    const moreBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="github-pr-more-actions-300"]',
    )!;
    act(() => {
      moreBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    const bindItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Bind to current session'));
    expect(bindItem).toBeTruthy();
    act(() => {
      bindItem!.click();
    });
    await flush();

    expect(
      apis.get('/workspace-a')!.updateSessionMetadata,
    ).toHaveBeenCalledWith('session-a', {
      pr: {
        number: 300,
        url: 'https://github.com/QwenLM/qwen-code/pull/300',
        state: 'open',
      },
    });
  });

  it('keeps the connected worktree checkout for Changes while PR console requests stay workspace-scoped', async () => {
    const worktreePath = '/workspace-a/.qwen/worktrees/feat-a';
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/workspace-a',
      worktree: { slug: 'feat-a', path: worktreePath, branch: 'feat-a' },
    });
    const apis = configureTwoWorkspaces({
      '/workspace-a': [
        pr({
          number: 300,
          url: 'https://github.com/QwenLM/qwen-code/pull/300',
          headRefName: 'feat/a',
        }),
      ],
    });

    renderApp();
    await flush();
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitCwd).toBe(worktreePath);
    });

    act(() => {
      expect(
        testState.openPrConsole!({
          number: 300,
          url: 'https://github.com/QwenLM/qwen-code/pull/300',
          workspaceCwd: '/workspace-a',
        }),
      ).toBe(true);
    });
    await flush();
    await flush();

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="pr-detail-back"]'),
      ).not.toBeNull();
    });

    const apiA = apis.get('/workspace-a')!;
    expect(apiA.workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      300,
      undefined,
      undefined,
      'github.com/QwenLM/qwen-code',
    );
    const decisionCalls =
      mockWorkspace.client.workspaceJsonRequest.mock.calls.filter(
        (call) =>
          typeof call[1] === 'string' &&
          call[1].includes('/github/prs/300/decision'),
      );
    expect(decisionCalls.length).toBeGreaterThan(0);
    for (const call of decisionCalls) {
      expect(call[0]).toBe(encodeURIComponent('/workspace-a'));
      expect(call[1]).not.toContain('cwd=');
      expect(call[1]).not.toContain('sessionId=');
    }

    act(() => {
      document.getElementById('git-dialog-tab-diff')!.click();
    });
    await flush();

    const diffContent = document.querySelector(
      '[data-testid="git-diff-content"]',
    );
    expect(diffContent?.getAttribute('data-git-cwd')).toBe(worktreePath);
    expect(diffContent?.getAttribute('data-git-session-id')).toBe('session-a');
  });

  it('does not carry a connected worktree gitCwd into a pending workspace selection', async () => {
    const worktreePath = '/workspace-a/.qwen/worktrees/feat-a';
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      workspaceCwd: '/workspace-a',
      worktree: { slug: 'feat-a', path: worktreePath, branch: 'feat-a' },
    });
    mockSessionActions.clearSession.mockImplementation(
      () => new Promise(() => {}),
    );
    const apis = configureTwoWorkspaces({
      '/workspace-b': [
        pr({
          number: 400,
          url: 'https://github.com/QwenLM/qwen-code/pull/400',
          headRefName: 'feat/b',
        }),
      ],
    });

    renderApp();
    await flush();
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.gitCwd).toBe(worktreePath);
    });

    act(() => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/workspace-b');
    });
    await flush();

    act(() => {
      expect(
        testState.openPrConsole!({
          number: 400,
          url: 'https://github.com/QwenLM/qwen-code/pull/400',
          workspaceCwd: '/workspace-b',
        }),
      ).toBe(true);
    });
    await flush();
    await flush();

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="pr-detail-back"]'),
      ).not.toBeNull();
    });

    const apiB = apis.get('/workspace-b')!;
    const decisionCalls =
      mockWorkspace.client.workspaceJsonRequest.mock.calls.filter(
        (call) =>
          typeof call[1] === 'string' &&
          call[1].includes('/github/prs/400/decision'),
      );
    expect(decisionCalls.length).toBeGreaterThan(0);
    for (const call of decisionCalls) {
      expect(call[0]).toBe(encodeURIComponent('/workspace-b'));
      expect(call[1]).not.toContain('cwd=');
      expect(call[1]).not.toContain('sessionId=');
    }
    expect(apiB.workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      400,
      undefined,
      undefined,
      'github.com/QwenLM/qwen-code',
    );

    act(() => {
      document.getElementById('git-dialog-tab-diff')!.click();
    });
    await flush();

    const diffContent = document.querySelector(
      '[data-testid="git-diff-content"]',
    );
    expect(diffContent?.getAttribute('data-git-cwd')).toBe('');
    expect(diffContent?.getAttribute('data-git-session-id')).toBe('');
  });
});
