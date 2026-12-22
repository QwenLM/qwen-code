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

const { GitWorktreesContent, HARD_BLOCK_CODES } = await import(
  './GitWorktreesDialog'
);

let container: HTMLDivElement;
let root: Root;

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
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

function button(label: string): HTMLButtonElement {
  const match = Array.from(document.body.querySelectorAll('button')).find(
    (b) => b.textContent === label || b.getAttribute('aria-label') === label,
  );
  if (!match) throw new Error(`no button "${label}"`);
  return match;
}

function rejection(body: Record<string, unknown>): Error {
  return Object.assign(new Error('request failed'), { body });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

const MAIN = {
  path: '/repo',
  head: 'a'.repeat(40),
  branch: 'main',
  detached: false,
  bare: false,
  isMain: true,
  isWorkspace: true,
};
const FEATURE = {
  path: '/repo/.qwen/worktrees/swift-fox',
  head: 'b'.repeat(40),
  branch: 'qwen/swift-fox',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'swift-fox',
};

function listPayload(worktrees: unknown[], available = true) {
  return { v: 1 as const, workspaceCwd: '/repo', available, worktrees };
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

describe('GitWorktreesContent hard-block set', () => {
  it('honors a second hard-block code at both the classifier and the panel', async () => {
    // The hard-block set is the single source of truth: a code added to it
    // must be honored at every site. The classifier must still settle it as a
    // structured refusal (counts and warnings, not the raw daemon words), and
    // the panel must still withhold the override. Hardcoding `worktree_in_use`
    // at either site instead of consulting the set would fail this.
    const secondCode = 'worktree_second_hard_block_probe';
    HARD_BLOCK_CODES.add(secondCode);
    try {
      workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
      listWorkspaceSessions.mockResolvedValue([]);
      workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
      workspaceGitRemoveWorktree.mockRejectedValue(
        rejection({
          code: secondCode,
          error: 'RAW-SECOND-HARD-BLOCK-WORDS',
          changes: 4,
        }),
      );
      mount();
      await flush();

      await act(async () => {
        button('Remove worktree swift-fox').click();
      });
      await act(async () => {
        button('Remove').click();
      });
      await flush();

      const text = document.body.textContent ?? '';
      // Structured refusal, not the generic error path: the classifier kept
      // the code's counts and warnings instead of forwarding the raw words.
      expect(text).toContain('4 uncommitted change(s) would be discarded.');
      expect(text).not.toContain('RAW-SECOND-HARD-BLOCK-WORDS');
      // No override is offered for a hard block, under any label.
      expect(text).not.toContain('Remove anyway');
      expect(() => button('Remove anyway')).toThrow();
      expect(() => button('Remove')).toThrow();
      expect(
        document.body.querySelectorAll('[role="alert"] button'),
      ).toHaveLength(1);
      expect(button('Cancel')).toBeTruthy();
      // Only the first, non-forced attempt was ever sent.
      expect(workspaceGitRemoveWorktree).toHaveBeenCalledTimes(1);
      expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(FEATURE.path, {
        force: false,
      });
    } finally {
      HARD_BLOCK_CODES.delete(secondCode);
    }
  });
});
