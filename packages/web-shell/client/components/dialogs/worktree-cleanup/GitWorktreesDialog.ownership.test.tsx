// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonGitWorktree } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const {
  workspaceGitWorktrees,
  workspaceGitWorktreeStatus,
  workspaceGitRemoveWorktree,
  listWorkspaceSessions,
  workspaceClient,
} = vi.hoisted(() => {
  const workspaceGitWorktrees = vi.fn();
  const workspaceGitWorktreeStatus = vi.fn();
  const workspaceGitRemoveWorktree = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const workspaceClient = {
    workspaceByCwd: () => ({
      workspaceGitWorktrees,
      workspaceGitWorktreeStatus,
      workspaceGitRemoveWorktree,
      listWorkspaceSessions,
    }),
  };
  return {
    workspaceGitWorktrees,
    workspaceGitWorktreeStatus,
    workspaceGitRemoveWorktree,
    listWorkspaceSessions,
    workspaceClient,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: workspaceClient }),
}));

const { GitWorktreesContent } = await import('../GitWorktreesDialog');

let container: HTMLDivElement;
let root: Root;

function mount(
  options: {
    workspaceCwd?: string;
    onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
    language?: 'en' | 'zh-CN';
  } = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={options.language ?? 'en'}>
        <GitWorktreesContent
          workspaceCwd={options.workspaceCwd ?? '/repo-a'}
          onOpenSession={options.onOpenSession}
        />
      </I18nProvider>,
    );
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function cleanStatus(path: string) {
  return {
    v: 1 as const,
    path,
    available: true,
    branch: 'qwen/x',
    detached: false,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ahead: 0,
    behind: 0,
  };
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

describe('GitWorktreesDialog multi-workspace scope & server sessionSummary ownership', () => {
  it('omits the scope toggle when only a single workspace owns worktrees in the repo', async () => {
    const worktrees: DaemonGitWorktree[] = [
      {
        path: '/repo-a',
        head: 'a'.repeat(40),
        branch: 'main',
        detached: false,
        bare: false,
        isMain: true,
        isWorkspace: true,
        ownerWorkspaceCwd: '/repo-a',
        sessionSummary: {
          totalCount: 0,
          activeCount: 0,
          archivedCount: 0,
          runningCount: 0,
        },
      },
      {
        path: '/repo-a/.qwen/worktrees/wt-archived',
        head: 'b'.repeat(40),
        branch: 'qwen/wt-archived',
        detached: false,
        bare: false,
        isMain: false,
        isWorkspace: false,
        slug: 'wt-archived',
        ownerWorkspaceCwd: '/repo-a',
        sessionSummary: {
          totalCount: 3,
          activeCount: 1,
          archivedCount: 2,
          runningCount: 0,
          activeWorkspaceCwds: ['/repo-a'],
          primarySessionId: 's-beyond-100',
          primarySessionWorkspaceCwd: '/repo-a',
          primarySessionTitle: 'Session #105',
          latestActivityAt: '2026-12-01T00:00:00.000Z',
          terminalPrState: 'merged',
        },
      },
    ];
    workspaceGitWorktrees.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo-a',
      available: true,
      worktrees,
    });
    // Simulate client pagination truncation: 0 sessions returned by page 1.
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockImplementation(async (p: string) =>
      cleanStatus(p),
    );

    const onOpenSession = vi.fn();
    mount({ workspaceCwd: '/repo-a', onOpenSession });
    await flush();
    await flush();

    // Compact: no scope toggle when only 1 workspace uses the repo.
    expect(
      container.querySelector('[data-testid="worktree-scope-toggle"]'),
    ).toBeNull();

    // Authoritative server summary still renders primary session, counts, and merged PR badge.
    expect(container.textContent).toContain('Session #105');
    expect(container.textContent).toContain('+2 more');
    expect(container.textContent).toContain('2 archived');
    expect(container.textContent).toContain('PR merged');
    const archived = container
      .querySelector('[aria-label="Select worktree wt-archived"]')!
      .closest('[data-testid="git-worktree-row"]')!;
    expect(archived.textContent).toContain('Sessions: 3');
    expect(archived.textContent).not.toContain('Pull requests: Unknown');
    expect(container.textContent).not.toContain('Pull requests: Unknown');

    // No-session filter count is 0 (not misclassified as orphan).
    const noSessionChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-filter-noSession"]',
    )!;
    expect(noSessionChip.textContent).toContain('0');

    // Clicking a same-workspace session chip preserves the 1-arg callback shape.
    const chip = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Session #105',
    )!;
    act(() => chip.click());
    expect(onOpenSession).toHaveBeenCalledWith('s-beyond-100');
  });

  it('defaults to This workspace in multi-workspace repos, protects sibling workspaces & foreign active sessions, and passes target workspaceCwd on cross-workspace click', async () => {
    const MAIN: DaemonGitWorktree = {
      path: '/repo-a',
      head: 'a'.repeat(40),
      branch: 'main',
      detached: false,
      bare: false,
      isMain: true,
      isWorkspace: true,
      ownerWorkspaceCwd: '/repo-a',
      sessionSummary: {
        totalCount: 0,
        activeCount: 0,
        archivedCount: 0,
        runningCount: 0,
      },
    };
    const OWN_SAFE: DaemonGitWorktree = {
      path: '/repo-a/.qwen/worktrees/own-safe',
      head: 'b'.repeat(40),
      branch: 'qwen/own-safe',
      detached: false,
      bare: false,
      isMain: false,
      isWorkspace: false,
      slug: 'own-safe',
      ownerWorkspaceCwd: '/repo-a',
      sessionSummary: {
        totalCount: 1,
        activeCount: 0,
        archivedCount: 1,
        runningCount: 0,
        primarySessionId: 's-own-arch',
        primarySessionWorkspaceCwd: '/repo-a',
        primarySessionTitle: 'Own archived PR',
        latestActivityAt: '2026-12-01T00:00:00.000Z',
        terminalPrState: 'merged',
      },
    };
    const SIBLING_WS: DaemonGitWorktree = {
      path: '/repo-a/.qwen/worktrees/ws-b',
      head: 'c'.repeat(40),
      branch: 'feat/ws-b',
      detached: false,
      bare: false,
      isMain: false,
      isWorkspace: true,
      slug: 'ws-b',
      ownerWorkspaceCwd: '/repo-a/.qwen/worktrees/ws-b',
      sessionSummary: {
        totalCount: 0,
        activeCount: 0,
        archivedCount: 0,
        runningCount: 0,
      },
    };
    const SIBLING_ACTIVE_WT: DaemonGitWorktree = {
      path: '/repo-a/.qwen/worktrees/ws-b/.qwen/worktrees/b-active',
      head: 'd'.repeat(40),
      branch: 'qwen/b-active',
      detached: false,
      bare: false,
      isMain: false,
      isWorkspace: false,
      slug: 'b-active',
      ownerWorkspaceCwd: '/repo-a/.qwen/worktrees/ws-b',
      sessionSummary: {
        totalCount: 1,
        activeCount: 1,
        archivedCount: 0,
        runningCount: 0,
        activeWorkspaceCwds: ['/repo-a/.qwen/worktrees/ws-b'],
        primarySessionId: 's-b-active',
        primarySessionWorkspaceCwd: '/repo-a/.qwen/worktrees/ws-b',
        primarySessionTitle: 'Sibling idle active session',
        hasOpenPr: true,
        latestActivityAt: '2026-12-16T00:00:00.000Z',
      },
    };
    const SIBLING_RUNNING_WT: DaemonGitWorktree = {
      path: '/repo-a/.qwen/worktrees/ws-b/.qwen/worktrees/b-running',
      head: 'e'.repeat(40),
      branch: 'qwen/b-running',
      detached: false,
      bare: false,
      isMain: false,
      isWorkspace: false,
      slug: 'b-running',
      ownerWorkspaceCwd: '/repo-a/.qwen/worktrees/ws-b',
      sessionSummary: {
        totalCount: 1,
        activeCount: 1,
        archivedCount: 0,
        runningCount: 1,
        activeWorkspaceCwds: ['/repo-a/.qwen/worktrees/ws-b'],
        primarySessionId: 's-b-running',
        primarySessionWorkspaceCwd: '/repo-a/.qwen/worktrees/ws-b',
        primarySessionTitle: 'Sibling live turn',
        latestActivityAt: '2026-12-17T00:00:00.000Z',
      },
    };

    workspaceGitWorktrees.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo-a',
      available: true,
      worktrees: [
        MAIN,
        OWN_SAFE,
        SIBLING_WS,
        SIBLING_ACTIVE_WT,
        SIBLING_RUNNING_WT,
      ],
    });
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockImplementation(async (p: string) =>
      cleanStatus(p),
    );

    const onOpenSession = vi.fn();
    mount({ workspaceCwd: '/repo-a', onOpenSession });
    await flush();
    await flush();

    // Scope toggle appears and defaults to This workspace (2 of 5).
    const thisBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-scope-this"]',
    )!;
    const allBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-scope-all"]',
    )!;
    expect(thisBtn.getAttribute('aria-pressed')).toBe('true');
    expect(thisBtn.textContent).toContain('2');
    expect(allBtn.textContent).toContain('5');
    expect(
      container.querySelectorAll('[data-testid="git-worktree-row"]'),
    ).toHaveLength(2);
    expect(container.textContent).toContain('own-safe');
    expect(container.textContent).not.toContain('ws-b');

    // Switch to All in repo.
    act(() => allBtn.click());
    const allRows = container.querySelectorAll(
      '[data-testid="git-worktree-row"]',
    );
    expect(allRows).toHaveLength(5);

    // Sibling workspace shows workspace: ws-b (NOT "this workspace"), has no trash button, and disabled checkbox.
    const siblingWsRow = Array.from(allRows).find((row) =>
      row.textContent?.includes('workspace: ws-b'),
    );
    expect(siblingWsRow).toBeTruthy();
    expect(siblingWsRow!.textContent).not.toContain('this workspace');
    expect(
      siblingWsRow!.querySelector('button[aria-label^="Remove worktree"]'),
    ).toBeNull();
    const siblingWsCheckbox = siblingWsRow!.querySelector<HTMLButtonElement>(
      'button[role="checkbox"]',
    )!;
    expect(siblingWsCheckbox.disabled).toBe(true);

    // Sibling active-session worktree and running-session worktree are BOTH protected (disabled checkboxes).
    const bActiveBox = container.querySelector<HTMLButtonElement>(
      'button[role="checkbox"][aria-label="Select worktree b-active"]',
    )!;
    const bRunningBox = container.querySelector<HTMLButtonElement>(
      'button[role="checkbox"][aria-label="Select worktree b-running"]',
    )!;
    expect(bActiveBox.disabled).toBe(true);
    expect(bRunningBox.disabled).toBe(true);
    const sibling = bActiveBox.closest('[data-testid="git-worktree-row"]')!;
    expect(sibling.textContent).toContain('Open PR');
    expect(sibling.textContent).not.toContain('Pull requests: Unknown');

    // Safe remove trigger in All in repo still only counts own-safe (1), never sibling workspace or foreign active/running sessions.
    const safeTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-safe-cleanup-trigger"]',
    )!;
    expect(safeTrigger.textContent).toContain('Safe remove (1)');

    // Clicking a sibling workspace's session chip passes its owning workspaceCwd as the 2nd argument.
    const siblingSessionChip = Array.from(
      container.querySelectorAll('button'),
    ).find((btn) => btn.textContent === 'Sibling idle active session')!;
    act(() => siblingSessionChip.click());
    expect(onOpenSession).toHaveBeenCalledWith(
      's-b-active',
      '/repo-a/.qwen/worktrees/ws-b',
    );

    act(() => safeTrigger.click());
    const preview = () =>
      container.querySelector('[data-testid="worktree-batch-panel"]');
    expect(preview()?.textContent).toContain('4 protected worktrees excluded');
    act(() => thisBtn.click());
    expect(preview()).toBeNull();
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalled();
  });
});
