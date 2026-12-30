// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { GitWorktreesContent } from './GitWorktreesDialog';
import type {
  WorktreeReleasePreview,
  WorktreeReleaseResult,
} from './worktree-release';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { list, remove, client } = vi.hoisted(() => {
  const list = vi.fn();
  const remove = vi.fn();
  const client = {
    workspaceByCwd: () => ({
      workspaceGitWorktrees: list,
      workspaceGitWorktreeStatus: async (path: string) => ({
        path,
        available: true,
        unstaged: 0,
        staged: 0,
        conflicted: 0,
        untracked: 0,
      }),
      workspaceGitRemoveWorktree: remove,
      listWorkspaceSessions: async () => [],
    }),
  };
  return { list, remove, client };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client }),
}));

let host: HTMLDivElement;
let root: Root;
const gib = 1024 ** 3;
const WORKTREE = '/repo/.qwen/worktrees/release-wt';

function fixture() {
  return {
    available: true,
    worktrees: [
      {
        path: '/repo',
        branch: 'main',
        isMain: true,
        isWorkspace: true,
        bare: false,
        detached: false,
      },
      {
        path: WORKTREE,
        branch: 'feature/release',
        isMain: false,
        isWorkspace: false,
        bare: false,
        detached: false,
      },
    ],
  };
}

const preview = (overrides: Partial<WorktreeReleasePreview> = {}) => ({
  worktreePath: WORKTREE,
  planId: 'release-plan-1',
  onlyDisposablePaths: ['dist', 'packages/app/dist'],
  releasableBytes: 3 * gib,
  allowed: true,
  ...overrides,
});

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  list.mockReset().mockResolvedValue(fixture());
  remove.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render(
  props: Partial<ComponentProps<typeof GitWorktreesContent>> = {},
) {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <GitWorktreesContent workspaceCwd="/repo" {...props} />
      </I18nProvider>,
    );
  });
}

function releaseTrigger() {
  return host.querySelector<HTMLButtonElement>(
    '[data-testid="worktree-release-preview-trigger"]',
  )!;
}

function button(testId: string) {
  return host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
}

type ComponentProps<T> = T extends (props: infer P) => unknown ? P : never;

describe('GitWorktreesDialog release build outputs', () => {
  it('previews without removing the worktree or treating total usage as releasable', async () => {
    const onPreviewRelease = vi.fn().mockResolvedValue(preview());
    await render({ onPreviewRelease });

    await act(async () => releaseTrigger().click());

    expect(onPreviewRelease).toHaveBeenCalledWith({
      workspaceCwd: '/repo',
      worktreePath: WORKTREE,
    });
    expect(remove).not.toHaveBeenCalled();
    const panel = host.querySelector('[data-testid="worktree-release-panel"]')!;
    expect(panel.textContent).toContain('Only disposable paths');
    expect(panel.textContent).toContain(WORKTREE);
    expect(panel.textContent).toContain('packages/app/dist');
    expect(panel.textContent).toContain('Releasable build outputs: 3.00 GB');
  });

  it('shows preview loading and then a preview error', async () => {
    const pending = Promise.withResolvers<WorktreeReleasePreview>();
    const onPreviewRelease = vi.fn().mockReturnValue(pending.promise);
    await render({ onPreviewRelease });

    await act(async () => releaseTrigger().click());
    expect(host.textContent).toContain('Previewing release…');

    await act(async () => pending.reject(new Error('offline')));
    expect(host.textContent).toContain('Release failed: offline');
    expect(button('worktree-release-preview-again')).not.toBeNull();
  });

  it('shows the server block reason instead of the raw request label when preview is refused', async () => {
    const onPreviewRelease = vi.fn().mockRejectedValue(
      Object.assign(
        new Error(
          'POST /workspaces/:workspace/git/worktrees/artifacts/release/preview: The worktree has uncommitted changes',
        ),
        {
          body: {
            blockReason: 'worktree_dirty',
            error: 'The worktree has uncommitted changes',
          },
        },
      ),
    );
    await render({ onPreviewRelease });

    await act(async () => releaseTrigger().click());
    expect(host.textContent).toContain(
      'Release failed: The worktree has uncommitted changes',
    );
    expect(host.textContent).not.toContain('POST /workspaces');
  });

  it('shows the backend block reason and disables execution', async () => {
    const onPreviewRelease = vi
      .fn()
      .mockResolvedValue(
        preview({ allowed: false, blockedReason: 'active session' }),
      );
    const onExecuteRelease = vi.fn();
    await render({ onPreviewRelease, onExecuteRelease });
    await act(async () => releaseTrigger().click());

    const execute = button('worktree-release-execute');
    expect(host.textContent).toContain('Release blocked: active session');
    expect(execute?.disabled).toBe(true);
    expect(onExecuteRelease).not.toHaveBeenCalled();
  });

  it('requires a second confirmation before executing the preview plan', async () => {
    const onPreviewRelease = vi.fn().mockResolvedValue(preview());
    const onExecuteRelease = vi.fn().mockResolvedValue({
      releasedBytes: 3 * gib,
    } satisfies WorktreeReleaseResult);
    await render({ onPreviewRelease, onExecuteRelease });
    await act(async () => releaseTrigger().click());

    await act(async () => button('worktree-release-execute')!.click());
    expect(onExecuteRelease).not.toHaveBeenCalled();
    expect(button('worktree-release-confirm')).not.toBeNull();
    expect(
      host.querySelector('[role="alertdialog"]')?.getAttribute('aria-label'),
    ).toContain(WORKTREE);
    expect(document.activeElement).toBe(
      button('worktree-release-confirm-cancel'),
    );
    await act(async () => button('worktree-release-confirm-cancel')!.click());
    expect(document.activeElement).toBe(button('worktree-release-execute'));
    expect(onExecuteRelease).not.toHaveBeenCalled();
    await act(async () => button('worktree-release-execute')!.click());

    await act(async () => button('worktree-release-confirm')!.click());
    expect(onExecuteRelease).toHaveBeenCalledWith({
      workspaceCwd: '/repo',
      worktreePath: WORKTREE,
      planId: 'release-plan-1',
    });
    expect(host.textContent).toContain('Released 3.00 GB');
  });

  it('renders a stale plan failure and lets the user preview again', async () => {
    const onPreviewRelease = vi.fn().mockResolvedValue(preview());
    const onExecuteRelease = vi.fn().mockRejectedValue(
      Object.assign(new Error('plan changed'), {
        body: { blockReason: 'release_plan_stale' },
      }),
    );
    await render({ onPreviewRelease, onExecuteRelease });
    await act(async () => releaseTrigger().click());
    await act(async () => button('worktree-release-execute')!.click());
    await act(async () => button('worktree-release-confirm')!.click());

    expect(host.textContent).toContain(
      'This preview is stale. Preview again before executing.',
    );
    expect(button('worktree-release-preview-again')).not.toBeNull();
  });

  it('prefers a stale block reason over a generic error code', async () => {
    const onPreviewRelease = vi.fn().mockResolvedValue(preview());
    const onExecuteRelease = vi.fn().mockRejectedValue(
      Object.assign(new Error('plan changed'), {
        body: {
          code: 'conflict',
          blockReason: 'release_plan_stale',
        },
      }),
    );
    await render({ onPreviewRelease, onExecuteRelease });
    await act(async () => releaseTrigger().click());
    await act(async () => button('worktree-release-execute')!.click());
    await act(async () => button('worktree-release-confirm')!.click());

    expect(host.textContent).toContain(
      'This preview is stale. Preview again before executing.',
    );
    expect(host.textContent).not.toContain('Release failed: plan changed');
  });

  it('disables row release triggers during confirming and executing so feedback cannot be dropped', async () => {
    const SECOND = '/repo/.qwen/worktrees/other-wt';
    list.mockResolvedValue({
      available: true,
      worktrees: [
        ...fixture().worktrees,
        {
          path: SECOND,
          branch: 'feature/other',
          isMain: false,
          isWorkspace: false,
          bare: false,
          detached: false,
        },
      ],
    });
    const onPreviewRelease = vi.fn().mockResolvedValue(preview());
    let resolveExecute!: (value: WorktreeReleaseResult) => void;
    const onExecuteRelease = vi.fn(
      () =>
        new Promise<WorktreeReleaseResult>((resolve) => {
          resolveExecute = resolve;
        }),
    );
    await render({ onPreviewRelease, onExecuteRelease });
    const triggers = () =>
      Array.from(
        host.querySelectorAll<HTMLButtonElement>(
          '[data-testid="worktree-release-preview-trigger"]',
        ),
      );
    expect(triggers()).toHaveLength(2);
    expect(triggers().every((btn) => !btn.disabled)).toBe(true);

    await act(async () => triggers()[0]!.click());
    expect(triggers().every((btn) => !btn.disabled)).toBe(true);

    await act(async () => button('worktree-release-execute')!.click());
    expect(triggers().every((btn) => btn.disabled)).toBe(true);
    await act(async () => triggers()[1]!.click());
    expect(onPreviewRelease).toHaveBeenCalledTimes(1);

    await act(async () => button('worktree-release-confirm')!.click());
    expect(triggers().every((btn) => btn.disabled)).toBe(true);
    await act(async () => triggers()[1]!.click());
    expect(onPreviewRelease).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveExecute({ releasedBytes: 3 * gib });
      await Promise.resolve();
    });
    expect(host.textContent).toContain('Released 3.00 GB');
    expect(triggers().every((btn) => !btn.disabled)).toBe(true);
  });

  it('renders execute errors without changing remove semantics', async () => {
    const onPreviewRelease = vi.fn().mockResolvedValue(preview());
    const onExecuteRelease = vi.fn().mockRejectedValue(new Error('offline'));
    await render({ onPreviewRelease, onExecuteRelease });
    await act(async () => releaseTrigger().click());
    await act(async () => button('worktree-release-execute')!.click());
    await act(async () => button('worktree-release-confirm')!.click());

    expect(host.textContent).toContain('Release failed: offline');
    expect(remove).not.toHaveBeenCalled();
  });
});
