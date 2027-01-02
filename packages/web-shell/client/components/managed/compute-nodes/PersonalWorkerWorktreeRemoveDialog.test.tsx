// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { flushMicrotasks } from './personal-worker-test-fixtures';
import { PersonalWorkerWorktreeRemoveDialog } from './PersonalWorkerWorktreeRemoveDialog';
import { WorkerGatewayClientError } from './worker-gateway-client';
import type { WorktreePreflightRemoveResult } from './worker-worktree-client';

function makePreflight(
  overrides: Partial<WorktreePreflightRemoveResult> = {},
): WorktreePreflightRemoveResult {
  return {
    isLinkedWorktree: true,
    canonicalRoot: '/srv/git/.qwen-worker-worktrees/qwen-code/feat-dw5',
    branch: 'feat/dw5',
    supportsExpectedBranch: true,
    canRemove: true,
    forceOverridable: true,
    blockers: [],
    dirtyCount: 0,
    untrackedCount: 0,
    unpushedCount: 0,
    ignoredCount: 0,
    scanComplete: true,
    ...overrides,
  };
}

describe('PersonalWorkerWorktreeRemoveDialog', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function dialog() {
    return document.querySelector<HTMLElement>('[role="dialog"]')!;
  }

  function buttonByText(label: string): HTMLButtonElement | undefined {
    return Array.from(
      dialog().querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes(label));
  }

  function checkboxByLabel(fragment: string): HTMLButtonElement | undefined {
    const label = Array.from(
      dialog().querySelectorAll<HTMLLabelElement>('label'),
    ).find((el) => el.textContent?.includes(fragment));
    if (!label?.htmlFor) return undefined;
    return (
      (document.getElementById(label.htmlFor) as HTMLButtonElement | null) ??
      undefined
    );
  }

  it.each([false, undefined])(
    'does not equate zero counts or prior absence with deletion (scanComplete=%s)',
    async (scanComplete) => {
      const onRemoved = vi.fn();
      const remove = vi.fn().mockResolvedValue({
        ok: true,
        branchDeleted: false,
        workspaceUnbound: true,
        alreadyRemoved: true,
        worktreeRemoved: true,
      });
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <PersonalWorkerWorktreeRemoveDialog
              open
              workspaceId="pw_123"
              label="repo"
              preflightRemoveWorktree={async () =>
                makePreflight({ scanComplete, workspaceUnbound: true })
              }
              removeWorktree={remove}
              onRemoved={onRemoved}
              onOpenChange={vi.fn()}
            />
          </I18nProvider>,
        ),
      );
      await flushMicrotasks();
      expect(dialog().textContent).toContain('Workspace unbound.');
      expect(dialog().textContent).toContain(
        scanComplete === false
          ? 'Scan incomplete'
          : 'Scan completeness unknown',
      );
      expect(dialog().textContent).not.toContain('clean and safe');
      await act(async () =>
        checkboxByLabel('Also delete local branch')!.click(),
      );
      await act(async () => buttonByText('Delete worktree & unbind')!.click());
      await flushMicrotasks();
      expect(dialog().textContent).toContain(
        'Directory deletion not confirmed',
      );
      expect(dialog().textContent).not.toContain('Worktree deleted');
      expect(onRemoved).not.toHaveBeenCalled();
      await act(async () => buttonByText('Close')!.click());
      expect(onRemoved).toHaveBeenCalledTimes(1);
    },
  );

  it('calls preflightRemove on open and defaults to keeping the local branch (D2)', async () => {
    const preflightRemoveWorktree = vi.fn().mockResolvedValue(makePreflight());
    const removeWorktree = vi.fn().mockResolvedValue({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: false,
    });
    const onRemoved = vi.fn();
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            onRemoved={onRemoved}
            onOpenChange={onOpenChange}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(preflightRemoveWorktree).toHaveBeenCalledWith(
      'pw_fedcba9876543210',
      expect.any(AbortSignal),
    );
    expect(dialog().textContent).toContain(
      '/srv/git/.qwen-worker-worktrees/qwen-code/feat-dw5',
    );
    expect(checkboxByLabel('Also delete local branch')).toBeDefined();
    expect(checkboxByLabel('Force-delete local branch')).toBeUndefined();

    const submit = buttonByText('Delete worktree & unbind')!;
    expect(submit.disabled).toBe(false);
    await act(async () => {
      submit.click();
    });
    await flushMicrotasks();

    expect(removeWorktree).toHaveBeenCalledWith(
      'pw_fedcba9876543210',
      { force: false },
      expect.any(AbortSignal),
    );
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('disables submit when non-overridable blockers exist and offers unbind-only fallback', async () => {
    const preflightRemoveWorktree = vi.fn().mockResolvedValue(
      makePreflight({
        canRemove: false,
        forceOverridable: false,
        blockers: [
          {
            code: 'worktree_active_lease',
            overridable: false,
            message: 'active lease',
          },
          {
            code: 'worktree_nested_repository',
            overridable: false,
            message: 'nested git repo',
          },
          {
            code: 'worktree_git_busy',
            overridable: false,
            message: 'git busy',
          },
          {
            code: 'worktree_submodule_unsupported',
            overridable: false,
            message: 'submodules',
          },
        ],
      }),
    );
    const removeWorktree = vi.fn();
    const onUnbindOnly = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            onRemoved={vi.fn()}
            onUnbindOnly={onUnbindOnly}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain('Cannot delete this worktree');
    expect(dialog().textContent).toContain('active runtime lease');
    expect(dialog().textContent).toContain('nested Git repository');
    expect(dialog().textContent).toContain('Git operation');
    expect(dialog().textContent).toContain('Git submodules');
    expect(buttonByText('Delete worktree & unbind')!.disabled).toBe(true);
    expect(checkboxByLabel('Also delete local branch')).toBeUndefined();

    const unbind = buttonByText('Unbind only')!;
    await act(async () => {
      unbind.click();
    });
    expect(onUnbindOnly).toHaveBeenCalledTimes(1);
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('shows an unreadable-index blocker as a hard stop with incomplete scan evidence', async () => {
    const preflightRemoveWorktree = vi.fn().mockResolvedValue(
      makePreflight({
        canRemove: false,
        forceOverridable: false,
        scanComplete: false,
        blockers: [
          {
            code: 'workspace_git_unavailable',
            overridable: false,
            message: 'Index safety scan incomplete',
          },
        ],
      }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={vi.fn()}
            onRemoved={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain(
      'The worktree safety scan could not complete',
    );
    expect(dialog().textContent).toContain('Scan incomplete');
    expect(buttonByText('Delete worktree & unbind')!.disabled).toBe(true);
    expect(checkboxByLabel('Also delete local branch')).toBeUndefined();
    expect(checkboxByLabel(/I understand/)).toBeUndefined();
  });

  it('requires explicit force confirmation for overridable dirty and unpushed blockers', async () => {
    const preflightRemoveWorktree = vi.fn().mockResolvedValue(
      makePreflight({
        canRemove: false,
        forceOverridable: true,
        dirtyCount: 3,
        untrackedCount: 1,
        unpushedCount: 2,
        blockers: [
          { code: 'worktree_dirty', overridable: true, message: 'dirty' },
          {
            code: 'worktree_unpushed_commits',
            overridable: true,
            message: 'unpushed',
          },
        ],
      }),
    );
    const removeWorktree = vi.fn().mockResolvedValue({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: false,
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            onRemoved={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain('3 modified files');
    expect(dialog().textContent).toContain('1 untracked file');
    expect(dialog().textContent).toContain('2 unpushed commits');

    const submit = buttonByText('Force delete worktree & unbind')!;
    expect(submit.disabled).toBe(true);

    const forceCheckbox = checkboxByLabel('permanently discard')!;
    await act(async () => {
      forceCheckbox.click();
    });
    expect(submit.disabled).toBe(false);

    await act(async () => {
      submit.click();
    });
    await flushMicrotasks();

    expect(removeWorktree).toHaveBeenCalledWith(
      'pw_fedcba9876543210',
      { force: true },
      expect.any(AbortSignal),
    );
  });

  it('implements D2 safe branch delete vs explicit force branch delete and shows branch-kept notice', async () => {
    const preflightRemoveWorktree = vi.fn().mockResolvedValue(makePreflight());
    const removeWorktree = vi.fn().mockResolvedValue({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: false,
      branchDeleteReason: 'branch_not_merged',
    });
    const onRemoved = vi.fn();
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            onRemoved={onRemoved}
            onOpenChange={onOpenChange}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    // Check deleteBranch (safe -d) -> reveals forceDeleteBranch checkbox
    await act(async () => {
      checkboxByLabel('Also delete local branch')!.click();
    });
    const forceBranchBox = checkboxByLabel('Force-delete local branch')!;
    expect(forceBranchBox).toBeDefined();

    // Toggle forceBranch on then uncheck deleteBranch -> forceDeleteBranch must reset
    await act(async () => {
      forceBranchBox.click();
    });
    await act(async () => {
      checkboxByLabel('Also delete local branch')!.click();
    });
    expect(checkboxByLabel('Force-delete local branch')).toBeUndefined();

    // Re-check deleteBranch only (safe delete)
    await act(async () => {
      checkboxByLabel('Also delete local branch')!.click();
    });
    await act(async () => {
      buttonByText('Delete worktree & unbind')!.click();
    });
    await flushMicrotasks();

    expect(removeWorktree).toHaveBeenCalledWith(
      'pw_fedcba9876543210',
      {
        force: false,
        deleteBranch: true,
        forceDeleteBranch: false,
        expectedBranch: 'feat/dw5',
      },
      expect.any(AbortSignal),
    );
    // Dialog remains open to explain the unmerged branch was preserved
    expect(dialog().textContent).toContain(
      'Worktree deleted; local branch kept',
    );
    expect(dialog().textContent).toContain('unmerged commits');
    expect(onRemoved).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText('Close')!.click();
    });
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  async function renderBranchDialog(
    check: () => Promise<WorktreePreflightRemoveResult>,
    remove: ReturnType<typeof vi.fn>,
  ) {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_123"
            label="repo"
            preflightRemoveWorktree={check}
            removeWorktree={remove}
            onRemoved={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    await flushMicrotasks();
  }

  async function confirmBranchDeletion() {
    await act(async () => checkboxByLabel('Also delete local branch')!.click());
    await act(async () =>
      checkboxByLabel('Force-delete local branch')!.click(),
    );
    await act(async () => buttonByText('Delete worktree & unbind')!.click());
    await flushMicrotasks();
  }

  it('does not submit if the workspace disappears during the branch recheck', async () => {
    let finish!: (preflight: WorktreePreflightRemoveResult) => void;
    const check = vi
      .fn()
      .mockResolvedValueOnce(makePreflight())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const remove = vi.fn();
    await renderBranchDialog(check, remove);
    await confirmBranchDeletion();
    expect(check).toHaveBeenCalledTimes(2);
    await act(async () => root.render(null));
    finish(makePreflight());
    await flushMicrotasks();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    { supportsExpectedBranch: undefined },
    { supportsExpectedBranch: false },
    { branch: null },
    { branch: 'HEAD' },
    { branch: 'feat/../invalid' },
    { branch: ' feat/task' },
  ])('allows only directory cleanup for %j', async (overrides) => {
    const check = vi.fn().mockResolvedValue(makePreflight(overrides));
    const remove = vi.fn().mockResolvedValue({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: false,
    });
    await renderBranchDialog(check, remove);
    expect(checkboxByLabel('Also delete local branch')).toBeUndefined();
    expect(checkboxByLabel('Force-delete local branch')).toBeUndefined();
    await act(async () => buttonByText('Delete worktree & unbind')!.click());
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0][1]).toStrictEqual({ force: false });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it.each([
    { branch: 'other', supportsExpectedBranch: true },
    { branch: null, supportsExpectedBranch: true },
    { branch: 'feat/dw5', supportsExpectedBranch: undefined },
  ])('stops before deletion on recheck change %j', async (latest) => {
    const check = vi
      .fn()
      .mockResolvedValueOnce(makePreflight())
      .mockResolvedValue(makePreflight(latest));
    const remove = vi.fn();
    await renderBranchDialog(check, remove);
    await confirmBranchDeletion();
    expect(check).toHaveBeenCalledTimes(2);
    expect(dialog().textContent).toContain(
      latest.supportsExpectedBranch
        ? 'Worktree status changed'
        : 'Branch deletion is unavailable',
    );
    if (latest.branch === 'other') {
      expect(
        checkboxByLabel('Also delete local branch "other"')!.getAttribute(
          'aria-checked',
        ),
      ).toBe('false');
    } else {
      expect(checkboxByLabel('Also delete local branch')).toBeUndefined();
    }
    expect(checkboxByLabel('Force-delete local branch')).toBeUndefined();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'worktree_branch_changed', 'Worktree status changed'],
    [
      501,
      'worktree_branch_delete_unsupported',
      'Branch deletion is unavailable',
    ],
  ] as const)(
    'clears branch consent on %i %s and keeps unbinding evidence',
    async (status, code, notice) => {
      const branch = 'Feat/原名-Case';
      const confirmed = makePreflight({ branch });
      const check = vi
        .fn()
        .mockResolvedValueOnce(confirmed)
        .mockResolvedValueOnce(confirmed)
        .mockResolvedValue(makePreflight({ branch: 'other' }));
      const remove = vi
        .fn()
        .mockRejectedValueOnce(
          new WorkerGatewayClientError(status, code, 'rejected', {
            workspaceUnbound: true,
          }),
        )
        .mockResolvedValue({
          ok: true,
          worktreeRemoved: true,
          branchDeleted: false,
        });
      await renderBranchDialog(check, remove);
      expect(dialog().textContent).toContain(branch);
      await confirmBranchDeletion();
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0][1]).toStrictEqual({
        force: false,
        deleteBranch: true,
        forceDeleteBranch: true,
        expectedBranch: branch,
      });
      expect(dialog().textContent).toContain(notice);
      expect(dialog().textContent).toContain('Workspace unbound.');
      expect(buttonByText('Delete worktree & unbind')!.disabled).toBe(true);
      expect(check).toHaveBeenCalledTimes(2);
      await act(async () => buttonByText('Recheck worktree')!.click());
      await flushMicrotasks();
      expect(check).toHaveBeenCalledTimes(3);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(dialog().textContent).toContain('Workspace unbound.');
      expect(
        checkboxByLabel('Also delete local branch "other"')!.getAttribute(
          'aria-checked',
        ),
      ).toBe('false');
      expect(checkboxByLabel('Force-delete local branch')).toBeUndefined();
      await act(async () => buttonByText('Delete worktree & unbind')!.click());
      expect(remove).toHaveBeenCalledTimes(2);
      expect(remove.mock.calls[1][1]).toStrictEqual({ force: false });
    },
  );

  it('sends forceDeleteBranch: true when both branch checkboxes are explicitly checked', async () => {
    const preflightRemoveWorktree = vi.fn().mockResolvedValue(makePreflight());
    const removeWorktree = vi.fn().mockResolvedValue({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: true,
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            onRemoved={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      checkboxByLabel('Also delete local branch')!.click();
    });
    await act(async () => {
      checkboxByLabel('Force-delete local branch')!.click();
    });
    await act(async () => {
      buttonByText('Delete worktree & unbind')!.click();
    });
    await flushMicrotasks();

    expect(removeWorktree).toHaveBeenCalledWith(
      'pw_fedcba9876543210',
      {
        force: false,
        deleteBranch: true,
        forceDeleteBranch: true,
        expectedBranch: 'feat/dw5',
      },
      expect.any(AbortSignal),
    );
  });

  it('keeps dialog open on Step 3 partial failure and allows retrying delete or closing cleanly', async () => {
    const preflightRemoveWorktree = vi.fn().mockResolvedValue(makePreflight());
    const removeWorktree = vi
      .fn()
      .mockRejectedValueOnce(
        new WorkerGatewayClientError(
          503,
          'personal_worker_offline',
          'Worker offline',
          { workspaceUnbound: true, worktreeRemoved: false, retryable: true },
        ),
      )
      .mockResolvedValueOnce({
        ok: true,
        worktreeRemoved: true,
        branchDeleted: false,
      });
    const onRemoved = vi.fn();
    const onPartialFailureClose = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            onRemoved={onRemoved}
            onPartialFailureClose={onPartialFailureClose}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      buttonByText('Delete worktree & unbind')!.click();
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain('Workspace unbound.');
    expect(onRemoved).not.toHaveBeenCalled();

    expect(buttonByText('Delete worktree & unbind')!.disabled).toBe(true);
    await act(async () => buttonByText('Recheck worktree')!.click());
    await flushMicrotasks();
    expect(preflightRemoveWorktree).toHaveBeenCalledTimes(2);
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(dialog().textContent).toContain('Workspace unbound.');
    await act(async () => buttonByText('Delete worktree & unbind')!.click());
    await flushMicrotasks();

    expect(removeWorktree).toHaveBeenCalledTimes(2);
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(onPartialFailureClose).not.toHaveBeenCalled();
  });

  it('handles alreadyRemoved worktrees cleanly and invokes onPartialFailureClose when closing after Step 3 failure', async () => {
    const preflightRemoveWorktree = vi.fn().mockResolvedValue(
      makePreflight({
        alreadyRemoved: true,
        scanComplete: false,
      }),
    );
    const removeWorktree = vi
      .fn()
      .mockRejectedValue(
        new WorkerGatewayClientError(
          409,
          'worktree_remove_failed',
          'still exists',
          { workspaceUnbound: true },
        ),
      );
    const onPartialFailureClose = vi.fn();
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            onRemoved={vi.fn()}
            onPartialFailureClose={onPartialFailureClose}
            onOpenChange={onOpenChange}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain(
      'The remote worktree directory is already gone',
    );
    expect(dialog().textContent).not.toContain('Scan incomplete');
    expect(dialog().textContent).not.toContain('Detached HEAD');
    expect(dialog().textContent).not.toContain('0 modified files');
    expect(checkboxByLabel('Also delete local branch')).toBeUndefined();
    expect(dialog().textContent).toContain('qwen-code (feat/dw5)');

    await act(async () => {
      buttonByText('Prune metadata & unbind')!.click();
    });
    await flushMicrotasks();

    await act(async () => {
      buttonByText('Close')!.click();
    });
    expect(onPartialFailureClose).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('shows fresh conflict counts and scan state even after an alreadyRemoved preflight', async () => {
    const preflightRemoveWorktree = vi
      .fn()
      .mockResolvedValue(
        makePreflight({ alreadyRemoved: true, scanComplete: false }),
      );
    const removeWorktree = vi.fn().mockRejectedValue(
      new WorkerGatewayClientError(409, 'worktree_dirty', 'dirty', {
        scanComplete: false,
        dirtyCount: 2,
        untrackedCount: 0,
        unpushedCount: 0,
        ignoredCount: 3,
        blockers: [
          { code: 'worktree_dirty', overridable: true, message: 'dirty' },
        ],
      }),
    );
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            onRemoved={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    await flushMicrotasks();
    await act(async () => {
      buttonByText('Prune metadata & unbind')!.click();
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain('Scan incomplete');
    expect(dialog().textContent).toContain('2 modified files');
    expect(dialog().textContent).toContain('3 ignored files');
    expect(dialog().textContent).not.toContain('Detached HEAD');
  });

  it('reports a client-side timeout as a timeout, not as unknown scan evidence', async () => {
    const preflightRemoveWorktree = vi.fn().mockResolvedValue(makePreflight());
    const removeWorktree = vi
      .fn()
      .mockRejectedValue(
        new DOMException('Worktree request timed out', 'TimeoutError'),
      );
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            onRemoved={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    await flushMicrotasks();
    await act(async () => {
      buttonByText('Delete worktree & unbind')!.click();
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain('The Worker request timed out');
    expect(dialog().textContent).not.toContain('Scan completeness unknown');
  });

  it('shows Worker upgrade notice and disables submit on 501 worktree_unsupported', async () => {
    const preflightRemoveWorktree = vi
      .fn()
      .mockRejectedValue(
        new WorkerGatewayClientError(
          501,
          'worktree_unsupported',
          'unsupported',
        ),
      );
    const onUnbindOnly = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId="pw_fedcba9876543210"
            label="qwen-code (feat/dw5)"
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={vi.fn()}
            onRemoved={vi.fn()}
            onUnbindOnly={onUnbindOnly}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain(
      'This remote Worker does not support worktree operations yet',
    );
    expect(buttonByText('Delete worktree & unbind')!.disabled).toBe(true);
    await act(async () => {
      buttonByText('Unbind only')!.click();
    });
    expect(onUnbindOnly).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, true])(
    'refreshes dirty counts and requires new consent (workspaceUnbound=%s)',
    async (workspaceUnbound) => {
      const preflightRemoveWorktree = vi
        .fn()
        .mockResolvedValueOnce(makePreflight())
        .mockResolvedValue(
          makePreflight({
            canRemove: false,
            ignoredCount: 4,
            blockers: [
              { code: 'worktree_dirty', overridable: true, message: 'dirty' },
            ],
          }),
        );
      const removeWorktree = vi
        .fn()
        .mockRejectedValueOnce(
          new WorkerGatewayClientError(409, 'worktree_dirty', 'dirty tree', {
            workspaceUnbound,
            dirtyCount: 2,
            untrackedCount: 3,
            unpushedCount: 5,
            ignoredCount: 7,
            scanComplete: false,
            blockers: [
              { code: 'worktree_dirty', overridable: true, message: 'dirty' },
            ],
          }),
        )
        .mockResolvedValueOnce({
          ok: true,
          worktreeRemoved: true,
          branchDeleted: false,
        });

      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <PersonalWorkerWorktreeRemoveDialog
              open
              workspaceId="pw_fedcba9876543210"
              label="qwen-code (feat/dw5)"
              preflightRemoveWorktree={preflightRemoveWorktree}
              removeWorktree={removeWorktree}
              onRemoved={vi.fn()}
              onOpenChange={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();

      await act(async () => {
        buttonByText('Delete worktree & unbind')!.click();
      });
      await flushMicrotasks();

      expect(dialog().textContent?.includes('Workspace unbound.')).toBe(
        workspaceUnbound === true,
      );
      expect(dialog().textContent).toContain(
        '2 modified files · 3 untracked files · 5 unpushed commits · 7 ignored files',
      );
      expect(dialog().textContent).toContain('Scan incomplete');
      expect(buttonByText('Delete worktree & unbind')!.disabled).toBe(true);
      await act(async () => buttonByText('Recheck worktree')!.click());
      await flushMicrotasks();
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      expect(dialog().textContent).toContain('4 ignored files');
      const forceBtn = buttonByText('Force delete worktree & unbind')!;
      expect(forceBtn.disabled).toBe(true);

      await act(async () => {
        checkboxByLabel('permanently discard')!.click();
      });
      expect(forceBtn.disabled).toBe(false);

      await act(async () => {
        forceBtn.click();
      });
      await flushMicrotasks();

      expect(removeWorktree).toHaveBeenLastCalledWith(
        'pw_fedcba9876543210',
        { force: true },
        expect.any(AbortSignal),
      );
    },
  );
});
