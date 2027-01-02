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
import * as clipboard from '../../../utils/clipboard';
import {
  flushMicrotasks,
  makePersonalWorkspace,
  setInputValue,
} from './personal-worker-test-fixtures';
import { PersonalWorkerWorktreeCreateDialog } from './PersonalWorkerWorktreeCreateDialog';
import { WorkerGatewayClientError } from './worker-gateway-client';
import type {
  WorktreeCreateResult,
  WorktreeInspectResult,
} from './worker-worktree-client';

function makeInspect(
  overrides: Partial<WorktreeInspectResult> = {},
): WorktreeInspectResult {
  return {
    isGitRepo: true,
    isLinkedWorktree: false,
    mainRepoRoot: '/srv/git/qwen-code',
    currentBranch: 'main',
    branches: ['main', 'release/0.35', 'feat/existing'],
    defaultTargetParent: '/srv/git',
    canCreate: true,
    suggestedParents: ['/srv/git'],
    ...overrides,
  };
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLSelectElement.prototype,
    'value',
  );
  descriptor?.set?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('PersonalWorkerWorktreeCreateDialog', () => {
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

  it('inspects on open, previews target path, creates a worktree, and invokes onCreated', async () => {
    const inspectWorktree = vi.fn().mockResolvedValue(makeInspect());
    const createdResult: WorktreeCreateResult = {
      workspace: makePersonalWorkspace({
        workspaceId: 'pw_aaaaaaaaaaaaaaaa',
        canonicalRoot: '/srv/git/.qwen-worker-worktrees/qwen-code/feat-dw5',
        displayName: 'DW5 UI',
        sourceWorkspaceId: 'pw_0123456789abcdef',
      }),
      branch: 'feat/dw5',
      baseCommit: 'b'.repeat(40),
      sourceWorkspaceId: 'pw_0123456789abcdef',
    };
    const createWorktree = vi.fn().mockResolvedValue(createdResult);
    const onCreated = vi.fn();
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            canonicalRoot="/srv/git/qwen-code"
            inspectWorktree={inspectWorktree}
            createWorktree={createWorktree}
            onCreated={onCreated}
            onOpenChange={onOpenChange}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(inspectWorktree).toHaveBeenCalledWith(
      'pw_0123456789abcdef',
      expect.any(AbortSignal),
    );
    expect(dialog().textContent).toContain('/srv/git/qwen-code');
    expect(dialog().textContent).toContain('main');

    const submit = buttonByText('Create worktree')!;
    expect(submit.disabled).toBe(true);

    const inputs = Array.from(
      dialog().querySelectorAll<HTMLInputElement>('input'),
    );
    const baseRefInput = inputs[0]!;
    const branchInput = inputs[1]!;
    const displayNameInput = inputs[2]!;

    expect(baseRefInput.value).toBe('main');
    await act(async () => {
      setInputValue(baseRefInput, 'release/0.35');
      setInputValue(branchInput, 'feat/dw5');
      setInputValue(displayNameInput, 'DW5 UI');
    });

    expect(
      dialog().querySelector('[data-testid="worktree-target-path-preview"]')
        ?.textContent,
    ).toBe('/srv/git/.qwen-worker-worktrees/qwen-code/feat-dw5');
    expect(submit.disabled).toBe(false);

    await act(async () => {
      submit.click();
    });
    await flushMicrotasks();

    expect(createWorktree).toHaveBeenCalledWith(
      'pw_0123456789abcdef',
      expect.objectContaining({
        branchName: 'feat/dw5',
        baseRef: 'release/0.35',
        displayName: 'DW5 UI',
        idempotencyKey: expect.stringMatching(/^wt-/),
      }),
      expect.any(AbortSignal),
    );
    expect(onCreated).toHaveBeenCalledWith(createdResult);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('supports switching to existing local branch mode', async () => {
    const inspectWorktree = vi.fn().mockResolvedValue(makeInspect());
    const createWorktree = vi.fn().mockResolvedValue({
      workspace: makePersonalWorkspace({
        workspaceId: 'pw_bbbbbbbbbbbbbbbb',
        sourceWorkspaceId: 'pw_0123456789abcdef',
      }),
      branch: 'feat/existing',
      baseCommit: 'c'.repeat(40),
      sourceWorkspaceId: 'pw_0123456789abcdef',
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={inspectWorktree}
            createWorktree={createWorktree}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      buttonByText('Existing branch')!.click();
    });

    const select = dialog().querySelector<HTMLSelectElement>('select')!;
    expect(select.value).toBe('');
    expect(buttonByText('Create worktree')!.disabled).toBe(true);
    await act(async () => {
      setSelectValue(select, 'feat/existing');
    });

    const submit = buttonByText('Create worktree')!;
    expect(submit.disabled).toBe(false);
    await act(async () => {
      submit.click();
    });
    await flushMicrotasks();

    expect(createWorktree).toHaveBeenCalledWith(
      'pw_0123456789abcdef',
      expect.objectContaining({
        branchName: 'feat/existing',
        existingBranch: true,
      }),
      expect.any(AbortSignal),
    );
    expect(createWorktree.mock.calls[0]?.[1]).not.toHaveProperty('baseRef');
  });

  it('does not preselect or submit the source checkout branch as an existing branch', async () => {
    const inspectWorktree = vi
      .fn()
      .mockResolvedValue(makeInspect({ branches: ['main'] }));
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={inspectWorktree}
            createWorktree={vi.fn()}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      buttonByText('Existing branch')!.click();
    });

    expect(dialog().querySelector('select')).toBeNull();
    expect(dialog().textContent).toContain(
      'No other local branches found to check out.',
    );
    expect(buttonByText('Create worktree')!.disabled).toBe(true);
  });

  it('shows D1 CLI guidance and disables submit on inspect 200 worktree_parent_outside_allowed_roots, enabling when a suggested parent is selected', async () => {
    const inspectWorktree = vi.fn().mockResolvedValue(
      makeInspect({
        defaultTargetParent: null,
        canCreate: false,
        createBlocker: 'worktree_parent_outside_allowed_roots',
        parentDir: '/srv/git',
        hint: 'qwen worker roots add "/different"',
        suggestedParents: ['/srv/alt-root'],
      }),
    );
    const createWorktree = vi.fn().mockResolvedValue({
      workspace: makePersonalWorkspace({ workspaceId: 'pw_cccccccccccccccc' }),
      branch: 'feat/alt',
      baseCommit: 'd'.repeat(40),
      sourceWorkspaceId: 'pw_0123456789abcdef',
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={inspectWorktree}
            createWorktree={createWorktree}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain(
      'Parent directory is outside allowed roots',
    );
    expect(dialog().querySelector('pre')?.textContent).toBe(
      'qwen worker roots add /srv/git',
    );
    const write = vi.spyOn(clipboard, 'writeClipboardText').mockResolvedValue();
    vi.useFakeTimers();
    try {
      await act(async () => buttonByText('Copy command')!.click());
      expect(write).toHaveBeenCalledWith('qwen worker roots add /srv/git');
      expect(buttonByText('Command copied')).toBeDefined();
      await act(async () => {
        vi.advanceTimersByTime(2100);
      });
      expect(buttonByText('Copy command')).toBeDefined();
    } finally {
      vi.useRealTimers();
      write.mockRestore();
    }

    const inputs = Array.from(
      dialog().querySelectorAll<HTMLInputElement>('input'),
    );
    await act(async () => {
      setInputValue(inputs[1]!, 'feat/alt');
    });

    const submit = buttonByText('Create worktree')!;
    expect(submit.disabled).toBe(true);

    const parentSelect = dialog().querySelector<HTMLSelectElement>('select')!;
    await act(async () => {
      setSelectValue(parentSelect, '/srv/alt-root');
    });
    expect(submit.disabled).toBe(false);
    expect(
      dialog().querySelector('[data-testid="worktree-target-path-preview"]')
        ?.textContent,
    ).toBe('/srv/alt-root/.qwen-worker-worktrees/qwen-code/feat-alt');

    await act(async () => {
      submit.click();
    });
    await flushMicrotasks();

    expect(createWorktree).toHaveBeenCalledWith(
      'pw_0123456789abcdef',
      expect.objectContaining({
        branchName: 'feat/alt',
        parentPath: '/srv/alt-root',
      }),
      expect.any(AbortSignal),
    );
  });

  it('drops the previous roots command when a suggested parent becomes ineligible', async () => {
    const inspect = makeInspect({
      defaultTargetParent: null,
      canCreate: false,
      createBlocker: 'worktree_parent_outside_allowed_roots',
      parentDir: '/srv/git',
      hint: 'qwen worker roots add "/srv/git"',
      suggestedParents: ['/srv/alt-root'],
    });
    const failure = new WorkerGatewayClientError(
      409,
      'worktree_parent_outside_allowed_roots',
      'ineligible parent',
      { parentDir: '/srv/alt-root', suggestedParents: [] },
    );
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={vi.fn().mockResolvedValue(inspect)}
            createWorktree={vi.fn().mockRejectedValue(failure)}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    expect(buttonByText('Copy command')).toBeDefined();
    await act(async () => {
      setSelectValue(dialog().querySelector('select')!, '/srv/alt-root');
      setInputValue(dialog().querySelectorAll('input')[1]!, 'feat/alt');
    });
    await act(async () => buttonByText('Create worktree')!.click());
    expect(dialog().textContent).toContain(
      'Parent directory cannot host a worktree',
    );
    expect(buttonByText('Copy command')).toBeUndefined();
    expect(dialog().querySelector('pre')).toBeNull();
    expect(buttonByText('Create worktree')!.disabled).toBe(true);
  });

  it('explains an ineligible parent that is inside a repository without suggesting a useless roots command', async () => {
    const inspectWorktree = vi.fn().mockResolvedValue(
      makeInspect({
        defaultTargetParent: null,
        canCreate: false,
        createBlocker: 'worktree_parent_outside_allowed_roots',
        parentDir: '/home/u/git',
        suggestedParents: [],
      }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={inspectWorktree}
            createWorktree={vi.fn()}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain(
      'Parent directory cannot host a worktree',
    );
    expect(dialog().textContent).toContain('inside a Git repository');
    expect(dialog().textContent).toContain(
      'qwen worker roots add /srv/worktrees',
    );
    expect(dialog().querySelector('pre')).toBeNull();
    expect(
      Array.from(dialog().querySelectorAll('button')).some((button) =>
        button.textContent?.includes('Copy command'),
      ),
    ).toBe(false);
    expect(buttonByText('Create worktree')!.disabled).toBe(true);
  });

  it('blocks reusing an existing branch as a new branch before the Worker can delete it', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={vi.fn().mockResolvedValue(makeInspect())}
            createWorktree={vi.fn()}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const branchInput = dialog().querySelector<HTMLInputElement>(
      'input[placeholder="e.g. feat/my-task"]',
    )!;
    await act(async () => setInputValue(branchInput, 'release/0.35'));
    expect(dialog().textContent).toContain(
      'That branch already exists or is already checked out in another worktree.',
    );
    expect(buttonByText('Create worktree')!.disabled).toBe(true);

    await act(async () => setInputValue(branchInput, 'feat/new'));
    expect(buttonByText('Create worktree')!.disabled).toBe(false);
  });

  it('localizes the display-name branch placeholder', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={vi.fn().mockResolvedValue(makeInspect())}
            createWorktree={vi.fn()}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const placeholder = Array.from(
      dialog().querySelectorAll<HTMLInputElement>('input'),
    ).map((input) => input.placeholder);
    expect(placeholder).toContain('qwen-code (分支)');
    expect(placeholder).not.toContain('qwen-code (branch)');
  });

  it('shows D1 CLI guidance and disables submit on HTTP 409 worktree_parent_outside_allowed_roots from create', async () => {
    const inspectWorktree = vi.fn().mockResolvedValue(makeInspect());
    const createWorktree = vi.fn().mockRejectedValue(
      new WorkerGatewayClientError(
        409,
        'worktree_parent_outside_allowed_roots',
        'outside roots',
        {
          parentDir: '/srv/locked',
          hint: 'qwen worker roots add "/srv/locked"',
          suggestedParents: [],
        },
      ),
    );

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={inspectWorktree}
            createWorktree={createWorktree}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const inputs = Array.from(
      dialog().querySelectorAll<HTMLInputElement>('input'),
    );
    await act(async () => {
      setInputValue(inputs[1]!, 'feat/d1');
    });
    const submit = buttonByText('Create worktree')!;
    await act(async () => {
      submit.click();
    });
    await flushMicrotasks();

    expect(dialog().querySelector('pre')?.textContent).toBe(
      'qwen worker roots add /srv/locked',
    );
    expect(submit.disabled).toBe(true);
    await act(async () => {
      setInputValue(inputs[0]!, 'release/0.35');
      setInputValue(inputs[2]!, 'My task');
    });
    await act(async () => buttonByText('Try again')!.click());
    expect(inspectWorktree).toHaveBeenCalledTimes(2);
    expect(
      Array.from(dialog().querySelectorAll('input'), (input) => input.value),
    ).toEqual(['release/0.35', 'feat/d1', 'My task']);
    expect(buttonByText('Create worktree')!.disabled).toBe(false);
  });

  it('shows Worker upgrade notice and disables submit on 501 worktree_unsupported', async () => {
    const inspectWorktree = vi
      .fn()
      .mockRejectedValue(
        new WorkerGatewayClientError(
          501,
          'worktree_unsupported',
          'Worker does not advertise workspace/worktree/1',
        ),
      );

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={inspectWorktree}
            createWorktree={vi.fn()}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain(
      'This remote Worker does not support worktree operations yet',
    );
    expect(buttonByText('Create worktree')!.disabled).toBe(true);
  });

  it('surfaces invalid branch feedback and registration rollback status clearly', async () => {
    const inspectWorktree = vi.fn().mockResolvedValue(makeInspect());
    const createWorktree = vi
      .fn()
      .mockRejectedValue(
        new WorkerGatewayClientError(
          502,
          'worktree_registration_failed',
          'registration failed',
          { compensation: 'cleaned' },
        ),
      );

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={inspectWorktree}
            createWorktree={createWorktree}
            onCreated={vi.fn()}
            onOpenChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const inputs = Array.from(
      dialog().querySelectorAll<HTMLInputElement>('input'),
    );
    await act(async () => {
      setInputValue(inputs[1]!, 'bad..branch');
    });
    expect(dialog().textContent).toContain('Enter a valid Git branch name.');
    expect(buttonByText('Create worktree')!.disabled).toBe(true);

    await act(async () => {
      setInputValue(inputs[1]!, 'feat/good');
    });
    await act(async () => {
      buttonByText('Create worktree')!.click();
    });
    await flushMicrotasks();

    expect(dialog().textContent).toContain('cleaned up automatically');
  });

  it.each([
    {
      code: 'worker_gateway_timeout',
      details: { workspaceBound: true },
      expected: 'Workspace already bound',
      bound: true,
    },
    {
      code: 'worker_gateway_timeout',
      details: { compensation: 'cleaned' },
      expected: 'cleaned up automatically',
      bound: false,
    },
    {
      code: 'capability_sync_failed',
      details: { workspaceBound: true, compensation: 'failed' },
      expected: 'Workspace already bound',
      bound: true,
    },
    {
      code: 'java_workspace_materialization_failed',
      details: { compensation: 'cleaned' },
      expected: 'cleaned up automatically',
      bound: false,
    },
    {
      code: 'java_workspace_materialization_failed',
      details: { workspaceBound: 'true', compensation: 'failed' },
      expected: 'automatic cleanup did not complete',
      bound: false,
    },
    {
      code: 'worktree_registration_failed',
      details: {},
      expected: 'Failed to create worktree.',
      bound: false,
    },
  ])(
    'handles $code as $expected without replaying creation',
    async ({ code, details, expected, bound }) => {
      const createWorktree = vi
        .fn()
        .mockRejectedValue(
          new WorkerGatewayClientError(
            code === 'worker_gateway_timeout' ? 504 : 502,
            code,
            'Registration error',
            details,
          ),
        );
      const onWorkspaceBound = vi.fn();
      const onCreated = vi.fn();
      const onOpenChange = vi.fn();
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <PersonalWorkerWorktreeCreateDialog
              open
              workspaceId="pw_0123456789abcdef"
              label="qwen-code"
              inspectWorktree={vi.fn().mockResolvedValue(makeInspect())}
              createWorktree={createWorktree}
              onCreated={onCreated}
              onWorkspaceBound={onWorkspaceBound}
              onOpenChange={onOpenChange}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        setInputValue(dialog().querySelectorAll('input')[1]!, 'feat/task');
      });
      await act(async () => {
        buttonByText('Create worktree')!.click();
      });
      await flushMicrotasks();
      expect(
        dialog().querySelector(bound ? '[role="status"]' : '[role="alert"]')
          ?.textContent,
      ).toContain(expected);
      expect(createWorktree).toHaveBeenCalledTimes(1);
      expect(onCreated).not.toHaveBeenCalled();
      expect(onWorkspaceBound).toHaveBeenCalledTimes(bound ? 1 : 0);
      expect(onOpenChange).not.toHaveBeenCalled();
      if (bound) {
        expect(
          dialog().querySelector('form, [type="submit"], [role="alert"]'),
        ).toBeNull();
        expect(buttonByText('Create worktree')).toBeUndefined();
        await act(async () => {
          buttonByText('Close')!.click();
        });
        expect(onOpenChange).toHaveBeenCalledWith(false);
      }
    },
  );

  it('keeps an uncertain binding for rebinding instead of offering recreation', async () => {
    const createWorktree = vi.fn().mockRejectedValue(
      new WorkerGatewayClientError(
        502,
        'worktree_registration_failed',
        'Registration error',
        {
          compensation: 'retained',
          canonicalRoot: '/srv/git/.qwen-worker-worktrees/qwen-code/feat-task',
        },
      ),
    );
    const onWorkspaceBound = vi.fn();
    const onOpenChange = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerWorktreeCreateDialog
            open
            workspaceId="pw_0123456789abcdef"
            label="qwen-code"
            inspectWorktree={vi.fn().mockResolvedValue(makeInspect())}
            createWorktree={createWorktree}
            onCreated={vi.fn()}
            onWorkspaceBound={onWorkspaceBound}
            onOpenChange={onOpenChange}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      setInputValue(dialog().querySelectorAll('input')[1]!, 'feat/task');
    });
    await act(async () => {
      buttonByText('Create worktree')!.click();
    });
    await flushMicrotasks();

    expect(dialog().querySelector('[role="status"]')?.textContent).toContain(
      'binding may have started',
    );
    expect(dialog().querySelector('[role="status"]')?.textContent).toContain(
      '/srv/git/.qwen-worker-worktrees/qwen-code/feat-task',
    );
    expect(onWorkspaceBound).toHaveBeenCalledTimes(1);
    expect(createWorktree).toHaveBeenCalledTimes(1);
    expect(buttonByText('Create worktree')).toBeUndefined();
    expect(dialog().querySelector('form')).toBeNull();
    await act(async () => {
      buttonByText('Close')!.click();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each([
    new DOMException('Worktree request timed out', 'TimeoutError'),
    new WorkerGatewayClientError(504, 'worker_gateway_timeout', 'Timed out'),
    new WorkerGatewayClientError(504, 'http_504', 'Gateway timeout'),
    new WorkerGatewayClientError(
      503,
      'personal_worker_timeout',
      'Relay timeout',
    ),
  ])(
    'refreshes instead of offering another create on timeout (%s)',
    async (failure) => {
      const createWorktree = vi.fn().mockRejectedValue(failure);
      const onWorkspaceBound = vi.fn();
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <PersonalWorkerWorktreeCreateDialog
              open
              workspaceId="pw_0123456789abcdef"
              label="qwen-code"
              inspectWorktree={vi.fn().mockResolvedValue(makeInspect())}
              createWorktree={createWorktree}
              onCreated={vi.fn()}
              onWorkspaceBound={onWorkspaceBound}
              onOpenChange={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        setInputValue(dialog().querySelectorAll('input')[1]!, 'feat/task');
      });
      await act(async () => {
        buttonByText('Create worktree')!.click();
      });
      await flushMicrotasks();

      expect(dialog().querySelector('[role="status"]')?.textContent).toContain(
        'The Worker request timed out',
      );
      expect(onWorkspaceBound).toHaveBeenCalledTimes(1);
      expect(buttonByText('Create worktree')).toBeUndefined();
      expect(dialog().querySelector('form')).toBeNull();
    },
  );

  it('localizes an inspect failure and restores focus on close', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open menu';
    document.body.appendChild(trigger);
    const returnFocusRef = { current: trigger };
    const inspectWorktree = vi
      .fn()
      .mockRejectedValue(
        new WorkerGatewayClientError(
          503,
          'personal_worker_offline',
          'Personal worker device is currently offline.',
        ),
      );
    let open = true;
    const render = async () => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <PersonalWorkerWorktreeCreateDialog
              open={open}
              workspaceId="pw_0123456789abcdef"
              label="qwen-code"
              inspectWorktree={inspectWorktree}
              createWorktree={vi.fn()}
              onCreated={vi.fn()}
              onOpenChange={(next) => {
                open = next;
              }}
              returnFocusRef={returnFocusRef}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();
    };
    try {
      await render();
      expect(dialog().textContent).toContain(
        'The remote Worker node is offline.',
      );
      expect(buttonByText('Create worktree')!.disabled).toBe(true);

      await act(async () => {
        buttonByText('Cancel')!.click();
      });
      expect(open).toBe(false);
      await render();
      expect(dialog()).toBeNull();
      await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    } finally {
      trigger.remove();
    }
  });
});
