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
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const {
  workspaceGitDiff,
  workspaceGitLog,
  workspaceGitHubPullRequests,
  workspaceGitCommit,
  workspaceGitPush,
  workspaceGitBranches,
  workspaceGitHubDefaultBranch,
  workspaceGit,
  workspaceGitHubCreatePullRequest,
  updateSessionMetadata,
  btwSession,
  workspaceGitWorktrees,
  listWorkspaceSessions,
  workspaceClient,
  mockState,
} = vi.hoisted(() => {
  const workspaceGitDiff = vi.fn();
  const workspaceGitLog = vi.fn();
  const workspaceGitHubPullRequests = vi.fn();
  const workspaceGitCommit = vi.fn();
  const workspaceGitPush = vi.fn();
  const workspaceGitBranches = vi.fn();
  const workspaceGitHubDefaultBranch = vi.fn();
  const workspaceGit = vi.fn();
  const workspaceGitHubCreatePullRequest = vi.fn();
  const updateSessionMetadata = vi.fn();
  const btwSession = vi.fn();
  const workspaceGitWorktrees = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const workspaceClient = {
    btwSession,
    workspaceByCwd: () => ({
      workspaceGitDiff,
      workspaceGitDiffFile: vi.fn(),
      workspaceGitLog,
      workspaceGitCommitDetail: vi.fn(),
      workspaceGitHubPullRequests,
      workspaceGitCommit,
      workspaceGitPush,
      workspaceGitBranches,
      workspaceGitHubDefaultBranch,
      workspaceGit,
      workspaceGitHubCreatePullRequest,
      updateSessionMetadata,
      workspaceGitWorktrees,
      workspaceGitWorktreeStatus: vi.fn(),
      workspaceGitRemoveWorktree: vi.fn(),
      listWorkspaceSessions,
    }),
  };
  const mockState = { capabilities: undefined as unknown };
  return {
    workspaceGitDiff,
    workspaceGitLog,
    workspaceGitHubPullRequests,
    workspaceGitCommit,
    workspaceGitPush,
    workspaceGitBranches,
    workspaceGitHubDefaultBranch,
    workspaceGit,
    workspaceGitHubCreatePullRequest,
    updateSessionMetadata,
    btwSession,
    workspaceGitWorktrees,
    listWorkspaceSessions,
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

function mount(
  initialView: 'diff' | 'log' | 'prs' | 'worktrees' = 'diff',
  gitCwd?: string,
  sessionId?: string,
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <GitDialog
          workspaceCwd="/repo"
          gitCwd={gitCwd}
          sessionId={sessionId}
          initialView={initialView}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
  });
}

function rerender(initialView: 'diff' | 'log' | 'prs' = 'diff') {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <GitDialog
          workspaceCwd="/repo"
          initialView={initialView}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  mockState.capabilities = undefined;
});

const DIRTY_FILE = {
  path: 'a.ts',
  added: 1,
  removed: 0,
  isBinary: false,
  isUntracked: false,
  isDeleted: false,
  truncated: false,
};

describe('GitDialog', () => {
  it('switches views inside one dialog with complete tab semantics', async () => {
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
    workspaceGitLog.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      entries: [],
      hasMore: false,
    });
    mount();
    await flush();

    const dialog = document.body.querySelector('[data-web-shell-dialog]');
    const historyTab = document.getElementById('git-dialog-tab-log');
    const panel = document.getElementById('git-dialog-panel');
    expect(dialog).toBeTruthy();
    expect(historyTab?.getAttribute('aria-selected')).toBe('false');
    expect(panel?.getAttribute('role')).toBe('tabpanel');
    expect(panel?.getAttribute('aria-labelledby')).toBe('git-dialog-tab-diff');

    await act(async () => {
      historyTab?.click();
    });
    await flush();

    expect(
      document.body.querySelectorAll('[data-web-shell-dialog]'),
    ).toHaveLength(1);
    expect(historyTab?.getAttribute('aria-selected')).toBe('true');
    expect(panel?.getAttribute('aria-labelledby')).toBe('git-dialog-tab-log');
    expect(workspaceGitLog).toHaveBeenCalledWith(50, 0, undefined, undefined, {
      all: false,
      search: undefined,
      sessionId: undefined,
    });
  });

  it('supports arrow-key tab navigation', async () => {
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
    workspaceGitLog.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      entries: [],
      hasMore: false,
    });
    mount();
    await flush();

    const diffTab = document.getElementById('git-dialog-tab-diff');
    await act(async () => {
      diffTab?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    await flush();

    expect(
      document
        .getElementById('git-dialog-tab-log')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  it('forwards gitCwd to both diff and log SDK calls', async () => {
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
    workspaceGitLog.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      entries: [],
      hasMore: false,
    });
    mount('diff', '/worktrees/feature-x', 'session-worktree');
    await flush();

    expect(workspaceGitDiff).toHaveBeenCalledWith(
      '/worktrees/feature-x',
      'session-worktree',
    );

    const historyTab = document.getElementById('git-dialog-tab-log');
    await act(async () => {
      historyTab?.click();
    });
    await flush();

    expect(workspaceGitLog).toHaveBeenCalledWith(
      50,
      0,
      '/worktrees/feature-x',
      undefined,
      { all: false, search: undefined, sessionId: 'session-worktree' },
    );
  });

  it('shows the pull requests tab only when the daemon advertises the capability', async () => {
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

    // Without the capability: two tabs, no PR fetch.
    mount();
    await flush();
    expect(document.getElementById('git-dialog-tab-prs')).toBeNull();
    expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();

    act(() => root.unmount());
    container.remove();

    // With the capability: third tab fetches and renders PRs.
    mockState.capabilities = { features: ['workspace_github_prs'] };
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      pullRequests: [
        {
          number: 42,
          title: 'Fix the flaky test',
          url: 'https://github.com/o/r/pull/42',
          author: 'octocat',
          headRefName: 'fix/flaky-test',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: Math.floor(Date.now() / 1000) - 120,
        },
      ],
    });
    mount('prs');
    await flush();

    const prsTab = document.getElementById('git-dialog-tab-prs');
    expect(prsTab?.getAttribute('aria-selected')).toBe('true');
    expect(workspaceGitHubPullRequests).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Fix the flaky test');
  });

  it('shows the Worktrees tab only when the daemon advertises the capability', async () => {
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
    mount('worktrees');
    await flush();
    expect(document.getElementById('git-dialog-tab-worktrees')).toBeNull();
    // Without the capability the request clamps to the diff view.
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    act(() => root.unmount());
    container.remove();

    mockState.capabilities = { features: ['workspace_git_worktrees'] };
    workspaceGitWorktrees.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      worktrees: [
        {
          path: '/repo',
          head: 'a'.repeat(40),
          branch: 'main',
          detached: false,
          bare: false,
          isMain: true,
          isWorkspace: true,
        },
      ],
    });
    listWorkspaceSessions.mockResolvedValue([]);
    mount('worktrees');
    await flush();

    const tab = document.getElementById('git-dialog-tab-worktrees');
    expect(tab?.getAttribute('aria-selected')).toBe('true');
    expect(workspaceGitWorktrees).toHaveBeenCalledTimes(1);
    // A row, not a phrase: "this workspace" is also a substring of the
    // "Git is not available for this workspace" placeholder, so asserting it
    // passes even when the tab renders nothing.
    expect(
      document.body.querySelectorAll('[data-testid="git-worktree-row"]'),
    ).toHaveLength(1);
  });

  it('falls back to the diff view when PRs are requested without the capability', async () => {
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
    mount('prs');
    await flush();

    expect(document.getElementById('git-dialog-tab-prs')).toBeNull();
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  it('wraps arrow-key navigation across all three tabs', async () => {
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
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      pullRequests: [],
    });
    mockState.capabilities = { features: ['workspace_github_prs'] };
    mount('prs');
    await flush();

    const press = (id: string, key: string) =>
      act(async () => {
        document
          .getElementById(id)
          ?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });

    // ArrowRight on the last tab wraps to the first.
    await press('git-dialog-tab-prs', 'ArrowRight');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');

    // ArrowLeft on the first tab wraps to the last.
    await press('git-dialog-tab-diff', 'ArrowLeft');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-prs')
        ?.getAttribute('aria-selected'),
    ).toBe('true');

    // Home/End jump to the ends of the three-tab list.
    await press('git-dialog-tab-prs', 'Home');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    await press('git-dialog-tab-diff', 'End');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-prs')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  it('refuses to commit when the diff lists no uncommitted files', async () => {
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
    workspaceGitCommit.mockResolvedValue({
      sha: 'abc1234',
      subject: 'test commit',
    });
    workspaceGitPush.mockResolvedValue({
      success: true,
      output: '',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            gitCwd="/worktrees/wt"
            sessionId="session-worktree"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    );
    expect(textarea).toBeTruthy();

    // Set the commit message via React's onChange.
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'fix: test commit');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    // Click "Commit & Push".
    const buttons = document.body.querySelectorAll(
      '[data-web-shell-dialog] button',
    );
    const commitPushBtn = Array.from(buttons).find((b) =>
      b.textContent?.includes('Commit and Push'),
    );
    expect(commitPushBtn).toBeTruthy();

    await act(async () => {
      commitPushBtn!.click();
    });
    await flush();

    // Nothing is selected, so the dialog must not reach the daemon with an
    // empty pathspec (git rejects it) and must tell the user why.
    expect(workspaceGitCommit).not.toHaveBeenCalled();
    expect(workspaceGitPush).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'Nothing to commit — the working tree is clean',
    );
  });

  it('commits only the selected files and leaves the rest dirty', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 3,
      linesAdded: 2,
      linesRemoved: 0,
      files: [
        {
          path: 'a.ts',
          added: 1,
          removed: 0,
          isBinary: false,
          isUntracked: false,
          isDeleted: false,
          truncated: false,
        },
        {
          path: 'b.ts',
          added: 1,
          removed: 0,
          isBinary: false,
          isUntracked: false,
          isDeleted: false,
          truncated: false,
        },
        {
          path: 'c.ts',
          added: 0,
          removed: 0,
          isBinary: false,
          isUntracked: true,
          isDeleted: false,
          truncated: false,
        },
      ],
      hiddenCount: 0,
    });
    workspaceGitCommit.mockResolvedValue({
      sha: 'abc1234',
      subject: 'fix: a only',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            gitCwd="/worktrees/wt"
            sessionId="session-worktree"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const checkboxes = Array.from(
      document.body.querySelectorAll<HTMLInputElement>(
        '[data-web-shell-dialog] input[type="checkbox"]',
      ),
    );
    // Every dirty file starts selected.
    expect(checkboxes.map((box) => box.checked)).toEqual([true, true, true]);

    // Uncheck b.ts so it stays out of this commit.
    await act(async () => {
      checkboxes[1].click();
    });

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    );
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'fix: a only');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const commitBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-dialog] button',
      ),
    ).find(
      (b) =>
        b.textContent?.trim() === 'Commit' && b.getAttribute('role') !== 'tab',
    );
    expect(commitBtn).toBeTruthy();
    await act(async () => {
      commitBtn!.click();
    });
    await flush();

    expect(workspaceGitCommit).toHaveBeenCalledWith(
      'fix: a only',
      { paths: ['a.ts', 'c.ts'] },
      '/worktrees/wt',
      'session-worktree',
    );
    // The diff is re-read after a successful commit so the checklist matches
    // what is still dirty.
    expect(workspaceGitDiff.mock.calls.length).toBeGreaterThan(1);
  });

  it.each(['complete', 'failed', 'capped'])(
    'leaves a stale rename source out when the fresh listing is %s',
    async (refresh) => {
      const file = (path: string, oldPath?: string) => ({
        path,
        oldPath,
        added: 1,
        removed: 0,
        isBinary: false,
        isUntracked: false,
        isDeleted: false,
        truncated: false,
      });
      const listing = (files: ReturnType<typeof file>[]) => ({
        v: 1,
        workspaceCwd: '/repo',
        available: true,
        filesCount: files.length,
        linesAdded: 1,
        linesRemoved: 0,
        files,
        hiddenCount: 0,
      });
      // The snapshot shows `b.ts` renamed from `old.ts`. By the click the old
      // name carries a different file, so the commit-time read no longer pairs
      // the two and `old.ts` is a row of its own that the user left unchecked.
      workspaceGitDiff.mockResolvedValue(listing([file('b.ts', 'old.ts')]));
      workspaceGitCommit.mockResolvedValue({ sha: 'abc1234', subject: 'x' });

      mount('commit');
      await flush();

      // The snapshot holds one row, the rename's post-image.
      expect(
        document.body.querySelectorAll(
          '[data-web-shell-dialog] input[type="checkbox"]',
        ),
      ).toHaveLength(1);
      if (refresh === 'failed') {
        workspaceGitDiff.mockRejectedValue(new Error('diff unavailable'));
      } else {
        workspaceGitDiff.mockResolvedValue({
          ...listing([file('old.ts'), file('b.ts')]),
          hiddenCount: refresh === 'capped' ? 1 : 0,
        });
      }

      const textarea = document.body.querySelector(
        '[data-web-shell-dialog] textarea',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )?.set?.call(textarea, 'feat: b only');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await flush();

      const commitBtn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-dialog] button',
        ),
      ).find(
        (b) =>
          b.textContent?.trim() === 'Commit' &&
          b.getAttribute('role') !== 'tab',
      )!;
      await act(async () => {
        commitBtn.click();
      });
      await flush();

      // The old name is not one of the rows the user ticked; naming it would
      // publish whatever now sits there in place of a deletion they never
      // selected.
      expect(workspaceGitCommit).toHaveBeenCalledWith(
        'feat: b only',
        { paths: ['b.ts'] },
        undefined,
        undefined,
      );
    },
  );

  it('keeps a deliberate unselect-all across a refresh', async () => {
    const file = (path: string) => ({
      path,
      added: 1,
      removed: 0,
      isBinary: false,
      isUntracked: false,
      isDeleted: false,
      truncated: false,
    });
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 2,
      linesAdded: 2,
      linesRemoved: 0,
      files: [file('a.ts'), file('b.ts')],
      hiddenCount: 0,
    });
    workspaceGitCommit.mockResolvedValue({ sha: 'abc1234', subject: 'x' });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const checkboxes = () =>
      Array.from(
        document.body.querySelectorAll<HTMLInputElement>(
          '[data-web-shell-dialog] input[type="checkbox"]',
        ),
      );
    expect(checkboxes().map((box) => box.checked)).toEqual([true, true]);

    // Uncheck everything, then leave and re-enter the commit view.
    await act(async () => {
      for (const box of checkboxes()) box.click();
    });
    // Switch tabs inside the SAME tree, so the refresh runs through
    // `applyCommitFiles` and the component keeps its selection state.
    await act(async () => {
      document.getElementById('git-dialog-tab-diff')!.click();
    });
    await flush();
    await act(async () => {
      document.getElementById('git-dialog-tab-commit')!.click();
    });
    await flush();

    // The refresh must not resurrect rows the user cleared: the next Commit
    // click has to stay empty rather than commit both files.
    expect(checkboxes().map((box) => box.checked)).toEqual([false, false]);
    const textarea = document.body.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-dialog] textarea',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(textarea, 'commit selected files');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const commit = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-dialog] button',
      ),
    ).find(
      (button) =>
        button.textContent?.trim() === 'Commit' &&
        button.getAttribute('role') !== 'tab',
    )!;
    const reads = workspaceGitDiff.mock.calls.length;
    await act(async () => commit.click());
    await flush();
    expect(document.body.textContent).toContain(
      'Select at least one file to commit.',
    );
    expect(workspaceGitDiff).toHaveBeenCalledTimes(reads);
    expect(workspaceGitCommit).not.toHaveBeenCalled();
  });

  it('re-reads the diff so a second commit in the same dialog still commits', async () => {
    // The checklist is a snapshot, and the refresh after a successful commit
    // empties it. A Commit click then carries `paths: []` and is refused while
    // the tree is dirty again, so the request is built from a fresh listing.
    const file = (path: string) => ({
      path,
      added: 1,
      removed: 0,
      isBinary: false,
      isUntracked: false,
      isDeleted: false,
      truncated: false,
    });
    const oneFile = (path: string) => ({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 1,
      linesAdded: 1,
      linesRemoved: 0,
      files: [file(path)],
      hiddenCount: 0,
    });
    // The refresh that follows a successful commit empties the checklist; the
    // agent's next edit does not re-open the view, so the snapshot stays empty
    // while the tree is dirty again.
    let commitResolved = false;
    let emptyServed = false;
    workspaceGitDiff.mockImplementation(async () => {
      if (commitResolved && !emptyServed) {
        emptyServed = true;
        return { ...oneFile('a.ts'), filesCount: 0, files: [] };
      }
      return oneFile('a.ts');
    });
    let sha = 0;
    workspaceGitCommit.mockImplementation(async () => {
      commitResolved = true;
      return { sha: `abc123${++sha}`, subject: 'committed' };
    });
    mount('commit');
    await flush();

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    )!;
    const typeMessage = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )?.set?.call(textarea, value);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await flush();
    };
    const commitButton = () =>
      Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-dialog] button',
        ),
      ).find(
        (b) =>
          b.textContent?.trim() === 'Commit' &&
          b.getAttribute('role') !== 'tab',
      )!;

    await typeMessage('fix: a');
    await act(async () => {
      commitButton().click();
    });
    await flush();
    // Wait until the post-commit refresh has landed: the checklist is empty
    // while the tree is dirty again.
    for (let i = 0; i < 20; i++) {
      if (
        document.body.querySelectorAll(
          '[data-web-shell-dialog] input[type="checkbox"]',
        ).length === 0
      )
        break;
      await flush();
    }
    expect(
      document.body.querySelectorAll(
        '[data-web-shell-dialog] input[type="checkbox"]',
      ).length,
    ).toBe(0);
    await typeMessage('fix: a again');
    console.log(
      'CHK',
      document.body.querySelectorAll(
        '[data-web-shell-dialog] input[type="checkbox"]',
      ).length,
    );
    // The stale listing is shown again rather than committed blind; the row
    // comes back selected, so the next click commits it.
    await act(async () => {
      commitButton().click();
    });
    await flush();
    console.log(
      'CHK2',
      document.body.querySelectorAll(
        '[data-web-shell-dialog] input[type="checkbox"]',
      ).length,
      'MSG',
      (document.body.querySelector('[data-web-shell-dialog] textarea') || {})
        .value,
    );
    expect(workspaceGitCommit).toHaveBeenCalledTimes(1);
    expect(
      document.body.querySelectorAll(
        '[data-web-shell-dialog] input[type="checkbox"]',
      ).length,
    ).toBe(1);
    await act(async () => {
      commitButton().click();
    });
    await flush();
    console.log('CALLS', JSON.stringify(workspaceGitCommit.mock.calls));

    expect(workspaceGitCommit).toHaveBeenCalledTimes(2);
    expect(workspaceGitCommit).toHaveBeenLastCalledWith(
      'fix: a again',
      { paths: ['a.ts'] },
      undefined,
      undefined,
    );
  });

  it('keeps a deliberate unselect-all across an empty refresh', async () => {
    const file = (path: string) => ({
      path,
      added: 1,
      removed: 0,
      isBinary: false,
      isUntracked: false,
      isDeleted: false,
      truncated: false,
    });
    const twoFiles = {
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 2,
      linesAdded: 2,
      linesRemoved: 0,
      files: [file('a.ts'), file('b.ts')],
      hiddenCount: 0,
    };
    workspaceGitDiff
      .mockResolvedValueOnce(twoFiles)
      // The daemon's empty listing — returned while a merge, rebase or index
      // lock is in progress — must not erase the record of what the user
      // already saw, or the next complete listing re-selects every cleared row.
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/repo',
        available: false,
        filesCount: 0,
        linesAdded: 0,
        linesRemoved: 0,
        files: [],
        hiddenCount: 0,
      })
      .mockResolvedValue(twoFiles);
    mount('commit');
    await flush();

    const checkboxes = () =>
      Array.from(
        document.body.querySelectorAll<HTMLInputElement>(
          '[data-web-shell-dialog] input[type="checkbox"]',
        ),
      );
    expect(checkboxes().map((box) => box.checked)).toEqual([true, true]);

    await act(async () => {
      for (const box of checkboxes()) box.click();
    });
    // Leave and re-enter the commit view: the re-entry runs the empty
    // listing through `applyCommitFiles`, then the next refresh returns the
    // full one.
    await act(async () => {
      document.getElementById('git-dialog-tab-diff')!.click();
    });
    await flush();
    await act(async () => {
      document.getElementById('git-dialog-tab-commit')!.click();
    });
    await flush();

    expect(checkboxes().map((box) => box.checked)).toEqual([false, false]);
    expect(workspaceGitCommit).not.toHaveBeenCalled();
  });

  it('commits everything when the daemon caps the file list', async () => {
    const file = (path: string) => ({
      path,
      added: 1,
      removed: 0,
      isBinary: false,
      isUntracked: false,
      isDeleted: false,
      truncated: false,
    });
    // 60 dirty files, 50 rows: a paths-only commit would silently leave 10.
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 60,
      linesAdded: 60,
      linesRemoved: 0,
      files: Array.from({ length: 50 }, (_, i) => file(`f${i}.ts`)),
      hiddenCount: 10,
    });
    workspaceGitCommit.mockResolvedValue({ sha: 'abc1234', subject: 'x' });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    );
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'feat: everything');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const commitBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-dialog] button',
      ),
    ).find(
      (b) =>
        b.textContent?.trim() === 'Commit' && b.getAttribute('role') !== 'tab',
    );
    await act(async () => {
      commitBtn!.click();
    });
    await flush();

    // `all` and `paths` are mutually exclusive on the route, so the request
    // must carry `all` alone.
    expect(workspaceGitCommit).toHaveBeenCalledWith(
      'feat: everything',
      { all: true },
      undefined,
      undefined,
    );
    // A capped listing cannot honor a per-row selection: the rows it dropped
    // would silently stay uncommitted. The rendered rows are disabled and a
    // notice says the whole tree will be committed, so an unchecked row can
    // never promise an exclusion the request cannot carry.
    const cappedCheckboxes = Array.from(
      document.body.querySelectorAll<HTMLInputElement>(
        '[data-web-shell-dialog] input[type="checkbox"]',
      ),
    );
    expect(cappedCheckboxes.length).toBeGreaterThan(0);
    expect(cappedCheckboxes.every((box) => box.disabled)).toBe(true);
    expect(document.body.textContent).toContain(
      'The list is truncated — committing every change',
    );
  });

  it('refuses to commit everything when the listing never loaded', async () => {
    // A rejected listing leaves `commitFiles` null while `commitListComplete`
    // keeps its initial `true`. Falling through to `all` would commit the
    // whole tree with no checklist and nothing disclosing it, so the click is
    // refused and the dialog says why while the list is still absent.
    workspaceGitDiff.mockRejectedValue(new Error('daemon 5xx'));
    workspaceGitCommit.mockResolvedValue({ sha: 'abc1234', subject: 'x' });
    mount('commit');
    await flush();

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    );
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'feat: everything');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const commitBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-dialog] button',
      ),
    ).find(
      (b) =>
        b.textContent?.trim() === 'Commit' && b.getAttribute('role') !== 'tab',
    );
    await act(async () => {
      commitBtn!.click();
    });
    await flush();

    expect(workspaceGitCommit).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'The file list is still loading — try again shortly',
    );
  });

  it.each([false, true])(
    'requires an explicit commit-all action when an incomplete listing has no rows (available: %s)',
    async (available) => {
      workspaceGitDiff.mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        available,
        filesCount: available ? 501 : 0,
        linesAdded: 0,
        linesRemoved: 0,
        files: [],
        hiddenCount: available ? 501 : 0,
      });
      workspaceGitCommit.mockResolvedValue({ sha: 'abc1234', subject: 'x' });
      mount('commit');
      await flush();

      const textarea = document.body.querySelector(
        '[data-web-shell-dialog] textarea',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )?.set?.call(textarea, 'fix: everything');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const buttons = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-dialog] button:not([role="tab"])',
        ),
      ).filter((button) =>
        ['Commit All Changes', 'Commit All Changes and Push'].includes(
          button.textContent?.trim() ?? '',
        ),
      );
      expect(buttons.map((button) => button.disabled)).toEqual([false, false]);
      expect(document.body.textContent).toContain('No file list is available.');
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            ctrlKey: true,
            bubbles: true,
          }),
        );
      });
      expect(workspaceGitCommit).not.toHaveBeenCalled();
      await act(async () => buttons[0]!.click());
      expect(workspaceGitCommit).toHaveBeenCalledWith(
        'fix: everything',
        { all: true },
        undefined,
        undefined,
      );
    },
  );

  it('clamps to the diff view when the capability is withdrawn mid-session', async () => {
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
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      pullRequests: [],
    });
    mockState.capabilities = { features: ['workspace_github_prs'] };
    mount('prs');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-prs')
        ?.getAttribute('aria-selected'),
    ).toBe('true');

    // A daemon reconnect resets capabilities to undefined; the PR tab must
    // disappear and the dialog must fall back to a rendered, selected tab
    // with intact ARIA wiring.
    mockState.capabilities = undefined;
    rerender('prs');
    await flush();

    expect(document.getElementById('git-dialog-tab-prs')).toBeNull();
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(
      document
        .getElementById('git-dialog-panel')
        ?.getAttribute('aria-labelledby'),
    ).toBe('git-dialog-tab-diff');
  });

  it('lets arrow keys leave the commit tab back to the regular tabs', async () => {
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

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const commitTab = document.getElementById('git-dialog-tab-commit');
    expect(commitTab).toBeTruthy();

    // Commit is the rightmost tab; ArrowLeft moves to the last regular tab
    // (log, since the PR tab is absent without the capability) instead of
    // being swallowed.
    await act(async () => {
      commitTab?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
    });
    await flush();

    expect(
      document
        .getElementById('git-dialog-tab-commit')
        ?.getAttribute('aria-selected'),
    ).toBe('false');
    expect(
      document
        .getElementById('git-dialog-tab-log')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  it('offers a retry when the PR base-branch list fails to load', async () => {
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
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitBranches.mockRejectedValueOnce(new Error('boom'));
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // Open the PR form so the base-branch dropdown fetches (and fails).
    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    expect(createPrBtn).toBeTruthy();
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    // Open the base-branch dropdown: it must show an error + retry, not a
    // permanent "Loading…".
    const branchTrigger = document.body.querySelector(
      'button[aria-label="Base branch"]',
    );
    expect(branchTrigger).toBeTruthy();
    await act(async () => {
      (branchTrigger as HTMLButtonElement).click();
    });
    await flush();

    expect(document.body.textContent).toContain('Failed to load branches');
    const retryBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Retry'),
    );
    expect(retryBtn).toBeTruthy();

    // Retry succeeds and renders the fetched branches.
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    await act(async () => {
      retryBtn!.click();
    });
    await flush();

    expect(document.body.textContent).not.toContain('Failed to load branches');
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
  });

  it('commits without pushing when only the Commit button is clicked', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 1,
      linesAdded: 1,
      linesRemoved: 0,
      files: [DIRTY_FILE],
      hiddenCount: 0,
    });
    workspaceGitCommit.mockResolvedValue({
      sha: 'abc1234',
      subject: 'test commit',
    });
    workspaceGitPush.mockResolvedValue({ success: true, output: '' });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    );
    expect(textarea).toBeTruthy();

    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'fix: commit only');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const buttons = document.body.querySelectorAll(
      '[data-web-shell-dialog] button',
    );
    const commitBtn = Array.from(buttons).find(
      (b) =>
        b.textContent?.includes('Commit') &&
        !b.textContent?.includes('Push') &&
        b.getAttribute('role') !== 'tab',
    );
    expect(commitBtn).toBeTruthy();
    expect((commitBtn as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      commitBtn!.click();
    });
    await flush();

    expect(workspaceGitCommit).toHaveBeenCalledWith(
      'fix: commit only',
      { paths: ['a.ts'] },
      undefined,
      undefined,
    );
    expect(workspaceGitPush).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Committed abc1234');
  });

  it('reports commit-success-push-failed when the push rejects', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 1,
      linesAdded: 1,
      linesRemoved: 0,
      files: [DIRTY_FILE],
      hiddenCount: 0,
    });
    workspaceGitCommit.mockResolvedValue({
      sha: 'def5678',
      subject: 'test commit',
    });
    workspaceGitPush.mockRejectedValue(new Error('network unreachable'));

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    );
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'fix: will fail push');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const buttons = document.body.querySelectorAll(
      '[data-web-shell-dialog] button',
    );
    const commitPushBtn = Array.from(buttons).find((b) =>
      b.textContent?.includes('Commit and Push'),
    );
    expect(commitPushBtn).toBeTruthy();

    await act(async () => {
      commitPushBtn!.click();
    });
    await flush();

    expect(workspaceGitCommit).toHaveBeenCalled();
    expect(workspaceGitPush).toHaveBeenCalled();
    expect(document.body.textContent).toContain('def5678');
    expect(document.body.textContent).toContain('network unreachable');
  });

  it('creates a pull request via the SDK', async () => {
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
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 99,
      url: 'https://github.com/o/r/pull/99',
    });
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // Open the PR form.
    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    expect(createPrBtn).toBeTruthy();
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    // Fill in the PR title.
    const titleInput = document.body.querySelector(
      '[data-web-shell-dialog] input',
    );
    expect(titleInput).toBeTruthy();
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(titleInput, 'feat: add new feature');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    // Submit the PR.
    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    expect(submitBtn).toBeTruthy();
    await act(async () => {
      submitBtn!.click();
    });
    await flush();

    expect(workspaceGitHubCreatePullRequest).toHaveBeenCalledWith(
      {
        title: 'feat: add new feature',
        body: undefined,
        base: 'main',
      },
      undefined,
      undefined,
    );
    expect(document.body.textContent).toContain('#99');
  });

  it('binds the created PR to the current session', async () => {
    workspaceGitDiff.mockResolvedValue({
      files: [],
      linesAdded: 0,
      linesRemoved: 0,
      hiddenCount: 0,
    });
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 99,
      url: 'https://github.com/o/r/pull/99',
    });
    updateSessionMetadata.mockResolvedValue({});
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            sessionId="sess-1"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    expect(createPrBtn).toBeTruthy();
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    const titleInput = document.body.querySelector(
      '[data-web-shell-dialog] input',
    );
    expect(titleInput).toBeTruthy();
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(titleInput, 'feat: add new feature');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    expect(submitBtn).toBeTruthy();
    await act(async () => {
      submitBtn!.click();
    });
    await flush();

    expect(updateSessionMetadata).toHaveBeenCalledWith('sess-1', {
      pr: {
        number: 99,
        url: 'https://github.com/o/r/pull/99',
        state: 'open',
      },
    });
  });

  it('keeps the PR-creation success when the session binding fails', async () => {
    workspaceGitDiff.mockResolvedValue({
      files: [],
      linesAdded: 0,
      linesRemoved: 0,
      hiddenCount: 0,
    });
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 99,
      url: 'https://github.com/o/r/pull/99',
    });
    updateSessionMetadata.mockRejectedValue(new Error('daemon gone'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            sessionId="sess-1"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    const titleInput = document.body.querySelector(
      '[data-web-shell-dialog] input',
    );
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(titleInput, 'feat: add new feature');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    await act(async () => {
      submitBtn!.click();
    });
    await flush();
    // Let the rejected binding promise settle.
    await flush();

    expect(updateSessionMetadata).toHaveBeenCalledWith('sess-1', {
      pr: {
        number: 99,
        url: 'https://github.com/o/r/pull/99',
        state: 'open',
      },
    });
    // The binding failure is a warning only — the created PR status stays.
    expect(document.body.textContent).toContain('#99');
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('binds the PR to the freshly resolved session after a stale-id retry', async () => {
    workspaceGitDiff.mockResolvedValue({
      files: [{ path: 'a.ts', added: 3, removed: 1, isBinary: false }],
      linesAdded: 3,
      linesRemoved: 1,
      hiddenCount: 0,
    });
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 99,
      url: 'https://github.com/o/r/pull/99',
    });
    updateSessionMetadata.mockResolvedValue({});
    // The prop session is dead (daemon restarted); the dialog's side query
    // force-creates a fresh one and the ref must keep it across re-renders
    // until doCreatePr binds the PR.
    btwSession
      .mockRejectedValueOnce(new Error('no session'))
      .mockResolvedValue({ answer: 'feat: change a' });
    // The resolver's list path returns the dead id (generation's first
    // btwSession fails on it); the force-create path returns the fresh id.
    const resolveSessionForWorkspace = vi
      .fn()
      .mockImplementation((_cwd: string, force?: boolean) =>
        Promise.resolve(force ? 'sess-fresh' : 'sess-stale'),
      );
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            sessionId="sess-stale"
            resolveSessionForWorkspace={resolveSessionForWorkspace}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();
    await flush();

    // Commit-message generation ran through the retry: first call on the
    // stale id failed, the retry hit the fresh id.
    expect(btwSession).toHaveBeenCalledTimes(2);
    expect(btwSession.mock.calls[0]?.[0]).toBe('sess-stale');
    expect(btwSession.mock.calls[1]?.[0]).toBe('sess-fresh');

    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    expect(createPrBtn).toBeTruthy();
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    const titleInput = document.body.querySelector(
      '[data-web-shell-dialog] input',
    );
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(titleInput, 'feat: change a');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    expect(submitBtn).toBeTruthy();
    await act(async () => {
      submitBtn!.click();
    });
    await flush();

    expect(updateSessionMetadata).toHaveBeenCalledWith('sess-fresh', {
      pr: {
        number: 99,
        url: 'https://github.com/o/r/pull/99',
        state: 'open',
      },
    });
  });

  it('offers an autofix button right after creating a PR and closes the dialog on click', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      isGitRepo: true,
      files: [],
    });
    workspaceGit.mockResolvedValue({ branch: 'feat/autofix', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 108,
      url: 'https://github.com/o/r/pull/108',
    });
    updateSessionMetadata.mockResolvedValue({});
    mockState.capabilities = { features: ['workspace_github_prs'] };

    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const autofixCtx: AutofixPrContextValue = {
      watchIndex: new Map(),
      lists: new Map(),
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={autofixCtx}>
            <GitDialog
              workspaceCwd="/repo"
              initialView="commit"
              onClose={onClose}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();

    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    const titleInput = document.body.querySelector<HTMLInputElement>(
      '[data-web-shell-dialog] input',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(titleInput, 'feat: new PR');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    await act(async () => {
      submitBtn!.click();
    });
    await flush();

    const autofixBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="autofix-pr-action"]',
    );
    expect(autofixBtn?.textContent).toBe('Watch and fix');
    await act(async () => {
      autofixBtn!.click();
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/108',
      workspaceCwd: '/repo',
      sessionTitle: 'Autofix PR #108',
    });
  });
});
