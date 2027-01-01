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

function search(query: string) {
  const input = container.querySelector('input[type="search"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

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

const OLD_DATE = '2026-12-01T00:00:00.000Z';

const MAIN = {
  path: '/repo',
  head: 'a'.repeat(40),
  branch: 'main',
  detached: false,
  bare: false,
  isMain: true,
  isWorkspace: true,
};
const SAFE_MERGED = {
  path: '/repo/.qwen/worktrees/merged-wt',
  head: 'b'.repeat(40),
  branch: 'qwen/merged-wt',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'merged-wt',
};
const SAFE_ORPHAN = {
  path: '/repo/.qwen/worktrees/orphan-wt',
  head: 'c'.repeat(40),
  branch: 'qwen/orphan-wt',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'orphan-wt',
};
const DIRTY = {
  path: '/repo/.qwen/worktrees/dirty-wt',
  head: 'd'.repeat(40),
  branch: 'qwen/dirty-wt',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'dirty-wt',
};
const RUNNING = {
  path: '/repo/.qwen/worktrees/running-wt',
  head: 'e'.repeat(40),
  branch: 'qwen/running-wt',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'running-wt',
};

function setupMixedFixture() {
  workspaceGitWorktrees.mockResolvedValue({
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    worktrees: [MAIN, SAFE_MERGED, SAFE_ORPHAN, DIRTY, RUNNING],
  });
  listWorkspaceSessions.mockResolvedValue([
    {
      sessionId: 's-merged',
      workspaceCwd: '/repo',
      displayName: 'Merged PR task',
      updatedAt: OLD_DATE,
      worktree: {
        slug: 'merged-wt',
        path: SAFE_MERGED.path,
        branch: 'qwen/merged-wt',
      },
      prs: [
        {
          number: 100,
          url: 'https://github.com/org/repo/pull/100',
          state: 'merged',
        },
      ],
    },
    {
      sessionId: 's-running',
      workspaceCwd: '/repo',
      displayName: 'Active agent',
      hasActivePrompt: true,
      worktree: {
        slug: 'running-wt',
        path: RUNNING.path,
        branch: 'qwen/running-wt',
      },
    },
  ]);
  workspaceGitWorktreeStatus.mockImplementation(async (path: string) =>
    path === DIRTY.path ? status(path, { unstaged: 3 }) : status(path),
  );
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

describe('GitWorktreesDialog batch governance & safe cleanup', () => {
  it('searches linked evidence, recounts and previews without deleting ahead rows', async () => {
    setupMixedFixture();
    listWorkspaceSessions.mockResolvedValue([
      {
        sessionId: 'task-17',
        workspaceCwd: '/repo',
        worktree: SAFE_MERGED,
        displayName: 'Release review',
        updatedAt: new Date().toISOString(),
        prs: [
          {
            number: 234,
            source: 'review',
            url: 'https://github.com/org/repo/pull/234',
            state: 'open',
          },
          {
            number: 235,
            source: 'worktree',
            url: 'https://github.com/org/repo/pull/235',
            state: 'merged',
          },
        ],
      },
      { sessionId: 'task-18', workspaceCwd: '/repo', worktree: SAFE_MERGED },
    ]);
    workspaceGitWorktreeStatus.mockImplementation(async (path: string) =>
      status(path, { ahead: path === SAFE_ORPHAN.path ? 2 : 0 }),
    );
    mount();
    await flush();
    await flush();
    expect(container.textContent).toContain('Batch blocked: ahead of upstream');
    expect(
      container.querySelector<HTMLButtonElement>(
        '[aria-label="Select worktree orphan-wt"]',
      )?.disabled,
    ).toBe(true);
    expect(container.querySelector('input')?.placeholder).not.toContain(
      'Agent',
    );
    expect(container.textContent).toContain('Sessions: Unknown');
    for (const query of ['TASK-17', 'Release review', '#234', '/pull/234']) {
      search(query);
      expect(
        container.querySelector('[data-testid="worktree-filter-all"]')
          ?.textContent,
      ).toBe('All1');
      expect(
        container.querySelector('[data-testid="git-worktree-row"]')
          ?.textContent,
      ).toContain('merged-wt');
    }
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-safe-cleanup-trigger"]',
        )!
        .click(),
    );
    const panel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(panel.textContent).not.toContain('Agent:');
    expect(panel.textContent).toContain('Sessions: 2+');
    expect(panel.textContent).toContain('#234 (Review · Open)');
    expect(panel.textContent).toContain('#235 (Owned · Merged)');
    expect(panel.textContent).toContain('Session activity: just now');
    expect(panel.textContent).toContain('Push status unknown');
    expect(panel.textContent).not.toContain('orphan-wt');
    expect(panel.textContent).not.toContain('protected worktree');
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalled();
  });

  it('summarizes only visible safe worktrees when nothing is selected', async () => {
    setupMixedFixture();
    mount();
    await flush();
    await flush();

    search('dirty-wt');
    expect(container.textContent).toContain('0 selected · 0 safe');
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-safe-cleanup-trigger"]',
    )!;
    expect(trigger.disabled).toBe(true);
    expect(trigger.textContent).toContain('Safe remove (0)');
  });

  it('keeps the selection and its preview counts independent of subsequent searches', async () => {
    setupMixedFixture();
    mount();
    await flush();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[aria-label="Select worktree merged-wt"]',
        )!
        .click(),
    );
    search('running-wt');
    expect(
      container.querySelector('[data-testid="worktree-filter-safe"]')
        ?.textContent,
    ).toBe('Safe to remove0');
    expect(container.textContent).toContain('1 selected · 2 safe');
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-safe-cleanup-trigger"]',
        )!
        .click(),
    );
    const preview = () =>
      container.querySelector('[data-testid="worktree-batch-panel"]');
    expect(preview()?.textContent).toContain('merged-wt');
    expect(preview()?.textContent).not.toContain('orphan-wt');
    expect(preview()?.textContent).toContain('3 protected worktrees excluded');
    search('orphan-wt');
    expect(preview()).not.toBeNull();
    expect(preview()?.textContent).toContain('merged-wt');
    expect(preview()?.textContent).toContain('3 protected worktrees excluded');
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalled();
  });

  it('displays accurate governance chip counts, filters rows, and disables checkboxes on protected worktrees', async () => {
    setupMixedFixture();
    mount('en');
    await flush();
    await flush();

    const chip = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        `[data-testid="worktree-filter-${id}"]`,
      )!;
    expect(chip('all').textContent).toContain('5');
    expect(chip('safe').textContent).toContain('2');
    expect(chip('terminalPr').textContent).toContain('1');
    expect(chip('noSession').textContent).toContain('0');
    expect(chip('blocked').textContent).toContain('3');
    expect(chip('occupied').textContent).toContain('1');
    expect(chip('clean').textContent).toContain('4');
    expect(chip('dirty').textContent).toContain('1');
    expect(chip('stale7d').textContent).toContain('1');

    // Protected worktrees must keep disabled checkboxes.
    for (const protectedName of ['repo', 'dirty-wt', 'running-wt']) {
      const box = container.querySelector<HTMLButtonElement>(
        `button[role="checkbox"][aria-label="Select worktree ${protectedName}"]`,
      );
      expect(box?.disabled).toBe(true);
    }
    const safeBox = container.querySelector<HTMLButtonElement>(
      'button[role="checkbox"][aria-label="Select worktree merged-wt"]',
    );
    expect(safeBox?.disabled).toBe(false);

    // Filter to safe items only.
    act(() => chip('safe').click());
    const safeRows = container.querySelectorAll(
      '[data-testid="git-worktree-row"]',
    );
    expect(safeRows).toHaveLength(2);
    expect(container.textContent).toContain('merged-wt');
    expect(container.textContent).toContain('orphan-wt');
    expect(container.textContent).not.toContain('dirty-wt');
    expect(container.textContent).not.toContain('running-wt');
  });

  it('previews only safe worktrees, executes with force:false, reports partial refusals, and refreshes the list', async () => {
    setupMixedFixture();
    workspaceGitRemoveWorktree.mockImplementation(async (path: string) => {
      if (path === SAFE_ORPHAN.path) {
        throw Object.assign(new Error('dirty on disk'), {
          body: { code: 'worktree_dirty', message: '1 modified file' },
        });
      }
      return { removed: true, path };
    });

    mount('en');
    await flush();
    await flush();

    // Open one-click Safe remove wizard without manually checking boxes.
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-safe-cleanup-trigger"]',
    )!;
    expect(trigger.textContent).toContain('Safe remove (2)');

    act(() => trigger.click());

    const panel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(panel.textContent).toContain('Preview safe removal (2)');
    expect(panel.textContent).toContain(
      '3 protected worktrees excluded automatically',
    );
    expect(panel.textContent).toContain('merged-wt');
    expect(panel.textContent).toContain('orphan-wt');
    expect(panel.textContent).not.toContain('dirty-wt');
    expect(panel.textContent).not.toContain('running-wt');

    // Confirm batch execution.
    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-batch-confirm"]',
    )!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenCalledTimes(2);
    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(SAFE_MERGED.path, {
      force: false,
    });
    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(SAFE_ORPHAN.path, {
      force: false,
    });
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalledWith(
      DIRTY.path,
      expect.anything(),
    );
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalledWith(
      RUNNING.path,
      expect.anything(),
    );
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalledWith(
      MAIN.path,
      expect.anything(),
    );

    // Summary reflects 1 removed + 1 refused with reason, and list refreshed.
    const summaryPanel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(summaryPanel.textContent).toContain('Removed: 1');
    expect(summaryPanel.textContent).toContain('Refused / failed: 1');
    expect(summaryPanel.textContent).toContain(
      'worktree_dirty: 1 modified file',
    );
    expect(workspaceGitWorktrees).toHaveBeenCalledTimes(2);
  });

  it('allows unchecking an item in preview and renders localized zh-CN labels', async () => {
    setupMixedFixture();
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: SAFE_MERGED.path,
    });

    mount('zh-CN');
    await flush();
    await flush();

    expect(container.textContent).toContain('安全可清理');
    expect(container.textContent).toContain('已合并/关闭 PR');
    expect(container.textContent).toContain('有未提交改动');
    expect(container.textContent).toContain('一键安全清理 (2)');
    expect(container.textContent).toContain('会话: 1+');
    expect(container.textContent).toContain('拉取请求: 未知');
    expect(container.textContent).not.toContain(' UTC');

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-safe-cleanup-trigger"]',
    )!;
    act(() => trigger.click());

    const panel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(panel.textContent).toContain('预览安全清理 (2)');

    // While previewing, the row checkbox mirrors the preview target and is
    // locked; the bar's top-level trigger cannot re-seed the batch.
    const triggerWhilePreviewing = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-safe-cleanup-trigger"]',
    )!;
    expect(triggerWhilePreviewing.disabled).toBe(true);
    const orphanRow = Array.from(
      container.querySelectorAll('[data-testid="git-worktree-row"]'),
    ).find((row) => row.textContent?.includes('orphan-wt'))!;
    const rowOrphanCheckbox = orphanRow.querySelector<HTMLButtonElement>(
      'button[role="checkbox"]',
    )!;
    expect(rowOrphanCheckbox.disabled).toBe(true);
    expect(rowOrphanCheckbox.dataset['state']).toBe('checked');

    // Uncheck orphan-wt inside preview so only merged-wt is deleted.
    const previewOrphanCheckbox = panel.querySelector<HTMLButtonElement>(
      'button[role="checkbox"][aria-label="选择工作树 orphan-wt"]',
    )!;
    act(() => previewOrphanCheckbox.click());
    expect(panel.textContent).toContain('预览安全清理 (1)');
    expect(rowOrphanCheckbox.dataset['state']).toBe('unchecked');

    act(() => triggerWhilePreviewing.click());
    expect(panel.textContent).toContain('预览安全清理 (1)');

    const confirmBtn = panel.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-batch-confirm"]',
    )!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenCalledTimes(1);
    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(SAFE_MERGED.path, {
      force: false,
    });
    expect(panel.textContent).toContain('批量清理汇总');
    expect(panel.textContent).toContain('成功移除：1');
  });

  it('scopes one-click Safe remove to the active governance filter so hidden safe worktrees are never targeted', async () => {
    setupMixedFixture();
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: SAFE_MERGED.path,
    });

    mount('en');
    await flush();
    await flush();

    // Activate Merged / closed PR filter (matches only merged-wt, hides orphan-wt).
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-filter-terminalPr"]',
        )!
        .click();
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-safe-cleanup-trigger"]',
    )!;
    expect(trigger.textContent).toContain('Safe remove (1)');

    act(() => trigger.click());
    const panel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(panel.textContent).toContain('Preview safe removal (1)');
    expect(panel.textContent).toContain('merged-wt');
    expect(panel.textContent).not.toContain('orphan-wt');

    // Switching to Dirty filter disables Safe remove because 0 safe items are visible.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="worktree-filter-dirty"]',
        )!
        .click();
    });
    expect(trigger.disabled).toBe(true);
  });

  it('deletes each target once when confirm is activated twice in the same tick', async () => {
    setupMixedFixture();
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
    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-batch-confirm"]',
    )!;
    await act(async () => {
      confirmBtn.click();
      confirmBtn.click();
    });
    await flush();

    expect(workspaceGitRemoveWorktree.mock.calls.map((c) => c[0])).toEqual([
      SAFE_MERGED.path,
      SAFE_ORPHAN.path,
    ]);
  });
});
