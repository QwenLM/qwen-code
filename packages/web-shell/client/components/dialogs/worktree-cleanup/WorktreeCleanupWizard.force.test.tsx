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
  DaemonGitWorktree,
  DaemonGitWorktreeStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../../i18n';
import {
  classifyWorktreeGovernance,
  type WorktreeGovernanceEntry,
} from './worktree-cleanup-model';
import {
  WorktreeCleanupWizard,
  type WorktreeWizardState,
} from './WorktreeCleanupWizard';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const OLD_DATE = '2026-12-01T00:00:00.000Z';

function makeEntry(
  worktreeOverrides: Partial<DaemonGitWorktree>,
  statusOverrides: Partial<DaemonGitWorktreeStatus> = {},
  sessions: DaemonSessionSummary[] = [],
): WorktreeGovernanceEntry {
  const slug = worktreeOverrides.slug ?? 'wt-1';
  const wt: DaemonGitWorktree = {
    path: `/repo/.qwen/worktrees/${slug}`,
    head: 'a'.repeat(40),
    branch: `qwen/${slug}`,
    detached: false,
    bare: false,
    isMain: false,
    isWorkspace: false,
    slug,
    ...worktreeOverrides,
  };
  return classifyWorktreeGovernance(
    wt,
    {
      kind: 'ready',
      data: {
        v: 1,
        path: wt.path,
        available: true,
        branch: 'qwen/wt-1',
        detached: false,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
        ahead: 0,
        behind: 0,
        ...statusOverrides,
      },
    },
    sessions,
    NOW,
    '/repo',
  );
}

const mergedSession: DaemonSessionSummary = {
  sessionId: 'sess-merged',
  workspaceCwd: '/repo',
  createdAt: OLD_DATE,
  updatedAt: OLD_DATE,
  prs: [{ number: 12, url: 'https://example/12', state: 'merged' }],
};

const safeEntry = makeEntry(
  { slug: 'safe-wt', hasNodeModules: true, hasDist: true },
  {},
  [mergedSession],
);
const dirtyForceEntry = makeEntry(
  { slug: 'dirty-force', hasNodeModules: true, hasDist: false },
  { unstaged: 2 },
  [mergedSession],
);
const lockedForceEntry = makeEntry(
  {
    slug: 'locked-force',
    locked: 'manual',
    hasDist: true,
    sessionSummary: {
      totalCount: 1,
      activeCount: 0,
      archivedCount: 1,
      runningCount: 0,
    },
  },
  {},
  [],
);
const runningMergedEntry = makeEntry({ slug: 'running-merged' }, {}, [
  { ...mergedSession, sessionId: 'sess-running', hasActivePrompt: true },
]);

const entryByPath = new Map<string, WorktreeGovernanceEntry>(
  [safeEntry, dirtyForceEntry, lockedForceEntry, runningMergedEntry].map(
    (entry) => [entry.worktree.path, entry],
  ),
);

let container: HTMLDivElement;
let root: Root;

function renderWizard(state: WorktreeWizardState) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WorktreeCleanupWizard
          state={state}
          entryByPath={entryByPath}
          onTogglePreviewPath={vi.fn()}
          onToggleForceOptIn={vi.fn()}
          onCancelPreview={vi.fn()}
          onConfirmRun={vi.fn()}
          onStopRun={vi.fn()}
          onDismissSummary={vi.fn()}
        />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = undefined as unknown as HTMLDivElement;
  root = undefined as unknown as Root;
});

// The opt-in-to-execution wiring and the confirm label's force counts are
// pinned at a stronger layer by GitWorktreesDialog.force.test.tsx, which
// drives the real model/runner and asserts the per-path force call args.
describe('WorktreeCleanupWizard force flow', () => {
  it('disables confirmation when only force candidates exist until opted in', () => {
    renderWizard({
      stage: 'preview',
      targetPaths: [],
      forceTargetPaths: [
        dirtyForceEntry.worktree.path,
        lockedForceEntry.worktree.path,
      ],
      forceConfirmed: false,
    });
    const confirm = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-batch-confirm"]',
    )!;
    expect(confirm.disabled).toBe(true);
    expect(confirm.textContent).toBe('Confirm removal (0)');
    expect(container.textContent).toContain('Preview batch removal (2)');

    renderWizard({
      stage: 'preview',
      targetPaths: [],
      forceTargetPaths: [
        dirtyForceEntry.worktree.path,
        lockedForceEntry.worktree.path,
      ],
      forceConfirmed: true,
    });
    const enabled = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-batch-confirm"]',
    )!;
    expect(enabled.disabled).toBe(false);
    expect(enabled.textContent).toBe('Confirm force removal (2)');
    expect(container.textContent).toContain('Preview batch removal (2)');
    expect(container.textContent).not.toContain('excluded automatically');
    expect(container.textContent).not.toContain('always skipped');
    expect(container.textContent).not.toContain('Preview safe removal');
  });

  it('distinguishes force removals in running progress and summary while keeping refusal/skipped lists', () => {
    renderWizard({
      stage: 'running',
      progress: {
        total: 3,
        completed: 2,
        removed: 2,
        skipped: 0,
        refused: 0,
        forced: 1,
      },
      stopping: false,
    });
    expect(container.textContent).toContain('Force-removed: 1');

    renderWizard({
      stage: 'summary',
      summary: {
        total: 4,
        removed: [
          {
            path: safeEntry.worktree.path,
            name: 'safe-wt',
            directoryRemains: false,
          },
          {
            path: dirtyForceEntry.worktree.path,
            name: 'dirty-force',
            directoryRemains: false,
            forced: true,
          },
        ],
        skipped: [
          {
            path: lockedForceEntry.worktree.path,
            name: 'locked-force',
            reason: 'locked',
          },
        ],
        refused: [
          {
            path: runningMergedEntry.worktree.path,
            name: 'running-merged',
            code: 'worktree_in_use',
            message: 'Sessions are still running in this worktree',
          },
        ],
        aborted: false,
      },
    });
    const panel = container.querySelector(
      '[data-testid="worktree-batch-panel"]',
    )!;
    expect(panel.textContent).toContain('Removed: 2');
    expect(panel.textContent).toContain('Force-removed: 1');
    expect(panel.textContent).toContain('Refused / failed: 1');
    expect(panel.textContent).toContain(
      'worktree_in_use: Sessions are still running in this worktree',
    );
    expect(panel.textContent).toContain('Skipped: 1');
    expect(panel.textContent).toContain('Protected: locked worktree');
  });
});
