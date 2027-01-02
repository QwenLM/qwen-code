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
import {
  PersonalWorkerCatalogContext,
  type PersonalWorkerCatalogValue,
} from './PersonalWorkerCatalogProvider';
import { PersonalWorkerWorkspaceMenu } from './PersonalWorkerWorkspaceMenu';
import {
  flushMicrotasks,
  makePersonalWorkspace,
  makeWorkerNode,
  setInputValue,
} from './personal-worker-test-fixtures';
import type { PersonalWorkerWorkspaceMeta } from './personal-worker-workspace-meta';
import { WorkerGatewayClientError } from './worker-gateway-client';

describe('PersonalWorkerWorkspaceMenu worktree integration', () => {
  let container: HTMLDivElement;
  let root: Root;

  const workspaceId = 'pw_0123456789abcdef';
  const worktreeNode = makeWorkerNode({
    nodeId: 'node-mac-128',
    capabilities: ['git', 'workspace/worktree/1'],
  });

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function renderMenu(options: {
    meta?: Partial<PersonalWorkerWorkspaceMeta>;
    catalog?: Partial<PersonalWorkerCatalogValue>;
    onSelectWorkspace?: (id: string) => void;
  }) {
    const meta: PersonalWorkerWorkspaceMeta = {
      workspaceId,
      nodeId: 'node-mac-128',
      nodeDisplayName: 'MacBook Pro',
      nodeState: 'ONLINE',
      canonicalRoot: '/srv/git/qwen-code',
      ...options.meta,
    };
    const catalogValue: PersonalWorkerCatalogValue = {
      active: true,
      supported: true,
      loading: false,
      error: null,
      nodes: [worktreeNode],
      workspaces: [makePersonalWorkspace({ workspaceId })],
      hasPersonalWorkerContext: true,
      getWorkspaceMeta: () => meta,
      client: null,
      readWorkspaceGit: vi.fn().mockResolvedValue({
        branch: 'main',
        changed: 0,
        isWorktree: false,
      }),
      manageWorkspace: vi.fn().mockResolvedValue(undefined),
      inspectWorktree: vi.fn().mockResolvedValue({
        isGitRepo: true,
        isLinkedWorktree: false,
        mainRepoRoot: '/srv/git/qwen-code',
        currentBranch: 'main',
        branches: ['main'],
        defaultTargetParent: '/srv/git',
        canCreate: true,
        suggestedParents: ['/srv/git'],
      }),
      createWorktree: vi.fn().mockResolvedValue({
        workspace: makePersonalWorkspace({
          workspaceId: 'pw_fedcba9876543210',
          canonicalRoot: '/srv/git/.qwen-worker-worktrees/qwen-code/feat-x',
          displayName: 'qwen-code (feat/x)',
          sourceWorkspaceId: workspaceId,
        }),
        branch: 'feat/x',
        baseCommit: 'a'.repeat(40),
        sourceWorkspaceId: workspaceId,
      }),
      preflightRemoveWorktree: vi.fn().mockResolvedValue({
        isLinkedWorktree: true,
        canonicalRoot: '/srv/git/.qwen-worker-worktrees/qwen-code/feat-x',
        branch: 'feat/x',
        canRemove: true,
        forceOverridable: true,
        blockers: [],
        dirtyCount: 0,
        untrackedCount: 0,
        unpushedCount: 0,
      }),
      removeWorktree: vi.fn().mockResolvedValue({
        ok: true,
        workspaceUnbound: true,
        worktreeRemoved: true,
        branchDeleted: false,
      }),
      refresh: vi.fn(),
      notifyWorkspaceBound: vi.fn(),
      notifyWorkspaceRemoved: vi.fn(),
      ...options.catalog,
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerCatalogContext.Provider value={catalogValue}>
            <PersonalWorkerWorkspaceMenu
              meta={meta}
              label="qwen-code"
              legacyBinding={false}
              onSelectWorkspace={options.onSelectWorkspace}
            />
          </PersonalWorkerCatalogContext.Provider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks();
    return catalogValue;
  }

  async function openMenu() {
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Worker workspace actions: qwen-code"]',
        )!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
    });
    await flushMicrotasks();
  }

  function menuLabels(): string[] {
    return Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).map((el) => el.textContent ?? '');
  }

  function menuItem(text: string): HTMLElement | undefined {
    return Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes(text));
  }

  it('shows Create isolated worktree on a main Git repo and NEVER shows Delete worktree & unbind', async () => {
    const onSelectWorkspace = vi.fn();
    const catalog = await renderMenu({ onSelectWorkspace });
    await openMenu();

    const labels = menuLabels();
    expect(labels).toContain('Create isolated worktree…');
    expect(labels).not.toContain('Delete worktree & unbind…');

    await act(async () => {
      menuItem('Create isolated worktree…')!.click();
    });
    await flushMicrotasks();

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Create isolated worktree');
    const branchInput = dialog.querySelectorAll<HTMLInputElement>('input')[1]!;
    await act(async () => {
      setInputValue(branchInput, 'feat/x');
    });
    const submit = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Create worktree'))!;
    await act(async () => {
      submit.click();
    });
    await flushMicrotasks();

    expect(catalog.notifyWorkspaceBound).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'pw_fedcba9876543210' }),
    );
    expect(onSelectWorkspace).toHaveBeenCalledWith('pw_fedcba9876543210');
  });

  it('shows Delete worktree & unbind on a manually-bound linked worktree (status.isWorktree === true) and notifies removal', async () => {
    const catalog = await renderMenu({
      catalog: {
        readWorkspaceGit: vi.fn().mockResolvedValue({
          branch: 'feat/x',
          changed: 0,
          isWorktree: true,
        }),
      },
    });
    await openMenu();

    const labels = menuLabels();
    expect(labels).toContain('Create isolated worktree…');
    expect(labels).toContain('Delete worktree & unbind…');

    await act(async () => {
      menuItem('Delete worktree & unbind…')!.click();
    });
    await flushMicrotasks();

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Branch deletion is unavailable');
    expect(dialog.textContent).not.toContain('Also delete local branch');
    const submit = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Delete worktree & unbind'))!;
    await act(async () => {
      submit.click();
    });
    await flushMicrotasks();

    expect(catalog.removeWorktree).toHaveBeenCalledWith(
      workspaceId,
      { force: false },
      expect.any(AbortSignal),
    );
    expect(catalog.notifyWorkspaceRemoved).toHaveBeenCalledWith(workspaceId);
  });

  it.each([true, undefined])(
    'clears only a confirmed unbinding on close (workspaceUnbound=%s)',
    async (workspaceUnbound) => {
      const catalog = await renderMenu({
        catalog: {
          readWorkspaceGit: vi.fn().mockResolvedValue({
            branch: 'feat/x',
            changed: 0,
            isWorktree: true,
          }),
          removeWorktree: vi
            .fn()
            .mockRejectedValue(
              new WorkerGatewayClientError(
                503,
                'personal_worker_offline',
                'offline',
                { workspaceUnbound },
              ),
            ),
        },
      });
      await openMenu();
      await act(async () => menuItem('Delete worktree & unbind…')!.click());
      const button = (label: string) =>
        Array.from(
          document.querySelectorAll<HTMLButtonElement>(
            '[role="dialog"] button',
          ),
        ).find((item) => item.textContent === label)!;
      await act(async () => button('Delete worktree & unbind').click());
      expect(catalog.notifyWorkspaceRemoved).not.toHaveBeenCalled();
      await act(async () =>
        button(workspaceUnbound ? 'Close' : 'Cancel').click(),
      );
      if (workspaceUnbound) {
        expect(catalog.notifyWorkspaceRemoved).toHaveBeenCalledExactlyOnceWith(
          workspaceId,
        );
      } else {
        expect(catalog.notifyWorkspaceRemoved).not.toHaveBeenCalled();
      }
    },
  );

  it('shows Delete worktree & unbind when sourceWorkspaceId is present even if Git status fails on an already-deleted dir', async () => {
    await renderMenu({
      meta: { sourceWorkspaceId: 'pw_1111111111111111' },
      catalog: {
        readWorkspaceGit: vi.fn().mockRejectedValue(new Error('dir missing')),
      },
    });
    await openMenu();

    const labels = menuLabels();
    expect(labels).not.toContain('Create isolated worktree…');
    expect(labels).toContain('Delete worktree & unbind…');
  });

  it('never shows Delete worktree & unbind when status explicitly reports isWorktree: false', async () => {
    await renderMenu({
      meta: { sourceWorkspaceId: 'pw_1111111111111111' },
      catalog: {
        readWorkspaceGit: vi.fn().mockResolvedValue({
          branch: 'main',
          changed: 0,
          isWorktree: false,
        }),
      },
    });
    await openMenu();

    expect(menuLabels()).not.toContain('Delete worktree & unbind…');
  });

  it('hides worktree actions when node does not advertise workspace/worktree/1', async () => {
    await renderMenu({
      catalog: {
        nodes: [
          makeWorkerNode({ nodeId: 'node-mac-128', capabilities: ['git'] }),
        ],
        readWorkspaceGit: vi.fn().mockResolvedValue({
          branch: 'feat/x',
          changed: 0,
          isWorktree: true,
        }),
      },
    });
    await openMenu();

    const labels = menuLabels();
    expect(labels).not.toContain('Create isolated worktree…');
    expect(labels).not.toContain('Delete worktree & unbind…');
  });

  it('transitions from blocked Delete worktree dialog to Unbind only confirmation dialog', async () => {
    await renderMenu({
      catalog: {
        readWorkspaceGit: vi.fn().mockResolvedValue({
          branch: 'feat/x',
          changed: 0,
          isWorktree: true,
        }),
        preflightRemoveWorktree: vi.fn().mockResolvedValue({
          isLinkedWorktree: true,
          canonicalRoot: '/srv/git/.qwen-worker-worktrees/qwen-code/feat-x',
          branch: 'feat/x',
          canRemove: false,
          forceOverridable: false,
          blockers: [
            {
              code: 'worktree_nested_repository',
              overridable: false,
              message: 'nested repo',
            },
          ],
          dirtyCount: 0,
          untrackedCount: 0,
          unpushedCount: 0,
        }),
      },
    });
    await openMenu();

    await act(async () => {
      menuItem('Delete worktree & unbind…')!.click();
    });
    await flushMicrotasks();

    const unbindBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((btn) => btn.textContent?.includes('Unbind only'))!;
    await act(async () => {
      unbindBtn.click();
    });
    await flushMicrotasks();

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Remove workspace');
    expect(dialog.textContent).toContain(
      'Remote files and session history will not be deleted',
    );
  });
});
