// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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

const OLD_DATE = '2026-12-01T00:00:00.000Z';
const NOW_ISO = () => new Date().toISOString();

const MAIN = {
  path: '/repo',
  head: 'a'.repeat(40),
  branch: 'main',
  detached: false,
  bare: false,
  isMain: true,
  isWorkspace: true,
  ownerWorkspaceCwd: '/repo',
};
const SAFE_CLEAN = {
  path: '/repo/.qwen/worktrees/safe-clean',
  head: 'b'.repeat(40),
  branch: 'qwen/safe-clean',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'safe-clean',
  ownerWorkspaceCwd: '/repo',
};
const DIRTY_MERGED = {
  path: '/repo/.qwen/worktrees/dirty-merged',
  head: 'c'.repeat(40),
  branch: 'qwen/dirty-merged',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'dirty-merged',
  ownerWorkspaceCwd: '/repo',
  hasNodeModules: true,
  hasDist: true,
};
const DIRTY_RECENT = {
  path: '/repo/.qwen/worktrees/dirty-recent',
  head: 'd'.repeat(40),
  branch: 'qwen/dirty-recent',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'dirty-recent',
  ownerWorkspaceCwd: '/repo',
};
const CURRENT_WS = {
  path: '/repo/.qwen/worktrees/current-ws',
  head: 'e'.repeat(40),
  branch: 'qwen/current-ws',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: true,
  slug: 'current-ws',
  ownerWorkspaceCwd: '/repo',
};
const RUNNING_MERGED = {
  path: '/repo/.qwen/worktrees/running-merged',
  head: 'f'.repeat(40),
  branch: 'qwen/running-merged',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'running-merged',
  ownerWorkspaceCwd: '/repo',
};

function status(path: string, overrides: Record<string, unknown> = {}) {
  return {
    v: 1 as const,
    path,
    available: true,
    branch: 'x',
    detached: false,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ahead: 0,
    behind: 0,
    ...overrides,
  };
}

function setupFixture() {
  workspaceGitWorktrees.mockResolvedValue({
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    worktrees: [
      MAIN,
      SAFE_CLEAN,
      DIRTY_MERGED,
      DIRTY_RECENT,
      CURRENT_WS,
      RUNNING_MERGED,
    ],
  });
  listWorkspaceSessions.mockResolvedValue([
    {
      sessionId: 's-safe',
      workspaceCwd: '/repo',
      displayName: 'Safe merged',
      updatedAt: OLD_DATE,
      worktree: {
        slug: 'safe-clean',
        path: SAFE_CLEAN.path,
        branch: 'qwen/safe-clean',
      },
      prs: [{ number: 100, url: 'https://example/100', state: 'merged' }],
    },
    {
      sessionId: 's-dirty-merged',
      workspaceCwd: '/repo',
      displayName: 'Dirty merged',
      updatedAt: OLD_DATE,
      worktree: {
        slug: 'dirty-merged',
        path: DIRTY_MERGED.path,
        branch: 'qwen/dirty-merged',
      },
      prs: [{ number: 101, url: 'https://example/101', state: 'merged' }],
    },
    {
      sessionId: 's-dirty-recent',
      workspaceCwd: '/repo',
      displayName: 'Recent dirty',
      updatedAt: NOW_ISO(),
      worktree: {
        slug: 'dirty-recent',
        path: DIRTY_RECENT.path,
        branch: 'qwen/dirty-recent',
      },
    },
    {
      sessionId: 's-running-merged',
      workspaceCwd: '/repo',
      displayName: 'Running merged',
      hasActivePrompt: true,
      updatedAt: OLD_DATE,
      worktree: {
        slug: 'running-merged',
        path: RUNNING_MERGED.path,
        branch: 'qwen/running-merged',
      },
      prs: [{ number: 102, url: 'https://example/102', state: 'merged' }],
    },
  ]);
  workspaceGitWorktreeStatus.mockImplementation(async (path: string) => {
    if (path === DIRTY_MERGED.path) return status(path, { unstaged: 2 });
    if (path === DIRTY_RECENT.path) return status(path, { unstaged: 1 });
    return status(path);
  });
}

function mount(language: 'en' | 'zh-CN' = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <GitWorktreesContent workspaceCwd="/repo" />
      </I18nProvider>,
    );
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function rowFor(slug: string): HTMLElement {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-testid="git-worktree-row"]'),
  ).find((row) => row.textContent?.includes(slug))!;
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

describe('GitWorktreesDialog force cleanup flow', () => {
  it('shows compact artifact markers on rows and exposes the force trigger only outside safe-only filters', async () => {
    setupFixture();
    mount('en');
    await flush();
    await flush();

    const dirtyMergedRow = rowFor('dirty-merged');
    expect(
      dirtyMergedRow.querySelector(
        '[data-testid="worktree-artifact-node-modules"]',
      )?.textContent,
    ).toBe('node_modules');
    expect(
      dirtyMergedRow.querySelector('[data-testid="worktree-artifact-dist"]')
        ?.textContent,
    ).toBe('dist');
    expect(
      rowFor('safe-clean').querySelector(
        '[data-testid="worktree-artifact-node-modules"]',
      ),
    ).toBeNull();

    const safeTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-safe-cleanup-trigger"]',
    )!;
    expect(safeTrigger.textContent).toContain('Safe remove (1)');
    const forceTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-force-cleanup-trigger"]',
    )!;
    expect(forceTrigger.textContent).toContain('Force remove (1)');

    // The safe filter keeps force-only candidates out of both targets and trigger.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-filter-safe"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="worktree-force-cleanup-trigger"]'),
    ).toBeNull();
    expect(safeTrigger.disabled).toBe(false);

    // Protected and non-reclaimable worktrees never offer force.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-filter-all"]',
        )!
        .click();
    });
    const forceTriggerAfterFilter = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-force-cleanup-trigger"]',
    )!;
    expect(forceTriggerAfterFilter).toBeTruthy();
    act(() => forceTriggerAfterFilter.click());
    const forceSection = container.querySelector(
      '[data-testid="worktree-force-section"]',
    )!;
    expect(forceSection.textContent).toContain('dirty-merged');
    expect(forceSection.textContent).not.toContain('dirty-recent');
    expect(forceSection.textContent).not.toContain('current-ws');
    expect(forceSection.textContent).not.toContain('running-merged');
  });

  it('keeps the default safe preview free of force targets and executes it with force:false', async () => {
    setupFixture();
    workspaceGitRemoveWorktree.mockImplementation(async (path: string) => ({
      removed: true as const,
      path,
    }));
    mount('en');
    await flush();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-safe-cleanup-trigger"]',
        )!
        .click();
    });
    const panel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(
      panel.querySelector('[data-testid="worktree-force-section"]'),
    ).toBeNull();
    expect(panel.textContent).not.toContain('dirty-merged');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-batch-confirm"]',
        )!
        .click();
    });
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenCalledTimes(1);
    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(SAFE_CLEAN.path, {
      force: false,
    });
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalledWith(
      DIRTY_MERGED.path,
      expect.anything(),
    );
  });

  it('refuses to force-delete until the explicit opt-in is checked', async () => {
    setupFixture();
    workspaceGitRemoveWorktree.mockImplementation(async (path: string) => ({
      removed: true as const,
      path,
    }));
    mount('en');
    await flush();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-force-cleanup-trigger"]',
        )!
        .click();
    });
    const panel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    const forceSection = panel.querySelector(
      '[data-testid="worktree-force-section"]',
    )!;
    expect(forceSection.textContent).toContain('Force-eligible worktrees (1)');
    expect(forceSection.textContent).toContain('dirty-merged');
    expect(panel.textContent).not.toContain('excluded automatically');
    expect(panel.textContent).not.toContain('always skipped');
    // The candidate carries its own safety block reason, so the user reads
    // what force is about to discard before opting in.
    expect(forceSection.textContent).toContain('uncommitted changes');
    expect(
      forceSection.querySelector(
        '[data-testid="worktree-artifact-node-modules"]',
      )?.textContent,
    ).toBe('node_modules');
    expect(
      forceSection.querySelector('[data-testid="worktree-artifact-dist"]')
        ?.textContent,
    ).toBe('dist');

    const optIn = forceSection.querySelector<HTMLButtonElement>(
      'button[role="checkbox"]',
    )!;
    expect(optIn.dataset['state']).toBe('unchecked');
    const confirm = panel.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-batch-confirm"]',
    )!;
    expect(confirm.textContent).toBe('Confirm removal (1)');

    await act(async () => {
      confirm.click();
    });
    await flush();
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenCalledTimes(1);
    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(SAFE_CLEAN.path, {
      force: false,
    });
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalledWith(
      DIRTY_MERGED.path,
      expect.anything(),
    );
    const summaryPanel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(summaryPanel.textContent).not.toContain('Force-removed');
  });

  it('executes force:true only for opted-in force-eligible entries and reports forced counts in the summary', async () => {
    setupFixture();
    workspaceGitRemoveWorktree.mockImplementation(async (path: string) => ({
      removed: true as const,
      path,
    }));
    mount('en');
    await flush();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-force-cleanup-trigger"]',
        )!
        .click();
    });
    const panel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    const forceSection = panel.querySelector(
      '[data-testid="worktree-force-section"]',
    )!;
    const optIn = forceSection.querySelector<HTMLButtonElement>(
      'button[role="checkbox"]',
    )!;
    act(() => optIn.click());
    expect(
      forceSection.querySelector<HTMLButtonElement>('button[role="checkbox"]')!
        .dataset['state'],
    ).toBe('checked');
    const confirm = panel.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-batch-confirm"]',
    )!;
    expect(confirm.textContent).toBe('Confirm force removal (2)');

    await act(async () => {
      confirm.click();
    });
    await flush();
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenCalledTimes(2);
    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(SAFE_CLEAN.path, {
      force: false,
    });
    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(DIRTY_MERGED.path, {
      force: true,
    });
    for (const blocked of [DIRTY_RECENT, CURRENT_WS, RUNNING_MERGED, MAIN]) {
      expect(workspaceGitRemoveWorktree).not.toHaveBeenCalledWith(
        blocked.path,
        expect.anything(),
      );
    }

    const summaryPanel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(summaryPanel.textContent).toContain('Removed: 2');
    expect(summaryPanel.textContent).toContain('Force-removed: 1');
  });

  it('keeps a 409 refusal from a forced removal in the refused list without crashing', async () => {
    setupFixture();
    workspaceGitRemoveWorktree.mockImplementation(async (path: string) => {
      if (path === DIRTY_MERGED.path) {
        throw Object.assign(new Error('in use'), {
          body: {
            code: 'worktree_in_use',
            message: 'Sessions are still running in this worktree',
            sessions: 1,
          },
        });
      }
      return { removed: true as const, path };
    });
    mount('en');
    await flush();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-force-cleanup-trigger"]',
        )!
        .click();
    });
    const panel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    act(() => {
      panel
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-force-section"] button[role="checkbox"]',
        )!
        .click();
    });
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-batch-confirm"]',
        )!
        .click();
    });
    await flush();
    await flush();

    const summaryPanel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(summaryPanel.textContent).toContain('Removed: 1');
    expect(summaryPanel.textContent).toContain('Refused / failed: 1');
    expect(summaryPanel.textContent).toContain(
      'worktree_in_use: Sessions are still running in this worktree',
    );
    expect(summaryPanel.textContent).not.toContain('Force-removed');
  });

  it('never offers force for a legacy-daemon worktree whose sessions are unknown', async () => {
    // A legacy daemon emits no sessionSummary and the client session list
    // only covers this workspace, so a sibling workspace's live session in
    // `legacy-foreign` is invisible here. Its empty bucket must read as
    // unknown, not as the genuine orphan the zero-summary row proves.
    const LEGACY_FOREIGN = {
      path: '/repo/.qwen/worktrees/legacy-foreign',
      head: 'a'.repeat(40),
      branch: 'qwen/legacy-foreign',
      detached: false,
      bare: false,
      isMain: false,
      isWorkspace: false,
      slug: 'legacy-foreign',
    };
    const MODERN_ORPHAN = {
      ...LEGACY_FOREIGN,
      path: '/repo/.qwen/worktrees/modern-orphan',
      branch: 'qwen/modern-orphan',
      slug: 'modern-orphan',
      sessionSummary: {
        totalCount: 0,
        activeCount: 0,
        archivedCount: 0,
        runningCount: 0,
      },
    };
    workspaceGitWorktrees.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      worktrees: [MAIN, LEGACY_FOREIGN, MODERN_ORPHAN],
    });
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockImplementation(async (path: string) =>
      status(path, { unstaged: 2 }),
    );
    workspaceGitRemoveWorktree.mockImplementation(async (path: string) => ({
      removed: true as const,
      path,
    }));
    mount('en');
    await flush();
    await flush();

    const forceTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-force-cleanup-trigger"]',
    )!;
    expect(forceTrigger.textContent).toContain('Force remove (1)');
    act(() => forceTrigger.click());
    const forceSection = container.querySelector(
      '[data-testid="worktree-force-section"]',
    )!;
    expect(forceSection.textContent).toContain('modern-orphan');
    expect(forceSection.textContent).not.toContain('legacy-foreign');

    act(() => {
      forceSection
        .querySelector<HTMLButtonElement>('button[role="checkbox"]')!
        .click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-batch-confirm"]',
        )!
        .click();
    });
    await flush();
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenCalledTimes(1);
    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(
      MODERN_ORPHAN.path,
      { force: true },
    );
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalledWith(
      LEGACY_FOREIGN.path,
      expect.anything(),
    );
  });
});
