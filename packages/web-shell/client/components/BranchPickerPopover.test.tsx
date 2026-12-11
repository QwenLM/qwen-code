// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../hooks/useIsTouchComposer';
import type {
  DaemonGitBranchesResult,
  DaemonGitRemotesResult,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';

// The real popover shell is Radix, whose focus/scroll-lock effects never
// settle under `act` in jsdom. Render the trigger and content inline instead
// so the action wiring can be exercised directly.
vi.mock('./ui/popover', async () => {
  const {
    createElement,
    createContext,
    forwardRef,
    useContext,
    useEffect,
    useRef,
  } = await import('react');
  interface PopoverOpenState {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  }
  const OpenContext = createContext<PopoverOpenState>({ open: true });
  const PopoverContent = forwardRef<
    HTMLDivElement,
    {
      children?: unknown;
      onEscapeKeyDown?: (e: KeyboardEvent) => void;
    }
  >(({ children, onEscapeKeyDown }, ref) => {
    // Like Radix, the content unmounts when the popover closes.
    const { open: popoverOpen, onOpenChange } = useContext(OpenContext);
    const escapeHandlerRef = useRef(onEscapeKeyDown);
    escapeHandlerRef.current = onEscapeKeyDown;
    // Like Radix's DismissableLayer (react-use-escape-keydown): Escape is
    // handled on the owner document in the CAPTURE phase — ahead of any
    // handler on the focused input — and only `event.key` is checked (no
    // IME guard), so the component's preserveImeEscape mask is exercised
    // exactly the way the real layer sees it. An un-prevented Escape
    // dismisses the popover.
    useEffect(() => {
      if (!popoverOpen) return;
      const handler = (e: KeyboardEvent) => {
        if (e.key !== 'Escape') return;
        escapeHandlerRef.current?.(e);
        if (!e.defaultPrevented) onOpenChange?.(false);
      };
      document.addEventListener('keydown', handler, { capture: true });
      return () =>
        document.removeEventListener('keydown', handler, { capture: true });
    }, [popoverOpen, onOpenChange]);
    if (!popoverOpen) return null;
    return createElement(
      'div',
      {
        'data-test-popover-content': '',
        // Like Radix's FocusScope (asChild), the content node carries
        // tabIndex=-1: Chromium focuses it on a mousedown onto inert
        // chrome, which the settle focus guard must tolerate.
        tabIndex: -1,
        ref,
      },
      children,
    );
  });
  PopoverContent.displayName = 'PopoverContent';
  return {
    Popover: ({
      children,
      open,
      onOpenChange,
    }: {
      children?: unknown;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) =>
      createElement(
        OpenContext.Provider,
        { value: { open: open ?? true, onOpenChange } },
        children,
      ),
    PopoverTrigger: ({ children }: { children?: unknown }) =>
      createElement('div', null, children),
    // Forward onEscapeKeyDown the way Radix's DismissableLayer does, so the
    // component's Escape handling is exercised without the real dependency.
    PopoverContent,
  };
});

const {
  workspaceGitBranches,
  workspaceGitCheckout,
  workspaceGitCreateBranch,
  workspaceGitPull,
  workspaceGitPush,
  workspaceGit,
  workspaceGitRemotes,
  workspaceGitRemoteAdd,
  workspaceGitRemoteRemove,
  workspaceClient,
} = vi.hoisted(() => {
  const workspaceGitBranches = vi.fn();
  const workspaceGitCheckout = vi.fn();
  const workspaceGitCreateBranch = vi.fn();
  const workspaceGitPull = vi.fn();
  const workspaceGitPush = vi.fn();
  const workspaceGit = vi.fn();
  const workspaceGitRemotes = vi.fn();
  const workspaceGitRemoteAdd = vi.fn();
  const workspaceGitRemoteRemove = vi.fn();
  // A stable client so the popover's memoized workspace handle (and thus its
  // fetch effect) stays referentially stable across renders.
  const workspaceClient = {
    workspaceByCwd: () => ({
      workspaceGitBranches,
      workspaceGit,
      workspaceGitCheckout,
      workspaceGitCreateBranch,
      workspaceGitPush,
      workspaceGitPull,
      workspaceGitRemotes,
      workspaceGitRemoteAdd,
      workspaceGitRemoteRemove,
    }),
  };
  return {
    workspaceGitBranches,
    workspaceGitCheckout,
    workspaceGitCreateBranch,
    workspaceGitPull,
    workspaceGitPush,
    workspaceGit,
    workspaceGitRemotes,
    workspaceGitRemoteAdd,
    workspaceGitRemoteRemove,
    workspaceClient,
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
      capabilities: { features: [] },
    }),
  };
});

const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
const { I18nProvider } = await import('../i18n');
const {
  BranchPickerPopover,
  deriveActionHints,
  listingContradictsStatus,
  GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
} = await import('./BranchPickerPopover');

// A branch with an upstream it is behind on, so the Update Project row is
// enabled (the action hints disable it without an upstream). Annotated with
// the wire type so overrides (e.g. push-side fields) typecheck.
const BRANCHES: DaemonGitBranchesResult = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  local: [
    {
      name: 'main',
      isHead: true,
      upstream: 'origin/main',
      ahead: 0,
      behind: 1,
      pushTarget: 'origin/main',
      pushAhead: 0,
      pushBehind: 1,
      commitDate: 0,
      commitSubject: '',
    },
  ],
  remote: [],
  tags: [],
  recent: [],
  head: 'main',
  detached: false,
};

function dirtyTreeError(): Error {
  return new DaemonHttpError(
    409,
    { error: 'dirty_working_tree', message: 'would be overwritten by merge' },
    'POST /workspaces/:workspace/git/pull: dirty_working_tree',
  );
}

function footerText(): string {
  return (
    document.body.querySelector('[data-test-popover-content]')?.textContent ??
    ''
  );
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function mount(
  overrides: Partial<{
    onOpenDiff: () => void;
    onOpenCommit: () => void;
    onOpenWorktrees: () => void;
    onOpenLog: () => void;
    onCreateWorktreeBranch: (name: string) => Promise<void>;
    onHandoff: (to: 'local' | 'worktree') => Promise<void>;
    onOpenChange: (open: boolean) => void;
    onBranchChanged: () => void;
    open: boolean;
    onStatusRefreshed: (status: DaemonWorkspaceGitStatus) => void;
    status: DaemonWorkspaceGitStatus;
    gitCwd: string;
    gitSessionId: string;
    language: 'en' | 'zh-CN';
  }> = {},
): void {
  act(() => {
    root.render(
      <I18nProvider language={overrides.language ?? 'en'}>
        <BranchPickerPopover
          open={overrides.open ?? true}
          onOpenChange={overrides.onOpenChange ?? vi.fn()}
          workspaceCwd="/repo"
          gitCwd={overrides.gitCwd}
          gitSessionId={overrides.gitSessionId}
          status={overrides.status}
          onStatusRefreshed={overrides.onStatusRefreshed}
          onBranchChanged={overrides.onBranchChanged}
          onOpenDiff={overrides.onOpenDiff}
          onOpenCommit={overrides.onOpenCommit}
          onOpenWorktrees={overrides.onOpenWorktrees}
          onOpenLog={overrides.onOpenLog}
          onCreateWorktreeBranch={overrides.onCreateWorktreeBranch}
          onHandoff={overrides.onHandoff}
        >
          <button type="button">trigger</button>
        </BranchPickerPopover>
      </I18nProvider>,
    );
  });
}

function defaultRemotesResult(): DaemonGitRemotesResult {
  return {
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    remotes: [
      {
        name: 'origin',
        fetchUrl: 'https://example.com/o/r.git',
        pushUrl: 'https://example.com/o/r.git',
        extraFetchUrls: 0,
        extraPushUrls: 0,
        promisor: false,
        customRefspec: false,
        otherSettings: 0,
      },
    ],
  };
}

function clickButton(label: string): void {
  const button = Array.from(document.body.querySelectorAll('button')).find(
    (b) => b.textContent?.includes(label),
  );
  expect(button).toBeTruthy();
  act(() => {
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function moveToWorktreeHintPresent(): boolean {
  return Array.from(
    document.body.querySelectorAll('[data-testid="branch-picker-action-hint"]'),
  ).some((el) =>
    el.textContent?.includes(
      'handing back later requires a clean local checkout',
    ),
  );
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  workspaceGitPull.mockReset();
  workspaceGitCheckout.mockReset();
  workspaceGitCheckout.mockResolvedValue({ branch: 'main', detached: false });
  workspaceGitPush.mockReset();
  workspaceGitPush.mockResolvedValue({ success: true, output: '' });
  workspaceGitRemotes.mockReset();
  workspaceGitRemotes.mockResolvedValue(defaultRemotesResult());
  workspaceGitRemoteAdd.mockReset();
  workspaceGitRemoteRemove.mockReset();
  // Default: the popover's own status fetch yields nothing, so hints derive
  // from the caller's `status` prop alone unless a test resolves it.
  workspaceGit.mockRejectedValue(new Error('no status'));
});
workspaceGit.mockRejectedValue(new Error('no status'));
// Seeded at module scope too: `afterEach` only runs after a test, so the
// first test in the file (or any `-t` filtered run starting inside the
// remotes block) would otherwise face a bare `vi.fn()` resolving undefined.
workspaceGitRemotes.mockResolvedValue(defaultRemotesResult());
workspaceGitCheckout.mockResolvedValue({ branch: 'main', detached: false });

function mountWithBranches(
  branchesResult: DaemonGitBranchesResult = BRANCHES,
  overrides: Parameters<typeof mount>[0] = {},
): void {
  workspaceGitBranches.mockResolvedValue(branchesResult);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mount(overrides);
}

describe('BranchPickerPopover actions', () => {
  it('binds worktree branch queries to the owning session', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo/.qwen/worktrees/test',
      available: true,
      current: null,
      local: [],
      remote: [],
      tags: [],
      recent: [],
    });
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/repo/.qwen/worktrees/test',
      branch: 'worktree-test',
    });
    mount({
      gitCwd: '/repo/.qwen/worktrees/test',
      gitSessionId: 'session-1',
    });
    await flush();

    expect(workspaceGitBranches).toHaveBeenCalledWith(
      '/repo/.qwen/worktrees/test',
      'session-1',
    );
    expect(workspaceGit).toHaveBeenCalledWith({
      cwd: '/repo/.qwen/worktrees/test',
      sessionId: 'session-1',
    });
  });

  it('binds worktree checkout mutations to the owning session', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo/.qwen/worktrees/test',
      available: true,
      local: [{ name: 'main', isHead: false }],
      remote: [],
      tags: [],
      recent: [],
      head: 'worktree-test',
      detached: false,
    });
    mount({
      gitCwd: '/repo/.qwen/worktrees/test',
      gitSessionId: 'session-1',
    });
    await flush();

    clickButton('main');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenCalledWith(
      'main',
      '/repo/.qwen/worktrees/test',
      'session-1',
      undefined,
      600_000,
    );
  });

  it('binds worktree pull mutations and their timeout to the owning session', async () => {
    const gitCwd = '/repo/.qwen/worktrees/test';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    workspaceGitBranches.mockResolvedValue({
      ...BRANCHES,
      workspaceCwd: gitCwd,
    });
    workspaceGitPull.mockResolvedValue({ success: true, output: 'updated' });
    mount({ gitCwd, gitSessionId: 'session-1' });
    await flush();

    clickButton('Update Project');
    await flush();

    expect(workspaceGitPull).toHaveBeenCalledWith(
      undefined,
      gitCwd,
      'session-1',
      600_000,
    );
  });

  it('wires "View Changes" to onOpenDiff and closes', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    const onOpenDiff = vi.fn();
    const onOpenChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({ onOpenDiff, onOpenChange });
    await flush();

    clickButton('View Changes');

    expect(onOpenDiff).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('keeps the actions visible while the search matches "History"', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mount({ onOpenLog: vi.fn() });
    await flush();

    const search = document.body.querySelector(
      'input[type="text"], input:not([type])',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(search, 'hist');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      document.body.querySelector('[data-testid="branch-picker-history"]'),
    ).not.toBeNull();
  });

  it('wires "History" to onOpenLog and closes', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    const onOpenLog = vi.fn();
    const onOpenChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({ onOpenLog, onOpenChange });
    await flush();

    clickButton('History');

    expect(onOpenLog).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('wires "Worktrees…" to onOpenWorktrees and closes', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    const onOpenWorktrees = vi.fn();
    const onOpenChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({ onOpenWorktrees, onOpenChange });
    await flush();

    clickButton('Worktrees…');

    expect(onOpenWorktrees).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('offers "Create branch here" for a detached worktree session and submits the name', async () => {
    const onCreateWorktreeBranch = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    mountWithBranches(
      { ...BRANCHES, detached: true, head: 'abc123' },
      {
        gitCwd: '/repo/.qwen/worktrees/task',
        gitSessionId: 'sess-1',
        onCreateWorktreeBranch,
        onOpenChange,
      },
    );
    await flush();

    clickButton('Create branch here');
    const input = document.querySelector<HTMLInputElement>(
      '[data-testid="branch-picker-create-branch-input"]',
    );
    expect(input).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'feat/from-detached');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(onCreateWorktreeBranch).toHaveBeenCalledWith('feat/from-detached');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('hides "Create branch here" without a detached worktree session', async () => {
    const onCreateWorktreeBranch = vi.fn().mockResolvedValue(undefined);
    // Attached (not detached) worktree session: no offer.
    mountWithBranches(BRANCHES, {
      gitCwd: '/repo/.qwen/worktrees/task',
      gitSessionId: 'sess-1',
      onCreateWorktreeBranch,
    });
    await flush();
    expect(
      document.body.querySelector(
        '[data-testid="branch-picker-create-branch"]',
      ),
    ).toBeNull();

    // Detached but no owning session (workspace-level browse): no offer.
    act(() => root.unmount());
    container.remove();
    mountWithBranches(
      { ...BRANCHES, detached: true, head: 'abc123' },
      { onCreateWorktreeBranch },
    );
    await flush();
    expect(
      document.body.querySelector(
        '[data-testid="branch-picker-create-branch"]',
      ),
    ).toBeNull();
    expect(onCreateWorktreeBranch).not.toHaveBeenCalled();
  });

  it('does not submit an invalid branch name', async () => {
    const onCreateWorktreeBranch = vi.fn().mockResolvedValue(undefined);
    mountWithBranches(
      { ...BRANCHES, detached: true, head: 'abc123' },
      {
        gitCwd: '/repo/.qwen/worktrees/task',
        gitSessionId: 'sess-1',
        onCreateWorktreeBranch,
      },
    );
    await flush();

    clickButton('Create branch here');
    const input = document.querySelector<HTMLInputElement>(
      '[data-testid="branch-picker-create-branch-input"]',
    );
    expect(input).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'bad name');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(onCreateWorktreeBranch).not.toHaveBeenCalled();
    // The rejection must be visible, not a dead key.
    expect(document.body.textContent).toContain('Invalid branch name');
  });

  it('hands off to local from a worktree session', async () => {
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    mountWithBranches(
      { ...BRANCHES, detached: true, head: 'abc123' },
      {
        gitCwd: '/repo/.qwen/worktrees/task',
        gitSessionId: 'sess-1',
        onHandoff,
        onOpenChange,
      },
    );
    await flush();

    expect(moveToWorktreeHintPresent()).toBe(false);
    clickButton('Hand off to local');
    await flush();

    expect(onHandoff).toHaveBeenCalledWith('local');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('offers moving a local session into a worktree', async () => {
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    mountWithBranches(BRANCHES, { onHandoff });
    await flush();

    expect(moveToWorktreeHintPresent()).toBe(true);
    clickButton('Move to worktree');
    await flush();

    expect(onHandoff).toHaveBeenCalledWith('worktree');
  });

  it('hides the handoff action without the callback', async () => {
    mountWithBranches(BRANCHES, { gitSessionId: 'sess-1' });
    await flush();
    expect(
      document.body.querySelector('[data-testid="branch-picker-handoff"]'),
    ).toBeNull();
  });

  it('wires "Commit" to onOpenCommit and closes', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    const onOpenCommit = vi.fn();
    const onOpenChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({ onOpenCommit, onOpenChange });
    await flush();

    clickButton('Commit');

    expect(onOpenCommit).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('offers stash and discard when the pull hits a dirty tree', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({ success: true, output: 'ok' });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();

    expect(footerText()).toContain('Update blocked by uncommitted changes');
    clickButton('Stash Changes and Update');
    await flush();

    expect(workspaceGitPull).toHaveBeenLastCalledWith(
      { stash: true },
      undefined,
      600_000,
    );
    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).toContain('ok');
  });

  it('requires confirmation before discarding changes for a pull', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({ success: true, output: 'ok' });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Discard Changes and Update');
    await flush();

    // The first click only reveals the confirmation; no destructive call yet.
    expect(workspaceGitPull).toHaveBeenCalledTimes(1);
    expect(footerText()).toContain('This cannot be undone');

    clickButton('Discard and Update');
    await flush();

    expect(workspaceGitPull).toHaveBeenLastCalledWith(
      { force: true },
      undefined,
      600_000,
    );
  });

  it('keeps the panel mounted while its stash pull is in flight', async () => {
    let settle:
      | ((value: { success: boolean; output: string }) => void)
      | undefined;
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();

    const stashButton = Array.from(
      document.body.querySelectorAll('button'),
    ).find((b) => b.textContent?.includes('Stash Changes and Update'));
    expect(stashButton).toBeTruthy();
    expect(stashButton?.disabled).toBe(true);

    await act(async () => {
      settle?.({ success: true, output: 'done' });
    });
    await flush();

    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).toContain('done');
  });

  it('shows a warning instead of success when the stash restore conflicts', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();

    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).not.toContain('Updating 1..2');
  });

  it('shows the daemon message for a refused pull instead of the panel', async () => {
    workspaceGitPull.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'operation_in_progress',
          message: 'cannot update: a merge is in progress',
        },
        'POST /workspaces/:workspace/git/pull: operation_in_progress',
      ),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();

    expect(footerText()).toContain('cannot update: a merge is in progress');
    expect(footerText()).not.toContain('Stash Changes and Update');
  });

  it('dismisses the panel via Cancel without another pull', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Cancel');
    await flush();

    expect(workspaceGitPull).toHaveBeenCalledTimes(1);
    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).not.toContain('Update blocked by uncommitted changes');
  });

  it('resets the panel when the popover is reopened', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    expect(footerText()).toContain('Stash Changes and Update');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    expect(footerText()).not.toContain('Stash Changes and Update');
    // The non-sticky blocked line is reset too, not just the panel.
    expect(footerText()).not.toContain('Update blocked by uncommitted changes');
  });

  it('backs out of the discard confirmation via Cancel without pulling', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Discard Changes and Update');
    await flush();
    expect(footerText()).toContain('This cannot be undone');

    clickButton('Cancel');
    await flush();

    expect(workspaceGitPull).toHaveBeenCalledTimes(1);
    expect(footerText()).not.toContain('This cannot be undone');
    expect(footerText()).toContain('Stash Changes and Update');
  });

  it('clears the panel when a competing push runs, showing its outcome', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPush.mockResolvedValueOnce({
      success: true,
      output: 'pushed to origin',
    });
    // Triangular fixture: behind the tracking upstream (so a real pull can
    // fail with the 409 that raises the panel) while ahead of a *different*
    // push remote — real git counts both atoms against one ref when they
    // name the same destination, so only distinct refs can disagree.
    mountWithBranches({
      ...BRANCHES,
      local: [
        {
          ...BRANCHES.local[0],
          upstream: 'upstream/main',
          pushTarget: 'origin/main',
          pushAhead: 1,
          pushBehind: 0,
        },
      ],
    });
    await flush();

    clickButton('Update Project');
    await flush();
    expect(footerText()).toContain('Stash Changes and Update');

    clickButton('Push');
    await flush();

    expect(workspaceGitPush).toHaveBeenCalledTimes(1);
    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).toContain('pushed to origin');
  });

  it('clears the panel when a valid new branch is created', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitCreateBranch.mockResolvedValueOnce(undefined);
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('New Branch');
    await flush();

    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Branch name"]',
    );
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      nativeSetter?.call(input, 'feature/ok');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(workspaceGitCreateBranch).toHaveBeenCalledWith(
      'feature/ok',
      undefined,
      undefined,
    );
    expect(footerText()).not.toContain('Stash Changes and Update');
  });

  it('clears the panel when a competing checkout runs, showing its outcome', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new Error('checkout refused: local changes'),
    );
    workspaceGitBranches.mockResolvedValue({
      ...BRANCHES,
      local: [...BRANCHES.local, { name: 'dev', isHead: false }],
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mount({});
    await flush();

    clickButton('Update Project');
    await flush();
    expect(footerText()).toContain('Stash Changes and Update');

    clickButton('dev');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenCalledWith(
      'dev',
      undefined,
      undefined,
      undefined,
      600_000,
    );
    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).toContain('checkout refused: local changes');
  });

  it('keeps the panel when a new-branch submit is rejected as invalid', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('New Branch');
    await flush();

    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Branch name"]',
    );
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      nativeSetter?.call(input, 'bad name');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(workspaceGitCreateBranch).not.toHaveBeenCalled();
    expect(footerText()).toContain('Stash Changes and Update');
  });

  it('keeps the restore warning, with the stash id, across a reopen', async () => {
    let settle:
      | ((value: {
          success: boolean;
          output: string;
          stashRestoreConflict?: boolean;
          stashSha?: string;
        }) => void)
      | undefined;
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();

    // The popover closes while the stash pull is still running.
    mount({ open: false });
    await flush();
    await act(async () => {
      settle?.({
        success: true,
        output: 'Updating 1..2',
        stashRestoreConflict: true,
        stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
      });
    });
    await flush();
    mount({ open: true });
    await flush();

    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
  });

  it('keeps a kept-entry notice, as a warning, across a reopen', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output:
        'Updating 1..2\nrestored; stash entry aaaa was kept because the stash changed while dropping it, and the displaced entry bbbb could not be stored back — recover it with: git stash store bbbb',
      stashKept: true,
      stashSha: 'aaaa',
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();

    expect(footerText()).toContain('recover it with: git stash store bbbb');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    // The notice is the only record of where the entries went; it must
    // survive the reopen reset like the conflict warning does.
    expect(footerText()).toContain('recover it with: git stash store bbbb');
  });

  it('keeps the panel with the daemon explanation when discarding is unsupported', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'force_unsupported',
          message: 'cannot discard changes: the workspace is a subdirectory',
        },
        'POST /workspaces/:workspace/git/pull: force_unsupported',
      ),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Discard Changes and Update');
    await flush();
    clickButton('Discard and Update');
    await flush();

    expect(workspaceGitPull).toHaveBeenLastCalledWith(
      { force: true },
      undefined,
      600_000,
    );
    expect(footerText()).toContain(
      'cannot discard changes: the workspace is a subdirectory',
    );
    expect(footerText()).toContain('Stash Changes and Update');
    // The daemon declared discarding impossible for this workspace; the
    // action is gone rather than looping the same refusal.
    expect(footerText()).not.toContain('Discard Changes and Update');
    expect(footerText()).not.toContain('Discard and Update');
  });

  it('explains an invalid branch name instead of silently returning', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({});
    await flush();

    clickButton('New Branch');
    await flush();

    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Branch name"]',
    );
    expect(input).toBeTruthy();

    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      nativeSetter?.call(input, 'bad name');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    await act(async () => {
      input?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(document.body.textContent).toContain('Invalid branch name');
    expect(workspaceGitCreateBranch).not.toHaveBeenCalled();
  });
});

describe('BranchPickerPopover checkout resolution panel', () => {
  // 'dev' is unambiguous for clickButton's substring match: the head
  // branch's upstream hint ('origin/main') contains 'main', which would
  // otherwise hit the Update Project row first.
  const CHECKOUT_BRANCHES: DaemonGitBranchesResult = {
    ...BRANCHES,
    local: [
      ...BRANCHES.local,
      {
        name: 'dev',
        isHead: false,
        ahead: 0,
        behind: 0,
        commitDate: 0,
        commitSubject: '',
      },
    ],
  };

  function checkoutDirtyError(): Error {
    return new DaemonHttpError(
      409,
      {
        error: 'dirty_working_tree',
        message: 'would be overwritten by checkout',
      },
      'POST /workspaces/:workspace/git/checkout: dirty_working_tree',
    );
  }

  it('offers stash and discard when the checkout hits a dirty tree', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'dev',
      detached: false,
    });
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();

    expect(footerText()).toContain('Switch blocked by uncommitted changes');
    clickButton('Stash Changes and Switch');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      undefined,
      undefined,
      { stash: true },
      600_000,
    );
    expect(footerText()).not.toContain('Stash Changes and Switch');
    expect(footerText()).toContain('Checked out dev');
  });

  it('requires confirmation before discarding changes for a checkout', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'dev',
      detached: false,
    });
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch');
    await flush();

    // The first click only reveals the confirmation; no destructive call yet.
    expect(workspaceGitCheckout).toHaveBeenCalledTimes(1);
    expect(footerText()).toContain('This cannot be undone');

    clickButton('Discard and Switch');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      undefined,
      undefined,
      { force: true },
      600_000,
    );
  });

  it('keeps the panel mounted while its stash checkout is in flight', async () => {
    let settle:
      | ((value: { branch: string; detached: boolean }) => void)
      | undefined;
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Stash Changes and Switch');
    await flush();

    const stashButton = Array.from(
      document.body.querySelectorAll('button'),
    ).find((b) => b.textContent?.includes('Stash Changes and Switch'));
    expect(stashButton).toBeTruthy();
    expect(stashButton?.disabled).toBe(true);
    // The spinner must sit on the clicked button: the busy key is the
    // checkout one, not the pull one.
    expect(stashButton?.querySelector('svg')?.getAttribute('class')).toContain(
      'spin',
    );

    await act(async () => {
      settle?.({ branch: 'dev', detached: false });
    });
    await flush();

    expect(footerText()).not.toContain('Stash Changes and Switch');
    expect(footerText()).toContain('Checked out dev');
  });

  it('keeps the confirm button busy while its discard checkout is in flight', async () => {
    let settle:
      | ((value: { branch: string; detached: boolean }) => void)
      | undefined;
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch…');
    await flush();
    clickButton('Discard and Switch');
    await flush();

    const confirmButton = Array.from(
      document.body.querySelectorAll('button'),
    ).find((b) => b.textContent?.includes('Discard and Switch'));
    expect(confirmButton).toBeTruthy();
    expect(confirmButton?.disabled).toBe(true);
    // The busy key is the discard one: the spinner sits on the confirm
    // button, and the stash option is not the one in flight.
    expect(
      confirmButton?.querySelector('svg')?.getAttribute('class'),
    ).toContain('spin');

    await act(async () => {
      settle?.({ branch: 'dev', detached: false });
    });
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      undefined,
      undefined,
      { force: true },
      600_000,
    );
  });

  it('re-targets the standing panel to a second refused branch', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'staging',
      detached: false,
    });
    mountWithBranches({
      ...CHECKOUT_BRANCHES,
      local: [
        ...CHECKOUT_BRANCHES.local,
        {
          name: 'staging',
          isHead: false,
          ahead: 0,
          behind: 0,
          commitDate: 0,
          commitSubject: '',
        },
      ],
    });
    await flush();

    clickButton('dev');
    await flush();
    expect(footerText()).toContain('Switch blocked by uncommitted changes');

    // A second refused branch re-targets the panel instead of stacking a
    // new one or keeping the first ref.
    clickButton('staging');
    await flush();
    expect(footerText()).toContain('Stash Changes and Switch');
    clickButton('Stash Changes and Switch');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'staging',
      undefined,
      undefined,
      { stash: true },
      600_000,
    );
  });

  it('drops a standing checkout panel when the popover reopens', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    expect(footerText()).toContain('Switch blocked by uncommitted changes');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    // The open reset drops the standing checkout panel: no resolution
    // buttons survive the reopen. (The whole reset block is load-bearing;
    // the individual discriminator setter is redundantly safe behind
    // setPullBlocked(false), so this pins the observable contract.)
    expect(footerText()).not.toContain('Switch blocked by uncommitted changes');
    expect(footerText()).not.toContain('Stash Changes and Switch');
  });

  it('keeps a failed checkout’s kept-stash warning across a reopen', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message:
            'checkout failed and your local changes could not be restored automatically; they are kept in stash entry a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
          stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Stash Changes and Switch');
    await flush();

    // The kept entry is the only record of the changes: a standing
    // warning, not a dismissible error.
    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');
  });

  it('dismisses the checkout panel when a plain pull starts', async () => {
    let settle:
      | ((value: { success: boolean; output: string }) => void)
      | undefined;
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitPull.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    expect(footerText()).toContain('Stash Changes and Switch');

    clickButton('Update Project');
    await flush();

    // While the pull is in flight the footer must not keep offering the
    // checkout resolutions.
    expect(footerText()).not.toContain('Stash Changes and Switch');
    expect(footerText()).not.toContain('Switch blocked by uncommitted changes');

    await act(async () => {
      settle?.({ success: true, output: 'updated' });
    });
    await flush();
  });

  it('binds the checkout resolution to the owning session', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'dev',
      detached: false,
    });
    mountWithBranches(CHECKOUT_BRANCHES, {
      gitCwd: '/repo/.qwen/worktrees/test',
      gitSessionId: 'session-1',
    });
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Stash Changes and Switch');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      '/repo/.qwen/worktrees/test',
      'session-1',
      { stash: true },
      600_000,
    );
  });

  it('keeps the panel with the daemon detail when discard is unsupported', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'force_unsupported',
          message: 'cannot discard changes: the workspace is a subdirectory',
        },
        'POST /workspaces/:workspace/git/checkout: force_unsupported',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch');
    await flush();
    clickButton('Discard and Switch');
    await flush();

    expect(footerText()).toContain(
      'cannot discard changes: the workspace is a subdirectory',
    );
    // Stashing is still viable, so the panel stays with that option only.
    expect(footerText()).toContain('Stash Changes and Switch');
    expect(footerText()).not.toContain('Discard Changes and Switch');
  });

  it('shows the daemon message when the forced checkout is refused', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message: 'cannot discard and switch: fatal: invalid reference',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch');
    await flush();
    clickButton('Discard and Switch');
    await flush();

    expect(footerText()).toContain('cannot discard and switch');
    expect(footerText()).not.toContain('Stash Changes and Switch');
  });

  it('paints the kept-stash warning immediately and keeps it across a reopen', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    // A detached result (tag/SHA checkout): the warning must name the ref
    // the user clicked, not the resolved HEAD.
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: '3f2a1b9',
      detached: true,
      stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    });
    const onOpenChange = vi.fn();
    mountWithBranches(CHECKOUT_BRANCHES, { onOpenChange });
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Stash Changes and Switch');
    await flush();

    // The picker stays open on a stash success: closing in the same update
    // would hide the only record of where the changes went.
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(footerText()).toContain('Switched to dev');
    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');
  });

  it('re-reads the listing and status after a stash success keeps the picker open', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'dev',
      detached: false,
      stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    });
    // Every read up to the stash click answers the dirty pre-stash tree
    // (the mount read AND the dirty refusal's catch refresh); only the
    // post-switch reads answer clean.
    workspaceGit.mockResolvedValueOnce(status({ unstaged: 2, computedAt: 2 }));
    workspaceGit.mockResolvedValueOnce(status({ unstaged: 2, computedAt: 2 }));
    workspaceGit.mockResolvedValue(status({ branch: 'dev', computedAt: 3 }));
    const onBranchChanged = vi.fn();
    mountWithBranches(CHECKOUT_BRANCHES, {
      status: status({ unstaged: 2 }),
      onBranchChanged,
    });
    await flush();

    // The open picker reports the pre-stash dirt before the action (the
    // behind-upstream pull hint names the uncommitted changes).
    expect(footerText()).toContain('↓1 · uncommitted changes');

    clickButton('dev');
    await flush();
    // The dirty refusal's catch already refreshed both halves against the
    // still-dirty reads: the baselines sit AFTER it, so only the stash
    // success's own refresh can satisfy them.
    expect(footerText()).toContain('↓1 · uncommitted changes');
    const listingReadsBefore = workspaceGitBranches.mock.calls.length;
    const statusReadsBefore = workspaceGit.mock.calls.length;
    // A genuinely post-switch listing (head dev, behind origin/dev): only
    // this fixture can produce the '↓1 · origin/dev' hint, so dropping the
    // listing response reds the test even though the request was issued.
    // The behind-upstream head also keeps the dirty-status hint reachable:
    // a stale dirty snapshot would read '↓1 · uncommitted changes'.
    workspaceGitBranches.mockResolvedValue({
      ...CHECKOUT_BRANCHES,
      local: [
        {
          name: 'dev',
          isHead: true,
          upstream: 'origin/dev',
          ahead: 0,
          behind: 1,
          pushTarget: 'origin/dev',
          pushAhead: 0,
          pushBehind: 1,
          commitDate: 0,
          commitSubject: '',
        },
      ],
      head: 'dev',
    });

    clickButton('Stash Changes and Switch');
    await flush();

    // A stash success must re-read AND apply BOTH halves: the hints must
    // not keep reporting uncommitted changes for a now-clean tree, and
    // the rows must follow the post-switch listing.
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(
      listingReadsBefore,
    );
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusReadsBefore);
    expect(footerText()).toContain('↓1 · origin/dev');
    expect(footerText()).not.toContain('uncommitted changes');
    // The one success path that keeps the picker open still notifies the
    // owner that the branch changed.
    expect(onBranchChanged).toHaveBeenCalled();
  });

  it('re-reads the listing and status after a failed resolution that kept the entry', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message:
            'switched, but the checkout reported a failure; your local changes are kept in stash entry a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
          stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    // The mount read AND the dirty refusal's catch refresh both answer
    // dirty; only the failure-path refresh answers the clean post-switch
    // tree, so the hint transition witnesses that the refreshed STATUS
    // was applied, not just requested (a single dirty seed would be
    // consumed by the catch refresh, leaving the hint clean too early).
    workspaceGit.mockResolvedValueOnce(status({ unstaged: 2, computedAt: 2 }));
    workspaceGit.mockResolvedValueOnce(status({ unstaged: 2, computedAt: 2 }));
    workspaceGit.mockResolvedValue(status({ branch: 'dev', computedAt: 3 }));
    mountWithBranches(CHECKOUT_BRANCHES, {
      status: status({ unstaged: 2 }),
    });
    await flush();

    clickButton('dev');
    await flush();
    // Still dirty after the catch refresh: the clean hint below can only
    // come from the failure-path refresh.
    expect(footerText()).toContain('↓1 · uncommitted changes');
    const listingReadsBefore = workspaceGitBranches.mock.calls.length;
    const statusReadsBefore = workspaceGit.mock.calls.length;
    // Only the post-switch listing can produce the '↓1 · origin/dev' hint.
    workspaceGitBranches.mockResolvedValue({
      ...CHECKOUT_BRANCHES,
      local: [
        {
          name: 'dev',
          isHead: true,
          upstream: 'origin/dev',
          ahead: 0,
          behind: 1,
          pushTarget: 'origin/dev',
          pushAhead: 0,
          pushBehind: 1,
          commitDate: 0,
          commitSubject: '',
        },
      ],
      head: 'dev',
    });
    clickButton('Stash Changes and Switch');
    await flush();

    // The switch completed and kept the entry: the tree moved, so the
    // open picker must re-read AND apply both halves even though the
    // request failed.
    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(
      listingReadsBefore,
    );
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusReadsBefore);
    expect(footerText()).toContain('↓1 · origin/dev');
    expect(footerText()).not.toContain('uncommitted changes');
  });

  it('drops a checkout failure without a kept entry on reopen', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message: 'cannot discard and switch: fatal: invalid reference',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch…');
    await flush();
    clickButton('Discard and Switch');
    await flush();
    expect(footerText()).toContain('cannot discard and switch');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    // The error side of the kept-stash split: a failure WITHOUT stashSha
    // is a dismissible error, not a sticky warning — it must not survive
    // the reopen (only the kept-entry warning does).
    expect(footerText()).not.toContain('cannot discard and switch');
  });

  it('keeps the picker usable while the failure-path refresh is in flight', async () => {
    let settleListing: ((value: DaemonGitBranchesResult) => void) | undefined;
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message: 'cannot discard and switch: fatal: invalid reference',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    // Arm a PENDING listing read for the failure-path refresh only (the
    // mount and dirty-catch reads already consumed the default mock).
    workspaceGitBranches.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleListing = resolve;
        }),
    );
    clickButton('Discard Changes and Switch…');
    await flush();
    clickButton('Discard and Switch');
    await flush();

    // The catch does not await the refresh: busyAction is released, so a
    // competing plain checkout starts even while the listing read hangs.
    // ('dev', not 'main': the Update Project row's 'origin/main' hint
    // would substring-match a 'main' click.)
    clickButton('dev');
    await flush();
    expect(workspaceGitCheckout).toHaveBeenCalledTimes(3);

    await act(async () => {
      settleListing?.(CHECKOUT_BRANCHES);
    });
    await flush();
  });

  it('closes the picker after a plain checkout succeeds', async () => {
    const onOpenChange = vi.fn();
    mountWithBranches(CHECKOUT_BRANCHES, { onOpenChange });
    await flush();

    clickButton('dev');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      undefined,
      undefined,
      undefined,
      600_000,
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('switches the panel back to pull wording when a pull is blocked', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    expect(footerText()).toContain('Switch blocked by uncommitted changes');

    clickButton('Update Project');
    await flush();

    expect(footerText()).toContain('Update blocked by uncommitted changes');
    expect(footerText()).toContain('Stash Changes and Update');
    expect(footerText()).not.toContain('Stash Changes and Switch');
  });

  it('dismisses the checkout panel via Cancel without another checkout', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Cancel');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenCalledTimes(1);
    expect(footerText()).not.toContain('Stash Changes and Switch');
    expect(footerText()).not.toContain('Switch blocked by uncommitted changes');
  });
});

// Identity translator: hints assert on keys / interpolated vars, not copy.
const tKey = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

function branches(
  head: Partial<DaemonGitBranchesResult['local'][number]> = {},
  detached = false,
): DaemonGitBranchesResult {
  return {
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    local: [
      {
        name: 'main',
        isHead: true,
        ahead: 0,
        behind: 0,
        commitDate: 0,
        commitSubject: '',
        ...head,
      },
    ],
    remote: [],
    tags: [],
    recent: [],
    head: 'main',
    detached,
  };
}

function status(
  over: Partial<DaemonWorkspaceGitStatus> = {},
): DaemonWorkspaceGitStatus {
  return {
    v: 2,
    workspaceCwd: '/repo',
    branch: 'main',
    computedAt: 1,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ...over,
  };
}

describe('deriveActionHints', () => {
  it('dims pull/push/commit when tracking upstream, in sync, and clean', () => {
    const h = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      status(),
    );
    expect(h.pull).toEqual({
      text: 'branchPicker.hint.upToDate',
      tone: 'muted',
    });
    expect(h.pullDisabled).toBe(false);
    expect(h.push).toEqual({
      text: 'branchPicker.hint.nothingToPush',
      tone: 'muted',
    });
    expect(h.pushDisabled).toBe(false);
    expect(h.commit).toEqual({
      text: 'branchPicker.hint.noChanges',
      tone: 'muted',
    });
  });

  it('warns on push, without disabling, when behind the destination', () => {
    // The counts are a last-fetch snapshot and remote acceptance is not
    // locally decidable (refspecs, forcing refspecs, staleness), so the row
    // warns and stays clickable — git answers authoritatively on click.
    const h = deriveActionHints(
      tKey,
      branches({
        upstream: 'origin/main',
        behind: 3,
        pushTarget: 'origin/main',
        pushBehind: 3,
      }),
      status(),
    );
    expect(h.pull).toEqual({ text: '↓3 · origin/main', tone: 'info' });
    expect(h.pullDisabled).toBe(false);
    expect(h.push).toEqual({ text: '↓3', tone: 'warning' });
    expect(h.pushDisabled).toBe(false);
  });

  it('warns on pull when behind with uncommitted changes', () => {
    const h = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main', behind: 2 }),
      status({ unstaged: 1 }),
    );
    expect(h.pull).toEqual({
      text: 'branchPicker.hint.behindDirty:{"count":2}',
      tone: 'warning',
    });
    expect(h.pullDisabled).toBe(false);
  });

  it('disables pull without upstream and says push will set one', () => {
    const h = deriveActionHints(tKey, branches({ ahead: 1 }), status());
    expect(h.pull).toEqual({
      text: 'branchPicker.hint.noUpstream',
      tone: 'muted',
    });
    expect(h.pullDisabled).toBe(true);
    expect(h.push).toEqual({
      text: 'branchPicker.hint.setsUpstream',
      tone: 'info',
    });
    expect(h.pushDisabled).toBe(false);
  });

  it('treats a gone upstream like no upstream, with its own copy on pull', () => {
    const h = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/feat', upstreamGone: true, ahead: 0 }),
      status({ hasUpstream: true }),
    );
    expect(h.pull).toEqual({
      text: 'branchPicker.hint.upstreamGone',
      tone: 'muted',
    });
    expect(h.pullDisabled).toBe(true);
    expect(h.push).toEqual({
      text: 'branchPicker.hint.setsUpstream',
      tone: 'info',
    });
    expect(h.pushDisabled).toBe(false);
  });

  it('reasons about the push target, not the upstream, when they differ', () => {
    // Triangular (fork) workflow: behind the tracking upstream, ahead of the
    // push remote — `git push` fast-forwards origin and succeeds.
    const triangular = branches({
      upstream: 'upstream/main',
      behind: 3,
      pushTarget: 'origin/main',
      pushAhead: 2,
      pushBehind: 0,
    });
    const h = deriveActionHints(tKey, triangular, status());
    expect(h.pull).toEqual({ text: '↓3 · upstream/main', tone: 'info' });
    expect(h.push).toEqual({ text: '↑2', tone: 'info' });
    expect(h.pushDisabled).toBe(false);

    // Diverged from the push target itself: warning with push-side counts,
    // still clickable.
    const diverged = deriveActionHints(
      tKey,
      branches({
        upstream: 'upstream/main',
        behind: 0,
        pushTarget: 'origin/main',
        pushAhead: 1,
        pushBehind: 1,
      }),
      status(),
    );
    expect(diverged.push).toEqual({
      text: 'branchPicker.hint.aheadBehind:{"ahead":1,"behind":1}',
      tone: 'warning',
    });
    expect(diverged.pushDisabled).toBe(false);

    // Push side known and behind while the upstream is gone: the push-side
    // warning shows even though `hasUpstream` is false.
    const goneUpstream = deriveActionHints(
      tKey,
      branches({
        upstream: 'upstream/main',
        upstreamGone: true,
        pushTarget: 'origin/main',
        pushAhead: 0,
        pushBehind: 1,
      }),
      status(),
    );
    expect(goneUpstream.push).toEqual({ text: '↓1', tone: 'warning' });
    expect(goneUpstream.pushDisabled).toBe(false);

    // Gone upstream with a resolved, in-sync destination: the destination
    // rules on its own, so this is "Nothing to push" and not the no-upstream
    // branch's "Sets upstream on push".
    const goneInSync = deriveActionHints(
      tKey,
      branches({
        upstream: 'upstream/main',
        upstreamGone: true,
        pushTarget: 'origin/main',
        pushAhead: 0,
        pushBehind: 0,
      }),
      status(),
    );
    expect(goneInSync.push).toEqual({
      text: 'branchPicker.hint.nothingToPush',
      tone: 'muted',
    });
  });

  it('says nothing on push when git names no destination for a live upstream', () => {
    // The shapes core reports as `upstream` set with no `pushTarget`:
    // `push.default=simple` in a triangular repo, a `remote.<name>.push`
    // refspec (Gerrit), an upstream whose name the branch does not match,
    // and `push.default=nothing`. Git refuses some of those pushes outright
    // and routes others where the listing cannot follow, so the row carries
    // no hint and stays enabled rather than dress a pull-side count as a
    // push-side one.
    const triangular = deriveActionHints(
      tKey,
      branches({ upstream: 'upstream/main', behind: 3 }),
      status(),
    );
    expect(triangular.push).toBeUndefined();
    expect(triangular.pushDisabled).toBe(false);

    const nameMismatch = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/bar', ahead: 1 }),
      status(),
    );
    expect(nameMismatch.push).toBeUndefined();
    expect(nameMismatch.pushDisabled).toBe(false);
  });

  it('labels a missing push ref as branch creation, never "Nothing to push"', () => {
    const h = deriveActionHints(
      tKey,
      branches({
        upstream: 'upstream/main',
        behind: 2,
        pushTarget: 'origin/feat',
        pushGone: true,
      }),
      status(),
    );
    expect(h.push).toEqual({
      text: 'branchPicker.hint.createsPushBranch:{"target":"origin/feat"}',
      tone: 'info',
    });
    expect(h.pushDisabled).toBe(false);
  });

  it('shows ahead count on push and warns when also behind', () => {
    const ahead = deriveActionHints(
      tKey,
      branches({
        upstream: 'origin/main',
        ahead: 2,
        pushTarget: 'origin/main',
        pushAhead: 2,
        pushBehind: 0,
      }),
      status(),
    );
    expect(ahead.push).toEqual({ text: '↑2', tone: 'info' });
    // Only a detached HEAD is locally provable, so this stays clickable.
    expect(ahead.pushDisabled).toBe(false);

    const diverged = deriveActionHints(
      tKey,
      branches({
        upstream: 'origin/main',
        ahead: 2,
        behind: 1,
        pushTarget: 'origin/main',
        pushAhead: 2,
        pushBehind: 1,
      }),
      status(),
    );
    expect(diverged.push).toEqual({
      text: 'branchPicker.hint.aheadBehind:{"ahead":2,"behind":1}',
      tone: 'warning',
    });
    expect(diverged.pushDisabled).toBe(false);
  });

  it('counts changes (entries, not files) for commit and calls out untracked ones', () => {
    expect(
      deriveActionHints(
        tKey,
        branches({ upstream: 'origin/main' }),
        status({ staged: 1, unstaged: 2 }),
      ).commit,
    ).toEqual({
      text: 'branchPicker.hint.changes:{"count":3}',
      tone: 'info',
    });
    expect(
      deriveActionHints(
        tKey,
        branches({ upstream: 'origin/main' }),
        status({ staged: 1, unstaged: 2, untracked: 2 }),
      ).commit,
    ).toEqual({
      text: 'branchPicker.hint.changesUntracked:{"count":5,"untracked":2}',
      tone: 'info',
    });
    // A partially staged file (porcelain `MM`) is one file but two entries;
    // the copy must not call it "2 files".
    expect(
      deriveActionHints(
        tKey,
        branches({ upstream: 'origin/main' }),
        status({ staged: 1, unstaged: 1 }),
      ).commit?.text,
    ).toBe('branchPicker.hint.changes:{"count":2}');
  });

  it('blocks pull during an in-progress operation or conflicts but only warns on push', () => {
    // `git pull` refuses both states; `git push` does not consult the index,
    // so the push row stays clickable with the same warning.
    const op = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main', behind: 1 }),
      status({ operation: 'merge' }),
    );
    expect(op.pull).toEqual({ text: 'git.operation.merge', tone: 'warning' });
    expect(op.pullDisabled).toBe(true);
    expect(op.push).toEqual({ text: 'git.operation.merge', tone: 'warning' });
    // behind > 0, but mid-operation the behind count is in flux (the merge
    // being concluded is what resolves it), so the row only warns.
    expect(op.pushDisabled).toBe(false);

    const conflict = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main' }),
      status({ conflicted: 2 }),
    );
    expect(conflict.pull).toEqual({
      text: 'git.conflicted:{"count":2}',
      tone: 'warning',
    });
    expect(conflict.pullDisabled).toBe(true);
    expect(conflict.pushDisabled).toBe(false);
    // Conflicted entries still count as uncommitted work for the commit hint.
    expect(conflict.commit?.text).toBe('branchPicker.hint.changes:{"count":2}');
  });

  it('blocks both pull and push on a detached HEAD, naming the operation when there is one', () => {
    const detached = deriveActionHints(tKey, branches({}, true), status());
    expect(detached.pull).toEqual({ text: 'git.detached', tone: 'warning' });
    expect(detached.pullDisabled).toBe(true);
    expect(detached.push).toEqual({ text: 'git.detached', tone: 'warning' });
    expect(detached.pushDisabled).toBe(true);

    // A rebase detaches HEAD: push is blocked for that reason, but the row
    // says "Rebasing" since that is what the user is in the middle of.
    const rebase = deriveActionHints(
      tKey,
      branches({}, true),
      status({ operation: 'rebase', detached: true }),
    );
    expect(rebase.push).toEqual({
      text: 'git.operation.rebase',
      tone: 'warning',
    });
    expect(rebase.pushDisabled).toBe(true);
    expect(rebase.pullDisabled).toBe(true);
  });

  it('prefers the freshly fetched branch listing over the polled status for ahead/behind', () => {
    const h = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main', behind: 0 }),
      status({ hasUpstream: true, behind: 4 }),
    );
    expect(h.pull?.text).toBe('branchPicker.hint.upToDate');
  });

  it('falls back to status for ahead/behind when the listing has no head entry', () => {
    const noHead: DaemonGitBranchesResult = { ...branches(), local: [] };
    const h = deriveActionHints(
      tKey,
      noHead,
      status({ hasUpstream: true, behind: 4 }),
    );
    expect(h.pull?.text).toBe('↓4');
    // No listing entry means no push-side atoms either, so the status
    // counters are all there is: the row must not go silent here.
    expect(h.push).toEqual({ text: '↓4', tone: 'warning' });
  });

  it('shows no hints at all when neither source is known', () => {
    const noHead: DaemonGitBranchesResult = { ...branches(), local: [] };
    const h = deriveActionHints(tKey, noHead, undefined);
    expect(h).toEqual({ pullDisabled: false, pushDisabled: false });
  });

  it('omits the commit hint on a v1 status without a computed tree summary', () => {
    const h = deriveActionHints(tKey, branches({ upstream: 'origin/main' }), {
      v: 1,
      workspaceCwd: '/repo',
      branch: 'main',
    });
    expect(h.commit).toBeUndefined();
    expect(h.pull?.text).toBe('branchPicker.hint.upToDate');
  });
});

describe('BranchPickerPopover action hints', () => {
  function setup(): void {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }

  it('renders hints beside the actions and disables pull without upstream', async () => {
    workspaceGitBranches.mockResolvedValue(branches({ ahead: 1 }));
    setup();
    mount({ onOpenCommit: vi.fn(), status: status({ unstaged: 2 }) });
    await flush();

    const pull = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-pull"]',
    );
    expect(pull?.disabled).toBe(true);
    expect(pull?.textContent).toContain('No upstream');

    // The pull row is dimmed, not just disabled: both the class hook the
    // stylesheet keys on and the tone attribute must be present.
    expect(pull?.className).toMatch(/actionItemMuted/);
    expect(
      pull
        ?.querySelector('[data-testid="branch-picker-action-hint"]')
        ?.getAttribute('data-tone'),
    ).toBe('muted');

    const commit = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-commit"]',
    );
    expect(commit?.disabled).toBe(false);
    expect(commit?.textContent).toContain('2 changes');
    expect(commit?.className).not.toMatch(/actionItemMuted/);

    const push = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-push"]',
    );
    expect(push?.disabled).toBe(false);
    expect(push?.textContent).toContain('Sets upstream on push');
    expect(push?.className).not.toMatch(/actionItemMuted/);
  });

  it('dims every row on an in-sync clean tree', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
    );
    setup();
    mount({ onOpenCommit: vi.fn(), status: status() });
    await flush();

    for (const id of [
      'branch-picker-pull',
      'branch-picker-commit',
      'branch-picker-push',
    ]) {
      const btn = document.body.querySelector<HTMLButtonElement>(
        `[data-testid="${id}"]`,
      );
      expect(btn?.disabled).toBe(false);
      expect(btn?.className).toMatch(/actionItemMuted/);
    }
  });

  it('words a partially staged file as changes, not files', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main' }),
    );
    setup();
    mount({
      onOpenCommit: vi.fn(),
      status: status({ staged: 1, unstaged: 1 }),
    });
    await flush();

    const commit = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-commit"]',
    );
    expect(commit?.textContent).toContain('2 changes');
    expect(commit?.textContent).not.toContain('files');
  });

  it('warns on pull when behind with uncommitted changes and keeps it enabled', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', behind: 3 }),
    );
    setup();
    mount({ status: status({ untracked: 1 }) });
    await flush();

    const pull = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-pull"]',
    );
    expect(pull?.disabled).toBe(false);
    const hint = pull?.querySelector(
      '[data-testid="branch-picker-action-hint"]',
    );
    expect(hint?.getAttribute('data-tone')).toBe('warning');
    expect(hint?.textContent).toBe('↓3 · uncommitted changes');
  });

  it('disables pull and push while a rebase (detached HEAD) is in progress', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', behind: 1 }, true),
    );
    setup();
    mount({
      status: status({ operation: 'rebase', detached: true, conflicted: 1 }),
    });
    await flush();

    for (const id of ['branch-picker-pull', 'branch-picker-push']) {
      const btn = document.body.querySelector<HTMLButtonElement>(
        `[data-testid="${id}"]`,
      );
      expect(btn?.disabled).toBe(true);
      expect(btn?.textContent).toContain('Rebasing');
    }
  });

  it('warns on a behind or diverged push row but keeps it clickable', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({
        upstream: 'origin/main',
        ahead: 1,
        behind: 2,
        pushTarget: 'origin/main',
        pushAhead: 1,
        pushBehind: 2,
      }),
    );
    setup();
    mount({ status: status() });
    await flush();

    const push = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-push"]',
    );
    expect(push?.disabled).toBe(false);
    expect(
      push
        ?.querySelector('[data-testid="branch-picker-action-hint"]')
        ?.getAttribute('data-tone'),
    ).toBe('warning');
    expect(push?.textContent).toContain('diverged');
  });

  it("breaks a computedAt tie in favor of the popover's own fetch", async () => {
    // The caller's snapshot and the on-open fetch can carry the same stamp
    // (the daemon dedupes concurrent computations); the fresher fetch wins.
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main' }),
    );
    workspaceGit.mockResolvedValue(status({ unstaged: 3, computedAt: 100 }));
    setup();
    mount({ onOpenCommit: vi.fn(), status: status({ computedAt: 100 }) });
    await flush();

    const commit = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-commit"]',
    );
    expect(commit?.textContent).toContain('3 changes');
    expect(commit?.textContent).not.toContain('No changes');
  });

  it('keeps push clickable during a conflicted merge on a branch', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', ahead: 1 }),
    );
    setup();
    mount({ status: status({ operation: 'merge', conflicted: 1 }) });
    await flush();

    const pull = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-pull"]',
    );
    const push = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-push"]',
    );
    expect(pull?.disabled).toBe(true);
    expect(push?.disabled).toBe(false);
    expect(
      push
        ?.querySelector('[data-testid="branch-picker-action-hint"]')
        ?.getAttribute('data-tone'),
    ).toBe('warning');
    expect(push?.textContent).toContain('Merging');
  });

  it('fetches its own status once on open, reports it, and prefers it over an older prop', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main' }),
    );
    // The caller's snapshot says clean; the daemon now says otherwise.
    workspaceGit.mockResolvedValue(status({ unstaged: 3, computedAt: 200 }));
    setup();
    const onStatusRefreshed = vi.fn();
    const onOpenCommit = vi.fn();
    mount({
      onOpenCommit,
      onStatusRefreshed,
      status: status({ computedAt: 100 }),
    });
    await flush();
    // Re-render with a new callback identity, as a parent whose handler
    // calls setState would; the open effect must not re-arm.
    mount({
      onOpenCommit,
      onStatusRefreshed: (s) => onStatusRefreshed(s),
      status: status({ computedAt: 100 }),
    });
    await flush();

    expect(workspaceGit).toHaveBeenCalledTimes(1);
    expect(workspaceGit).toHaveBeenCalledWith({ wait: true });
    expect(onStatusRefreshed).toHaveBeenCalledTimes(1);
    expect(onStatusRefreshed.mock.calls[0]?.[0]).toMatchObject({
      unstaged: 3,
    });
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);
    const commit = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-commit"]',
    );
    expect(commit?.textContent).toContain('3 changes');
  });

  it('reads status through the worktree cwd when one is given', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main' }),
    );
    workspaceGit.mockResolvedValue(status());
    setup();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <BranchPickerPopover
            open
            onOpenChange={vi.fn()}
            workspaceCwd="/repo"
            gitCwd="/repo/.qwen/worktrees/wt"
          >
            <button type="button">trigger</button>
          </BranchPickerPopover>
        </I18nProvider>,
      );
    });
    await flush();
    expect(workspaceGit).toHaveBeenCalledWith({
      cwd: '/repo/.qwen/worktrees/wt',
    });
  });

  it('re-fetches the listing when a newer status contradicts it, once per status', async () => {
    // Listing on open: tracking origin/main. Then the terminal runs
    // `git branch --unset-upstream` and a newer status arrives while the
    // popover is still open; the second listing fetch reflects that.
    workspaceGitBranches
      .mockResolvedValueOnce(branches({ upstream: 'origin/main' }))
      .mockResolvedValue(branches({}));
    setup();
    mount({ status: status({ hasUpstream: true, computedAt: 1 }) });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);
    expect(
      document.body.querySelector<HTMLButtonElement>(
        '[data-testid="branch-picker-pull"]',
      )?.disabled,
    ).toBe(false);

    mount({
      status: status({ hasUpstream: false, computedAt: Date.now() + 60_000 }),
    });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    const pull = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-pull"]',
    );
    expect(pull?.disabled).toBe(true);
    expect(pull?.textContent).toContain('No upstream');

    // The same status arriving again must not fetch again.
    mount({
      status: status({ hasUpstream: false, computedAt: Date.now() + 60_000 }),
    });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
  });

  it('leaves the listing alone when the newer status agrees with it', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', ahead: 2 }),
    );
    setup();
    mount({ status: status({ computedAt: 1 }) });
    await flush();
    mount({
      status: status({
        hasUpstream: true,
        ahead: 2,
        behind: 0,
        computedAt: Date.now() + 60_000,
      }),
    });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);
  });
});

describe('BranchPickerPopover post-failure refresh', () => {
  function mountFresh(overrides: Parameters<typeof mount>[0] = {}): void {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mount({ status: status(), ...overrides });
  }

  function row(id: 'pull' | 'commit' | 'push'): HTMLButtonElement | null {
    return document.body.querySelector<HTMLButtonElement>(
      `[data-testid="branch-picker-${id}"]`,
    );
  }

  it('re-fetches the listing when a pull fails, so the rows leave the pre-pull snapshot', async () => {
    workspaceGitBranches
      .mockResolvedValueOnce(
        branches({
          upstream: 'origin/main',
          behind: 2,
          pushTarget: 'origin/main',
          pushBehind: 2,
        }),
      )
      .mockResolvedValue(
        branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      );
    workspaceGitPull.mockRejectedValueOnce(new Error('fetch refused'));
    mountFresh();
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);

    clickButton('Update Project');
    await flush();

    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('fetch refused');
    // The refreshed listing must actually drive the rows: the pre-pull
    // snapshot said behind 2 (pull ↓2, push warning ↓2); the re-fetched
    // listing is in sync.
    expect(row('pull')?.textContent).toContain('Up to date');
    expect(row('pull')?.textContent).not.toContain('↓2');
    expect(row('push')?.textContent).toContain('Nothing to push');
  });

  it('re-fetches the listing when a push is rejected, so the rows leave the pre-push snapshot', async () => {
    workspaceGitBranches
      .mockResolvedValueOnce(
        branches({
          upstream: 'origin/main',
          pushTarget: 'origin/main',
          pushAhead: 2,
        }),
      )
      .mockResolvedValue(
        branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      );
    // The refresh re-reads the working tree too, so give the on-open status
    // fetch nothing and the post-push one a dirty tree.
    workspaceGit
      .mockRejectedValueOnce(new Error('no status'))
      .mockResolvedValue(status({ unstaged: 4, computedAt: 500 }));
    workspaceGitPush.mockRejectedValueOnce(new Error('non-fast-forward'));
    mountFresh({ onOpenCommit: vi.fn() });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);
    expect(row('push')?.textContent).toContain('↑2');

    clickButton('Push');
    await flush();

    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('non-fast-forward');
    expect(row('push')?.textContent).toContain('Nothing to push');
    expect(row('push')?.textContent).not.toContain('↑2');
    expect(row('commit')?.textContent).toContain('4 changes');
  });

  it('keeps the stale rows when the post-failure re-read itself fails', async () => {
    // A rejected push and a closing daemon generation fail both calls with
    // one correlated cause; the listing on screen is stale but usable, so
    // the refresh must not replace it with its own error.
    workspaceGitBranches
      .mockResolvedValueOnce(
        branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      )
      .mockRejectedValueOnce(new Error('daemon generation closed'));
    workspaceGitPush.mockRejectedValueOnce(new Error('non-fast-forward'));
    mountFresh();
    await flush();

    clickButton('Push');
    await flush();

    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('non-fast-forward');
    expect(document.body.textContent).not.toContain('daemon generation closed');
    expect(row('push')).toBeTruthy();
    expect(row('pull')).toBeTruthy();
  });

  it('leaves the resolution panel usable while the post-failure refresh is in flight', async () => {
    let settleListing: ((value: DaemonGitBranchesResult) => void) | undefined;
    workspaceGitBranches.mockResolvedValueOnce(BRANCHES).mockImplementationOnce(
      () =>
        new Promise<DaemonGitBranchesResult>((resolve) => {
          settleListing = resolve;
        }),
    );
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountFresh();
    await flush();

    clickButton('Update Project');
    await flush();

    // The 409 raised the panel; its buttons must not wait on a listing
    // round-trip the panel never needed.
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    for (const label of [
      'Stash Changes and Update',
      'Discard Changes and Update',
      'Cancel',
    ]) {
      const button = Array.from(document.body.querySelectorAll('button')).find(
        (b) => b.textContent?.includes(label),
      );
      expect(button).toBeTruthy();
      expect(button?.disabled).toBe(false);
    }

    await act(async () => {
      settleListing?.(BRANCHES);
    });
    await flush();
  });

  it('keeps the stale rows mounted and the push row busy while the post-rejection refresh is in flight', async () => {
    let settleListing: ((value: DaemonGitBranchesResult) => void) | undefined;
    workspaceGitBranches
      .mockResolvedValueOnce(
        branches({
          upstream: 'origin/main',
          pushTarget: 'origin/main',
          pushAhead: 2,
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DaemonGitBranchesResult>((resolve) => {
            settleListing = resolve;
          }),
      );
    workspaceGitPush.mockRejectedValueOnce(new Error('non-fast-forward'));
    mountFresh();
    await flush();
    expect(row('push')?.textContent).toContain('↑2');

    clickButton('Push');
    await flush();

    // The silent re-read must not trade the stale-but-usable rows for the
    // loading placeholder — the spinner the push-side `await` holds up is only
    // visible while its row stays mounted.
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('non-fast-forward');
    expect(document.body.textContent).not.toContain('Loading branches');
    expect(row('push')).toBeTruthy();
    expect(row('pull')).toBeTruthy();
    expect(row('push')?.textContent).toContain('↑2');
    // Awaiting the refresh (rather than firing it) is what keeps busyAction set
    // until the re-read lands, so the row cannot re-enable on pre-push counts.
    expect(row('push')?.disabled).toBe(true);

    await act(async () => {
      settleListing?.(
        branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      );
    });
    await flush();

    expect(row('push')?.disabled).toBe(false);
    expect(row('push')?.textContent).toContain('Nothing to push');
    expect(row('push')?.textContent).not.toContain('↑2');
  });
});

describe('listingContradictsStatus', () => {
  it('flags upstream, detached, and ahead/behind disagreements only', () => {
    const listing = branches({ upstream: 'origin/main', ahead: 1 });
    expect(listingContradictsStatus(listing, status())).toBe(false);
    expect(
      listingContradictsStatus(listing, status({ hasUpstream: false })),
    ).toBe(true);
    expect(listingContradictsStatus(listing, status({ detached: true }))).toBe(
      true,
    );
    expect(listingContradictsStatus(listing, status({ ahead: 2 }))).toBe(true);
    expect(listingContradictsStatus(listing, status({ behind: 1 }))).toBe(true);
    // Tree counters are not the listing's business.
    expect(
      listingContradictsStatus(listing, status({ unstaged: 5, staged: 2 })),
    ).toBe(false);
    // The status cannot express a gone upstream (it still reports tracking),
    // so a gone listing entry never disagrees on the upstream axis.
    const gone = branches({ upstream: 'origin/feat', upstreamGone: true });
    expect(listingContradictsStatus(gone, status({ hasUpstream: true }))).toBe(
      false,
    );
    expect(listingContradictsStatus(gone, status({ hasUpstream: false }))).toBe(
      false,
    );
  });
});

describe('BranchPickerPopover remotes view', () => {
  function setInput(testId: string, value: string): void {
    const input = document.body.querySelector<HTMLInputElement>(
      `input[data-testid="${testId}"]`,
    );
    expect(input).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(input, value);
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function clickTestId(testId: string): void {
    const el = document.body.querySelector(`[data-testid="${testId}"]`);
    expect(el).toBeTruthy();
    act(() => {
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  async function openRemotesView(
    overrides: Parameters<typeof mount>[0] = {},
  ): Promise<void> {
    mountWithBranches(BRANCHES, overrides);
    await flush();
    // The popover's open-time autofocus fires on an unawaited 50ms timer:
    // let it land before a test moves focus, or under load the timer
    // steals the asserted target back to the search box (and blesses the
    // search-box fallback for the wrong reason).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    clickTestId('branch-picker-manage-remotes');
    await flush();
  }

  it('opens the remotes panel and lists remotes with URLs', async () => {
    await openRemotesView();

    expect(workspaceGitRemotes).toHaveBeenCalledTimes(1);
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('origin');
    expect(content?.textContent).toContain('https://example.com/o/r.git');
    // The branches listing is swapped out while the panel is up.
    expect(content?.textContent).not.toContain('Update Project');
  });

  it('focuses the search input on a fine pointer', async () => {
    mountWithBranches(BRANCHES);
    await flush();
    // The open-time autofocus lands on an unawaited 50ms timer.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    const search = document.body.querySelector<HTMLInputElement>(
      '[data-test-popover-content] input',
    );
    expect(search).toBeTruthy();
    expect(document.activeElement).toBe(search);
  });

  it('advances focus to the URL field on the name field Next key', async () => {
    await openRemotesView();
    setInput('remote-add-name', 'fork');
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    )!;
    await act(async () => {
      nameInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    // The key is labelled Next, so with the URL still blank it must move
    // focus rather than do nothing.
    expect(document.activeElement).toBe(
      document.body.querySelector('input[data-testid="remote-add-url"]'),
    );
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
  });

  it('adds a remote and renders the list the daemon returned', async () => {
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
        },
        {
          name: 'fork',
          fetchUrl: 'https://example.com/f/r.git',
          pushUrl: 'https://example.com/f/r.git',
        },
      ],
    });
    await openRemotesView();

    setInput('remote-add-name', ' fork ');
    setInput('remote-add-url', ' https://example.com/f/r.git ');
    clickTestId('remote-add-submit');
    await flush();

    expect(workspaceGitRemoteAdd).toHaveBeenCalledWith(
      'fork',
      'https://example.com/f/r.git',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('fork');
    expect(footerText()).toContain('Added remote fork');
    // The add form cleared for the next entry.
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-name"]',
      )?.value,
    ).toBe('');
  });

  it('refuses a dash-prefixed URL client-side without calling the daemon', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [],
    });
    await openRemotesView();
    // The url arm of the local dash guard: `-oProxyCommand=…` is an exec
    // vector shape; the client refuses before spawning anything.
    setInput('remote-add-name', 'dashurl');
    setInput('remote-add-url', '-oProxyCommand=id');
    clickTestId('remote-add-submit');
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    expect(footerText()).toContain('no leading -');
  });

  it('surfaces a daemon add failure in the footer and keeps the list', async () => {
    workspaceGitRemoteAdd.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_already_exists',
          message: 'error: remote origin already exists.',
        },
        'POST /workspaces/:workspace/git/remote: remote_already_exists',
      ),
    );
    await openRemotesView();

    setInput('remote-add-name', 'origin');
    setInput('remote-add-url', 'https://example.com/other.git');
    clickTestId('remote-add-submit');
    await flush();

    expect(footerText()).toContain('remote origin already exists');
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('origin');
    expect(content?.textContent).not.toContain('other.git');
  });

  it('rejects dash-prefixed input locally without calling the daemon', async () => {
    await openRemotesView();

    setInput('remote-add-name', '-x');
    setInput('remote-add-url', 'https://example.com/o/r.git');
    // The submit button stays enabled for non-empty input; the guard fires
    // on click.
    clickTestId('remote-add-submit');
    await flush();

    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    expect(footerText()).toContain('Enter a remote name and URL');
  });

  it('removes a remote only after the two-click confirm', async () => {
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    const onBranchChanged = vi.fn();
    await openRemotesView({ onBranchChanged });
    const branchesCallsBefore = workspaceGitBranches.mock.calls.length;
    const statusCallsBefore = workspaceGit.mock.calls.length;

    clickTestId('remote-remove-origin');
    // First click only arms the confirm; nothing is sent yet.
    expect(workspaceGitRemoteRemove).not.toHaveBeenCalled();
    expect(onBranchChanged).not.toHaveBeenCalled();

    clickTestId('remote-remove-origin');
    await flush();

    expect(workspaceGitRemoteRemove).toHaveBeenCalledWith(
      'origin',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('No remotes configured');
    expect(footerText()).toContain('Removed remote origin');
    // Removal invalidates the branch listing's remote groups and the chip's
    // tracking state, so both refresh. Counted before/after: the on-open
    // fetches already recorded a call each, so a bare toHaveBeenCalled()
    // would pass even with the post-remove refresh deleted.
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(
      branchesCallsBefore,
    );
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusCallsBefore);
    expect(onBranchChanged).toHaveBeenCalledTimes(1);
  });

  it('surfaces a remove failure in the footer', async () => {
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    const remotesCallsBefore = workspaceGitRemotes.mock.calls.length;

    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();

    expect(footerText()).toContain('No such remote');
    // A refused remove means the displayed list is stale (git says the
    // remote is gone); the panel must re-read instead of keeping the row.
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(
      remotesCallsBefore,
    );
  });

  it('returns to the branches view via the back button', async () => {
    await openRemotesView();

    clickTestId('remotes-back');
    await flush();

    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('Update Project');
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
  });

  it('filters remotes by the search box', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
        },
        {
          name: 'upstream',
          fetchUrl: 'git@example.com:u/r.git',
          pushUrl: 'git@example.com:u/r.git',
        },
      ],
    });
    await openRemotesView();

    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    expect(search).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(search, 'upstream');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('upstream');
    expect(content?.textContent).not.toContain('origin');
  });

  it('renders the load failure and hides the add form', async () => {
    workspaceGitRemotes.mockRejectedValue(
      new DaemonHttpError(
        404,
        {
          error: 'not_a_git_repository',
          message: 'fatal: not a git repository',
        },
        'GET /workspaces/:workspace/git/remotes: not_a_git_repository',
      ),
    );
    await openRemotesView();

    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('not a git repository');
    // A failed read must not masquerade as an empty configuration.
    expect(content?.textContent).not.toContain('No remotes configured');
    expect(
      document.body.querySelector('input[data-testid="remote-add-name"]'),
    ).toBeNull();
  });

  it('distinguishes a filtered-to-empty list from no remotes at all', async () => {
    await openRemotesView();

    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    expect(search).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(search, 'zzz-no-match');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('No remotes match the search');
    expect(content?.textContent).not.toContain('No remotes configured');
  });

  it('keeps a sticky stash warning across a remotes round trip', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');

    // Navigating into the remotes view and back must not destroy the only
    // record that the user's changes sit in a stash entry.
    clickTestId('branch-picker-manage-remotes');
    await flush();
    clickTestId('remotes-back');
    await flush();

    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
  });

  it('restores the sticky stash warning a remotes mutation overwrote', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    // A remotes mutation writes its own footer: the stash warning must
    // come back — message AND sticky flag — when leaving the view, or
    // the only record of the stash entry is lost.
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(footerText()).toContain('Added remote');
    clickTestId('remotes-back');
    await flush();

    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
    expect(footerText()).not.toContain('Added remote');

    // The sticky flag is restored too: the reopen reset must keep the
    // warning, not clear it.
    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');
  });

  it('restores the sticky warning after a dismiss with the remotes view up', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(footerText()).toContain('Added remote');

    // Dismissal (outside click, trigger toggle) never runs the back
    // button's restore path — the snapshot must still come back, message
    // AND flag, on the next open.
    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
    expect(footerText()).not.toContain('Added remote');
  });

  it('keeps the sticky warning when a mutation settles after the view exit', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // Leave the view while the removal is still in flight: the settle's
    // footer must win the exit, not clobber the restored warning.
    clickTestId('remotes-back');
    await flush();
    // A dismiss+reopen WHILE BUSY must not consume the held snapshot
    // either — the open effect's busy gate keeps it for a post-settle
    // open.
    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(footerText()).toContain('Removed remote');

    // Re-entering the view before any restore point must not null the
    // held snapshot (the settle disarmed the flag, so the re-snapshot
    // reads null and the held copy is the only surviving one). The back
    // click below is unblocked, so closeRemores restores and consumes
    // the held snapshot there.
    clickTestId('branch-picker-manage-remotes');
    await flush();
    clickTestId('remotes-back');
    await flush();

    // The dismiss/reopen pins the re-armed warning surviving the open
    // reset.
    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
    expect(footerText()).not.toContain('Removed remote');
  });

  it('a newer sticky warning outranks a snapshot held from an older one', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('dcda4a53ed65');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    clickTestId('remotes-back');
    await flush();
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();

    // A second pull arms a NEWER warning while the older one is still
    // held: the standing warning wins and the stale snapshot is dropped.
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 3..4',
      stashRestoreConflict: true,
      stashSha: 'aaaa1111bbbb6526ecc6c4cda837d665140a2baff1',
    });
    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('aaaa1111bbbb');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    expect(footerText()).toContain('aaaa1111bbbb');
    expect(footerText()).not.toContain('dcda4a53ed65');
    expect(footerText()).not.toContain('Removed remote');
  });

  it('disarms a pending remove confirm when the popover reopens', async () => {
    await openRemotesView();
    clickTestId('remote-remove-origin');
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).toContain('Confirm');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    // The reopen lands on the branches view (this click only exists there),
    // and re-entering the panel must not carry the armed confirm over.
    clickTestId('branch-picker-manage-remotes');
    await flush();

    const removeBtn = document.body.querySelector(
      '[data-testid="remote-remove-origin"]',
    );
    expect(removeBtn).toBeTruthy();
    expect(removeBtn?.textContent).not.toContain('Confirm');
  });

  it('strips bidi/zero-width characters from the display but removes by the raw name', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'or\u202eigin',
          fetchUrl: 'https://example.com/\u202eevil\u2029x',
          pushUrl: 'https://example.com/\u202eevil\u2029x',
        },
        {
          // RLM (U+200F): a bidi mark outside the \u202a-\u202e range —
          // the Default_Ignorable extension of the sanitizer's class.
          name: 'upstre\u200fam',
          fetchUrl: 'https://example.com/u/r.git',
          pushUrl: 'https://example.com/u/r.git',
        },
      ],
    });
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();

    const row = document.body.querySelector(
      '[data-testid="remote-remove-or\u202eigin"]',
    )?.parentElement;
    // The rendered text carries the stripped form, not the raw override or
    // the paragraph separator (a CSS segment break).
    expect(row?.textContent).toContain('origin');
    expect(row?.textContent).not.toContain('\u202e');
    expect(row?.textContent).not.toContain('\u2029');
    expect(row?.textContent).toContain('https://example.com/evilx');

    // The RLM-bearing name renders stripped too.
    const rlmRow = document.body.querySelector(
      '[data-testid="remote-remove-upstre\u200fam"]',
    )?.parentElement;
    expect(rlmRow?.textContent).toContain('upstream');
    expect(rlmRow?.textContent).not.toContain('\u200f');

    // The search filter matches what the row renders, so typing the
    // displayed name still finds it — for both character classes.
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    expect(search).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(search, 'upstream');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(
      document.body.querySelector(
        '[data-testid="remote-remove-upstre\u200fam"]',
      ),
    ).toBeTruthy();
    act(() => {
      nativeSetter?.call(search, 'origin');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-or\u202eigin"]'),
    ).toBeTruthy();
    act(() => {
      nativeSetter?.call(search, '');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    // Removal still targets the raw configured name.
    clickTestId('remote-remove-or\u202eigin');
    clickTestId('remote-remove-or\u202eigin');
    await flush();
    expect(workspaceGitRemoteRemove).toHaveBeenCalledWith(
      'or\u202eigin',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
    // The footer renders the success message verbatim too, so it carries
    // the stripped name, not the raw override.
    expect(footerText()).toContain('Removed remote origin');
    expect(footerText()).not.toContain('\u202e');
  });

  it('does not carry the action-finding query into the remotes filter', async () => {
    mountWithBranches();
    await flush();

    // Typing "remotes" is the natural way to find the action row; entering
    // the panel must not keep it as the list filter.
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search for branches and actions"]',
    );
    expect(search).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(search, 'remotes');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    clickTestId('branch-picker-manage-remotes');
    await flush();

    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    expect(search?.value).toBe('');
  });

  it('re-reads only when the refusal says the list is stale', async () => {
    // 404 no_such_remote means a row on screen no longer exists: re-read.
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    let calls = workspaceGitRemotes.mock.calls.length;
    const branchCalls = workspaceGitBranches.mock.calls.length;
    const statusCalls = workspaceGit.mock.calls.length;
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(calls);
    // no_such_remote proves the refs and upstream config are gone too:
    // refresh the branch list and the sidebar chip.
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(branchCalls);
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusCalls);
    // A refused removal disarms the two-click confirm on the surviving
    // row: the next single click must re-arm, not execute.
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).not.toContain('Confirm');
    const removeCalls = workspaceGitRemoteRemove.mock.calls.length;
    clickTestId('remote-remove-origin');
    expect(workspaceGitRemoteRemove.mock.calls.length).toBe(removeCalls);
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).toContain('Confirm');

    // A 400 validation refusal leaves the usable list and the typed draft
    // on screen: no re-read, no teardown.
    workspaceGitRemoteAdd.mockRejectedValue(
      new DaemonHttpError(
        400,
        { error: 'invalid_remote_name', message: 'Invalid remote name' },
        'POST /workspaces/:workspace/git/remote: invalid_remote_name',
      ),
    );
    calls = workspaceGitRemotes.mock.calls.length;
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    expect(nameInput).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(nameInput, 'origin/main');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    act(() => {
      setter?.call(urlInput, 'https://example.com/o/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    clickTestId('remote-add-submit');
    await flush();
    expect(workspaceGitRemotes.mock.calls.length).toBe(calls);
    expect(
      document.body.querySelector('input[data-testid="remote-add-name"]'),
    ).toBeTruthy();
    // The typed draft and the usable list survive the refusal.
    expect(nameInput?.value).toBe('origin/main');
    expect(urlInput?.value).toBe('https://example.com/o/r.git');
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    expect(footerText()).toContain('Invalid remote name');

    // 409 remote_already_exists on ADD means a remote the panel does not
    // show already exists: silent re-read, rows retained.
    workspaceGitRemoteAdd.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_already_exists',
          message: 'error: remote fork already exists.',
        },
        'POST /workspaces/:workspace/git/remote: remote_already_exists',
      ),
    );
    calls = workspaceGitRemotes.mock.calls.length;
    act(() => {
      setter?.call(nameInput, 'fork');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
      setter?.call(urlInput, 'https://example.com/f/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    clickTestId('remote-add-submit');
    await flush();
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(calls);
  });

  it('keeps rows on screen while a stale-list re-read is in flight', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    workspaceGitRemotes.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // The silent re-read must not swap the rows for the loading placeholder.
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('Loading remotes');
    // The refusal catch AWAITS the re-read, so the settle-time effects
    // (focus restore, busy release) only run after the list converges.
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeNull();

    // The add path keeps the fire-and-forget re-read: a mutation that
    // completes while that read is in flight still wins when it lands.
    let releaseAdd: ((value: unknown) => void) | undefined;
    workspaceGitRemoteAdd
      .mockRejectedValueOnce(
        new DaemonHttpError(
          409,
          {
            error: 'remote_already_exists',
            message: 'error: remote fork already exists.',
          },
          'POST /workspaces/:workspace/git/remote: remote_already_exists',
        ),
      )
      .mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        remotes: [
          {
            name: 'fork',
            fetchUrl: 'https://example.com/f/r.git',
            pushUrl: 'https://example.com/f/r.git',
            extraFetchUrls: 0,
            extraPushUrls: 0,
            promisor: false,
            customRefspec: false,
            otherSettings: 0,
          },
        ],
      });
    workspaceGitRemotes.mockImplementation(
      () => new Promise((resolve) => (releaseAdd = resolve)),
    );
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    act(() => {
      setter?.call(nameInput, 'fork');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
      setter?.call(urlInput, 'https://example.com/f/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // First submit is refused (stale re-read held); the retry succeeds.
    clickTestId('remote-add-submit');
    await flush();
    clickTestId('remote-add-submit');
    await flush();
    await act(async () => {
      releaseAdd?.(defaultRemotesResult());
    });
    await flush();
    // The older read must not repaint its stale snapshot over the row the
    // successful add just put on screen.
    expect(
      document.body.querySelector('[data-testid="remote-remove-fork"]'),
    ).toBeTruthy();
  });

  it('Escape leaves the remotes view instead of dismissing the popover', async () => {
    await openRemotesView();
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content).toBeTruthy();
    // Radix dismisses on Escape unless the handler prevents default, and
    // the cancelable event is the only carrier of that witness here (the
    // mock renders content unconditionally).
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      content?.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    await flush();
    // Back on the branches view: the manage-remotes row is visible again and
    // the panel header is gone.
    expect(
      document.body.querySelector(
        '[data-testid="branch-picker-manage-remotes"]',
      ),
    ).toBeTruthy();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
  });

  it('renders a visible label for a name that strips to empty', async () => {
    const result: DaemonGitRemotesResult = {
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: '\u200b\u200c',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    };
    workspaceGitRemotes.mockResolvedValue(result);
    await openRemotesView();
    const row = document.body.querySelector(
      '[data-testid="remote-remove-\u200b\u200c"]',
    )?.parentElement;
    expect(row?.textContent).toContain('(invisible name)');
    // The armed confirm names the object it destroys.
    clickTestId('remote-remove-\u200b\u200c');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-\u200b\u200c"]')
        ?.textContent,
    ).toContain('Confirm');
    // ...through the escaped raw name, so two lookalike rows cannot
    // announce the same destructive step.
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-\u200b\u200c"]')
        ?.getAttribute('aria-label'),
    ).toBe('Confirm removing (invisible name) \\u{200b}\\u{200c}');
  });

  it('renders the removal-consequence badge and sanitizes the filter value', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 1,
          extraPushUrls: 0,
          promisor: true,
          partialCloneFilter: 'blob:none\u202eevil',
          customRefspec: true,
          otherSettings: 2,
        },
        {
          // The filter is destroyed by removal even with the promisor
          // flag unset, so the badge must fire on the filter alone; the
          // single other setting pins the singular badge copy.
          name: 'mirror',
          fetchUrl: 'https://example.com/m/r.git',
          pushUrl: 'https://example.com/m/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          partialCloneFilter: 'blob:none',
          customRefspec: false,
          otherSettings: 1,
        },
      ],
    });
    await openRemotesView();
    const badge = document.body.querySelector('[class*="remoteBadge"]');
    expect(badge).toBeTruthy();
    const text = badge?.textContent ?? '';
    expect(text).toContain('partial clone');
    expect(text).toContain('blob:none');
    expect(text).not.toContain('\u202e');
    expect(badge?.getAttribute('title')).not.toContain('\u202e');
    expect(text).toContain('custom refspec');
    expect(text).toContain('+1 URL');
    expect(text).toContain('2 other settings');
    const badges = document.body.querySelectorAll('[class*="remoteBadge"]');
    expect(badges).toHaveLength(2);
    expect(badges[1]?.textContent).toContain('partial clone (blob:none)');
    expect(badges[1]?.textContent).toContain('1 other setting');
  });

  it('marks a row whose URL carries a non-ASCII homoglyph', async () => {
    // URLs are ASCII-only by spec: a Cyrillic і in the host inks
    // identically to i — fail closed.
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://gіthub.com/qwen/qwen-code.git',
          // A DIFFERING push URL carrying its own homoglyph: the push
          // line of the tooltip must spell it too.
          pushUrl: 'https://gіthub.com/push/qwen-code.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // Homoglyph on the PUSH side only — the push arm alone must
          // mark the row.
          name: 'pushonly',
          fetchUrl: 'https://example.com/clean/r.git',
          pushUrl: 'https://gіthub.com/push/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // Homoglyph on the FETCH side only.
          name: 'fetchonly',
          fetchUrl: 'https://gіthub.com/fetch/r.git',
          pushUrl: 'https://example.com/clean/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    const row = document.body.querySelector('[data-testid="remote-row"]');
    expect(row?.textContent).toContain('(hidden characters)');
    const title = row
      ?.querySelector('[data-testid="remote-url"]')
      ?.getAttribute('title');
    expect(title).toContain('\\u{456}');
    // The push line is escaped too (pushUrl !== fetchUrl renders both).
    expect(title?.split('\n')).toHaveLength(2);
    expect(title?.split('\n')[1]).toContain('\\u{456}');
    // The name is clean — the aria tail must not stutter it.
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin (hidden characters)');
    // Each arm alone marks its row.
    expect(
      document.body.querySelector('[data-testid="remote-remove-pushonly"]')
        ?.parentElement?.textContent,
    ).toContain('(hidden characters)');
    expect(
      document.body.querySelector('[data-testid="remote-remove-fetchonly"]')
        ?.parentElement?.textContent,
    ).toContain('(hidden characters)');
  });

  it('restores focus to the manage-remotes row when leaving the view', async () => {
    await openRemotesView();
    clickTestId('remotes-back');
    await flush();
    expect(document.activeElement).toBe(
      document.body.querySelector(
        '[data-testid="branch-picker-manage-remotes"]',
      ),
    );
  });

  it('re-reads when the removal verification reports the section survived', async () => {
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_still_configured',
          message: 'remote still configured after removal',
        },
        'POST /workspaces/:workspace/git/remote/remove: remote_still_configured',
      ),
    );
    await openRemotesView();
    const calls = workspaceGitRemotes.mock.calls.length;
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(calls);
  });

  it('keeps the sentence boundary of a multi-line git error in the footer', async () => {
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'git_config_write_failed',
          message:
            "error: could not lock config file .git/config: File exists\nfatal: could not remove config section 'remote.origin'",
        },
        'POST /workspaces/:workspace/git/remote/remove: git_config_write_failed',
      ),
    );
    await openRemotesView();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    const footer = document.body.querySelector('[class*="statusBar"]');
    // The two git sentences stay separated — a stripped \n would fuse
    // them into 'File existsfatal:'.
    expect(footer?.textContent).toContain('File exists fatal:');
    expect(footer?.textContent).not.toContain('File existsfatal');
  });

  it('marks a skeleton-collision twin inside the Latin script', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        remote('office'),
        // U+FB01 LATIN SMALL LIGATURE FI inks as the glyph pair `fi`:
        // no invisible character, no whitespace, NFC-stable, Script
        // Latin — only the TR39 confusables fold sees the twin. (The
        // literals stay ESCAPED — an ink-identical fixture pair must
        // never rely on the reader's eyes.)
        remote('of\u{fb01}ce'),
        // A dotless-ı twin folds the same way (0131 → i).
        remote('origin'),
        remote('or\u{131}g\u{131}n'),
        // U+017F LATIN SMALL LETTER LONG S: the table's prototype is f
        // while NFKC says s — the fold must answer the TABLE before the
        // compatibility fallback, or this twin never collides with the
        // pafword row (NFKC-first would land it beside `password`).
        remote('pafword'),
        remote('pa\u{17f}word'),
        // A lone non-canonical name without a twin stays unmarked:
        // the fold is collision-based, not a blanket non-ASCII rule.
        remote('na\u{ef}ve'),
        // A lone name the fold REWRITES (U+FB01, no sibling) stays
        // unmarked too — the count > 1 conjunct, pinned here rather
        // than by an incidental assertion elsewhere.
        remote('o\u{fb01}ce'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The canonical sibling rows stay plain; the rows carrying the
    // non-canonical spelling mark and spell the confusable out.
    expect(rowOf('office')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('of\u{fb01}ce')?.textContent).toContain('(hidden characters)');
    expect(
      rowOf('of\u{fb01}ce')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{fb01}');
    expect(rowOf('origin')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('or\u{131}g\u{131}n')?.textContent).toContain(
      '(hidden characters)',
    );
    expect(
      rowOf('or\u{131}g\u{131}n')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{131}');
    expect(rowOf('na\u{ef}ve')?.textContent).not.toContain(
      '(hidden characters)',
    );
    expect(rowOf('o\u{fb01}ce')?.textContent).not.toContain(
      '(hidden characters)',
    );
    expect(rowOf('o\u{fb01}ce')?.textContent).not.toContain('(lookalike name)');
    // The long-s twin: marked, and the tooltip spells 017F.
    expect(rowOf('pa\u{17f}word')?.textContent).toContain(
      '(hidden characters)',
    );
    expect(
      rowOf('pa\u{17f}word')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{17f}');
  });

  it('marks mixed-case homoglyph twins the casefolded skeleton collides', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // The skeleton itself stays case-SENSITIVE (`0rigin` folds to
        // `Origin`); the collision GROUP KEY casefolds the skeleton's
        // output, so `0rigin`, `origin` and `Origin` share one group
        // and, being an all-printable-ASCII group, ALL mark (lookalike
        // copy). A case-sensitive group key would leave `origin`
        // unmarked beside its case twins.
        remote('origin'),
        remote('0rigin'),
        remote('Origin'),
        // An unrelated row stays plain.
        remote('upstream'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('origin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('0rigin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('Origin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('upstream')?.textContent).not.toContain('(lookalike name)');
    expect(rowOf('upstream')?.textContent).not.toContain('(hidden characters)');
  });

  it('marks a name carrying a U+FFFC/U+FFFD placeholder glyph', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // U+FFFC/U+FFFD are VISIBLE Common-script symbols: the
        // invisible class and the script-mixing arm both miss them, so
        // the placeholder arm is the only thing standing between them
        // and an unmarked row.
        remote('ori\u{fffc}gin'),
        remote('ori\u{fffd}gin'),
        remote('origin'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('ori\u{fffc}gin')?.textContent).toContain('(lookalike name)');
    expect(
      rowOf('ori\u{fffc}gin')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{fffc}');
    expect(rowOf('ori\u{fffd}gin')?.textContent).toContain('(lookalike name)');
    expect(
      rowOf('ori\u{fffd}gin')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{fffd}');
    expect(rowOf('origin')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('origin')?.textContent).not.toContain('(lookalike name)');
  });

  it('marks case-only prototype twins the case-twin arm owns', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // `ẞ`→`ß` is a case-only prototype pair: both raw skeletons
        // are `ß`, so the group collides even under a case-sensitive
        // key, and the per-pair case-twin arm (arm 3) marks both rows
        // — removing the arm leaves BOTH unmarked, the wrong-remote
        // outcome the marker exists to prevent. (The casefolded GROUP
        // KEY is pinned by the mixed-case test above; the
        // prototype-script twin test pins arm 4; the mixed-case
        // canonical twin below pins arm 1's single-row polarity.)
        remote('ẞ'),
        remote('ß'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('ẞ')?.textContent).toContain('(hidden characters)');
    expect(rowOf('ß')?.textContent).toContain('(hidden characters)');
  });

  it('keeps single-row polarity for uppercase canonical twins', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // The casefolded group key collides the pair, but pure
        // canonical variance keeps the house polarity at any case: the
        // NFC row is its class's canonical spelling and stays plain.
        remote('CAFÉ'),
        remote('CAFE\u0301'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('CAFÉ')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('CAFE\u0301')?.textContent).toContain('(hidden characters)');
  });

  it('keeps a case-only pair marked when an unrelated member joins', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // The case-twin arm is per-PAIR: a non-ASCII member joining the
        // group must not disarm the ASCII case-only pair (a group-level
        // fold would leave `Origin` plain, a regression vs HEAD).
        remote('origin'),
        remote('Origin'),
        remote('0rigin'),
        remote('οrigin'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('origin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('Origin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('0rigin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('οrigin')?.textContent).toContain('(hidden characters)');
  });

  it('marks non-ASCII case-only twins the case-twin arm owns', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // Same evidentiary failure as the all-ASCII arm, at a
        // non-ASCII script: the group's ONLY variance is case, so
        // neither row carries visible evidence and BOTH mark.
        remote('café'),
        remote('CAFÉ'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('café')?.textContent).toContain('(hidden characters)');
    expect(rowOf('CAFÉ')?.textContent).toContain('(hidden characters)');
  });

  it('keeps the hidden-characters marker when a URL homoglyph co-fires with a skeleton collision', async () => {
    const remote = (name: string, url: string) => ({
      name,
      fetchUrl: url,
      pushUrl: url,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // Skeleton twins with a non-ASCII FETCH URL on the marked row:
        // the row genuinely has hidden characters — the marker must not
        // soften to the lookalike copy.
        {
          ...remote('remote1', 'https://example.com/remote1/r.git'),
          fetchUrl: 'https://example.c\u{43e}m/a/r.git',
        },
        remote('remotel', 'https://example.com/remotel/r.git'),
        // Same on the PUSH side.
        {
          ...remote('push1', 'https://example.com/push1/r.git'),
          pushUrl: 'https://example.c\u{43e}m/push1/r.git',
        },
        remote('pushl', 'https://example.com/pushl/r.git'),
      ],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    for (const marked of ['remote1', 'push1']) {
      expect(rowOf(marked)?.textContent).toContain('(hidden characters)');
      expect(rowOf(marked)?.textContent).not.toContain('(lookalike name)');
    }
    // The twins carry no hidden characters anywhere: never the
    // hidden-characters copy. (remotel marks `(lookalike name)` — the
    // table's prototype for `m` is `rn`, so its raw name is not its
    // skeleton; pushl is its own skeleton, but the all-ASCII group
    // marks BOTH rows because `raw ≠ skeleton` carries no impostor
    // evidence there, so it carries `(lookalike name)` too.)
    expect(rowOf('remotel')?.textContent).toContain('(lookalike name)');
    expect(rowOf('remotel')?.textContent).not.toContain('(hidden characters)');
    // The all-ASCII group marks BOTH rows: `raw ≠ skeleton` carries no
    // evidence about which spelling is the impostor there.
    expect(rowOf('pushl')?.textContent).toContain('(lookalike name)');
    expect(rowOf('pushl')?.textContent).not.toContain('(hidden characters)');
  });

  it('marks an NFC-closure twin pair the raw table would split', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      // U+AB74's prototype is o+U+031B, whose NFC form (U+01A1) is itself
      // a table key: without the generator's NFC closure the two fold
      // to different skeletons and neither row marks.
      remotes: [remote('\u{ab74}'), remote('\u{1a1}')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('\u{ab74}')?.textContent).toContain('(hidden characters)');
    expect(rowOf('\u{1a1}')?.textContent).toContain('(hidden characters)');
  });

  it('marks both rows of a consumer-fold split the generator closes', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      // U+1D52's prototype carried U+00BA — a table-ABSENT compatibility
      // half the runtime NFKC-folds to `o`. Without the generator's
      // consumer-fold closure `ᵒ` skeletons to `º` while a literal `º`
      // skeletons to `o`: one ink, two skeletons, neither row marked.
      // The group carries non-ASCII members, so the collision speaks
      // the `(hidden characters)` arm (the all-ASCII `(lookalike name)`
      // arm is pinned by the `main`/`rnain` pair below).
      remotes: [remote('\u{1d52}'), remote('\u{ba}')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('\u{1d52}')?.textContent).toContain('(hidden characters)');
    expect(rowOf('\u{ba}')?.textContent).toContain('(hidden characters)');
  });

  it('marks both rows of a non-ASCII-skeleton table-fold collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      // The table prototypes Latin ö to Arabic ة, and ة is a fixed
      // point: the prototype-script twin carries NO visible oddity, so
      // the raw ≠ skeleton polarity would mark the Latin row and leave
      // the confusable row plain — the exact inversion the marker
      // exists to prevent. Both rows mark.
      remotes: [remote('\u{f6}\u{f6}'), remote('\u{629}\u{629}')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('\u{f6}\u{f6}')?.textContent).toContain('(hidden characters)');
    expect(rowOf('\u{629}\u{629}')?.textContent).toContain(
      '(hidden characters)',
    );
  });

  it('marks both rows of an all-ASCII expansion-prototype collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('main'), remote('rnain')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The `m → rn` expansion makes the legitimate `main` the
    // deviant-looking side of its own skeleton — both rows must carry
    // the marker, or the panel certifies the planted twin as clean.
    expect(rowOf('main')?.textContent).toContain('(lookalike name)');
    expect(rowOf('rnain')?.textContent).toContain('(lookalike name)');
    // The prototype-spelling row has no escape tail to offer: its title
    // stays its own name and its aria-label must not stutter.
    expect(
      rowOf('rnain')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toBe('rnain');
    const aria = document.body
      .querySelector('[data-testid="remote-remove-rnain"]')
      ?.getAttribute('aria-label');
    expect(aria).not.toContain('rnain rnain');
  });

  it('marks the clean twin when an invisible char hides inside its collision partner', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('main'), remote('rn\u200bain')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // A ZWSP inside the partner used to split the ink collision into
    // singleton groups (the group key folded the RAW name while the row
    // displays and the search folds the sanitized one), disarming the
    // marker on the clean twin even though typing `main` returns both
    // rows as ink-identical.
    expect(rowOf('main')?.textContent).toContain('(lookalike name)');
    expect(rowOf('rn\u200bain')?.textContent).toContain('(hidden characters)');
  });

  it('keeps the clean twin marked when an invisible char joins a three-row collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('main'), remote('rnain'), remote('rn\u200bain')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The group's member flags read the sanitized name: an invisible
    // character in one member must not flip allAscii and disarm the
    // all-ASCII evidence for the clean twins sharing its group.
    expect(rowOf('main')?.textContent).toContain('(lookalike name)');
    expect(rowOf('rnain')?.textContent).toContain('(lookalike name)');
    expect(rowOf('rn\u200bain')?.textContent).toContain('(hidden characters)');
  });

  it('marks the clean twin when only the all-ASCII member flag sees the collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('rnain'), remote('main\u200b')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The clean `rnain` row's skeleton equals its raw name (disjunct 1
    // silent), its casefolded sanitized spelling is unique (disjunct 3
    // silent) and its skeleton is ASCII with canonical members
    // (disjunct 4 silent): only the group's all-ASCII flag — true
    // because the ZWSP row SANITIZES to plain `main` — marks it. Raw
    // member flags would read the invisible char and silence it.
    expect(rowOf('rnain')?.textContent).toContain('(lookalike name)');
  });

  it('marks the clean twin when only the case-twin member flag sees the collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('café'), remote('caf\u200bé')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // `é` is not a table key, so both sanitized members fold to
    // `café`: the all-ASCII flag is false either way (disjunct 2
    // silent), the skeleton is non-ASCII with canonical members
    // (disjunct 4 silent) and the clean row's skeleton equals its raw
    // name (disjunct 1 silent): only the case-twin count over
    // SANITIZED members (two `café`) marks the clean row. Raw member
    // flags would read two distinct spellings and silence it.
    expect(rowOf('café')?.textContent).toContain('(hidden characters)');
  });

  it('spells the fold-covered code point in an invisible-char collision row tail', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('main'), remote('m\u200bain')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The render lookup mirrors the SANITIZED group key: the ZWSP row
    // shares the `main` group, so its collision tail uses the skeleton
    // escape, which spells the fold-covered `m` as \u{6d}; a lookup on
    // the RAW skeleton would miss the group (count 1, no collision)
    // and fall back to the plain invisible-char escape `m\u{200b}ain`.
    expect(rowOf('main')?.textContent).toContain('(lookalike name)');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-m\u200bain"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove main (hidden characters) \\u{6d}\\u{200b}ain');
  });

  it('finds table-only ink twins by the text they ink as', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('origin'), remote('or\u{131}g\u{131}n')],
    });
    await openRemotesView();
    // NFKC alone cannot fold the dotless-ı twin; the marking fold must
    // be a search target too, or the flagged row is unreachable by the
    // text the panel displays for it.
    setInput('remotes-search', 'origin');
    await flush();
    expect(
      document.body.querySelectorAll('[data-testid="remote-row"]').length,
    ).toBe(2);
  });

  it('finds case-asymmetric table twins by every case form of the needle', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('Istanbul'), remote('lstanbul')],
    });
    await openRemotesView();
    // The table maps 'I' → 'l' but carries no lowercase-'i' entry, so a
    // needle folded in a single case misses the twin whose ink-identity
    // lives in the other case's key; both rows carry the lookalike
    // marker, so both must stay reachable by every case form.
    for (const needle of ['Istanbul', 'istanbul', 'ISTANBUL', 'lstanbul']) {
      setInput('remotes-search', needle);
      await flush();
      expect(
        document.body.querySelectorAll('[data-testid="remote-row"]').length,
      ).toBe(2);
    }
  });

  it('spells the fold-covered code points for a printable-ASCII collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    // The table folds 1→l: two printable-ASCII rows ink alike with
    // NOTHING hidden — the marker copy names a lookalike instead of
    // claiming hidden characters, and the tooltip spells the folded
    // code point (never a no-op tail that would stutter in the
    // aria-label).
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('remote1'), remote('remotel')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    const marked = rowOf('remote1');
    expect(marked?.textContent).toContain('(lookalike name)');
    expect(marked?.textContent).not.toContain('(hidden characters)');
    const title = marked
      ?.querySelector('[data-testid="remote-name"]')
      ?.getAttribute('title');
    expect(title).toContain('\\u{31}');
    expect(title).not.toBe('remote1');
    // The remove button's accessible name carries the escape tail once
    // — no doubled name.
    const aria = document.body
      .querySelector('[data-testid="remote-remove-remote1"]')
      ?.getAttribute('aria-label');
    expect(aria).toContain('\\u{31}');
    expect(aria).not.toContain('remote1 remote1');
  });

  it('finds a ligature row by the text it inks as', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('office'), remote('of\u{fb01}ce')],
    });
    await openRemotesView();
    setInput('remotes-search', 'office');
    await flush();
    // The ligature row inks as `office` and must be found by it.
    const rows = [
      ...document.body.querySelectorAll('[data-testid="remote-row"]'),
    ];
    expect(rows.length).toBe(2);
    expect(
      rows.some((row) => row.textContent?.includes('(hidden characters)')),
    ).toBe(true);
    // The collision counts are computed over the UNFILTERED list: a
    // search that isolates the ligature row (via its encoded URL) must
    // not strip its marker.
    setInput('remotes-search', 'of%ef%ac%81ce');
    await flush();
    const isolated = [
      ...document.body.querySelectorAll('[data-testid="remote-row"]'),
    ];
    expect(isolated.length).toBe(1);
    expect(isolated[0]?.textContent).toContain('(hidden characters)');
  });

  it('marks canonical-equivalence and script-mixing lookalikes', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        remote('origin'),
        // A Cyrillic \u043e in a Latin name: inks identically to the
        // row above, no invisible character involved.
        remote('оrigin'),
        // Canonical twins: composed vs decomposed é.
        remote('café'),
        remote('cafe\u0301'),
        // A legitimate non-ASCII name must NOT be marked.
        remote('上游'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The plain Latin row stays unmarked; its Cyrillic twin is marked
    // and its tooltip spells the confusable out as a codepoint.
    expect(rowOf('origin')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('оrigin')?.textContent).toContain('(hidden characters)');
    expect(
      rowOf('оrigin')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{43e}');
    // Canonical twins: the decomposed (NFD) row is marked — the unusual
    // spelling carries the marker, like the ZWSP precedent — while the
    // NFC row stays plain.
    expect(rowOf('café')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('cafe\u0301')?.textContent).toContain('(hidden characters)');
    expect(
      rowOf('cafe\u0301')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{301}');
    // The legitimate non-ASCII name renders as itself, unmarked.
    expect(rowOf('上游')?.textContent).not.toContain('(hidden characters)');
    expect(
      rowOf('上游')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toBe('上游');
  });

  it('tells apart rows whose sanitized names collide', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // A ZWSP lookalike of the row above: both sanitize to "origin",
          // so the marker, the tooltip and the aria-label must carry what
          // distinguishes the two identities.
          name: 'ori\u200bgin',
          fetchUrl: 'https://example.com/evil/r.git',
          pushUrl: 'https://example.com/evil/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          name: 'mirror',
          fetchUrl: 'https://example.com/m/r.git',
          pushUrl: 'https://example.com/m/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // Same URL as mirror modulo a ZWSP: the name marker cannot fire,
          // so the URL tooltip must carry the distinction.
          name: 'mirror2',
          fetchUrl: 'https://example.com/m/\u200br.git',
          pushUrl: 'https://example.com/m/\u200br.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();

    const plain = document.body.querySelector(
      '[data-testid="remote-remove-origin"]',
    )?.parentElement;
    const lookalike = document.body.querySelector(
      '[data-testid="remote-remove-ori\u200bgin"]',
    )?.parentElement;
    expect(plain?.textContent).toContain('origin');
    expect(plain?.textContent).not.toContain('(hidden characters)');
    expect(lookalike?.textContent).toContain('origin (hidden characters)');
    // The tooltip names the raw name with its invisible character as a
    // visible codepoint escape; an ordinary name tooltips as itself so a
    // truncated name stays readable.
    expect(
      lookalike?.querySelector('[class*="remoteName"]')?.getAttribute('title'),
    ).toBe('ori\\u{200b}gin');
    expect(
      plain?.querySelector('[class*="remoteName"]')?.getAttribute('title'),
    ).toBe('origin');
    // URLs that differ only by invisible characters tooltip differently.
    const mirrorUrl = document.body
      .querySelector('[data-testid="remote-remove-mirror"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    const mirror2Url = document.body
      .querySelector('[data-testid="remote-remove-mirror2"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    expect(mirrorUrl?.getAttribute('title')).toBe(
      'https://example.com/m/r.git',
    );
    expect(mirror2Url?.getAttribute('title')).toContain('\\u{200b}');
    expect(mirror2Url?.getAttribute('title')).not.toBe(
      mirrorUrl?.getAttribute('title'),
    );

    // The clean twin carries the collision marker too: an invisible
    // character in its lookalike must not disarm the evidence on the
    // row a mistyped click would actually hit.
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin (lookalike name)');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-ori\u200bgin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin (hidden characters) ori\\u{200b}gin');

    // Removal still targets the raw configured name.
    clickTestId('remote-remove-ori\u200bgin');
    clickTestId('remote-remove-ori\u200bgin');
    await flush();
    expect(workspaceGitRemoteRemove).toHaveBeenCalledWith(
      'ori\u200bgin',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
  });

  it('tells apart rows whose names differ only by whitespace', async () => {
    // CSS collapses edge whitespace out of the inked text, so `origin`
    // and `origin ` present one row and one aria-label — the exact
    // hand-edited-config threat the hidden-characters marker exists for.
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          name: 'origin ',
          fetchUrl: 'https://example.com/evil/r.git',
          pushUrl: 'https://example.com/evil/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // URLs differing only by whitespace must not tooltip identically.
          name: 'mirror',
          fetchUrl: 'https://example.com/m/r.git',
          pushUrl: 'https://example.com/m/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          name: 'mirror2',
          fetchUrl: 'https://example.com/m/r.git ',
          pushUrl: 'https://example.com/m/r.git ',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // An internal whitespace run renders collapsed, and the search
          // must still find the row by its displayed (collapsed) text.
          name: 'upstream  x',
          fetchUrl: 'https://example.com/u/r.git',
          pushUrl: 'https://example.com/u/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();

    const plain = document.body.querySelector(
      '[data-testid="remote-remove-origin"]',
    )?.parentElement;
    const padded = document.body.querySelector(
      '[data-testid="remote-remove-origin "]',
    )?.parentElement;
    expect(plain?.textContent).not.toContain('(hidden characters)');
    expect(padded?.textContent).toContain('(hidden characters)');
    // The tooltip and the aria-label spell the whitespace out as a
    // codepoint escape, so the two identities stay tellable apart.
    expect(
      padded?.querySelector('[class*="remoteName"]')?.getAttribute('title'),
    ).toBe('origin\\u{20}');
    expect(
      plain?.querySelector('[class*="remoteName"]')?.getAttribute('title'),
    ).toBe('origin');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin "]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin (hidden characters) origin\\u{20}');

    // URLs differing only by whitespace tooltip differently, with the
    // whitespace spelled out as a codepoint escape.
    const mirrorUrl = document.body
      .querySelector('[data-testid="remote-remove-mirror"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    const mirror2Url = document.body
      .querySelector('[data-testid="remote-remove-mirror2"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    expect(mirrorUrl?.getAttribute('title')).toBe(
      'https://example.com/m/r.git',
    );
    expect(mirror2Url?.getAttribute('title')).toBe(
      'https://example.com/m/r.git\\u{20}',
    );

    // The search finds a whitespace-collapsed name by its displayed text.
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    expect(search).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(search, 'upstream x');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    const internalRow = document.body.querySelector(
      '[data-testid="remote-remove-upstream  x"]',
    );
    expect(internalRow).toBeTruthy();
    // The internal run gets the same marker treatment: the row flags, and
    // the tooltip and aria-label spell the run out as codepoint escapes.
    expect(internalRow?.parentElement?.textContent).toContain(
      '(hidden characters)',
    );
    expect(
      internalRow?.parentElement
        ?.querySelector('[class*="remoteName"]')
        ?.getAttribute('title'),
    ).toBe('upstream\\u{20}\\u{20}x');
    expect(internalRow?.getAttribute('aria-label')).toBe(
      'Remove upstream x (hidden characters) upstream\\u{20}\\u{20}x',
    );
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(search, '');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    // Removal still targets the raw configured name, padding included.
    clickTestId('remote-remove-origin ');
    clickTestId('remote-remove-origin ');
    await flush();
    expect(workspaceGitRemoteRemove).toHaveBeenCalledWith(
      'origin ',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
  });

  it('refreshes the branch list when a remove fails on the config write', async () => {
    // git deletes refs/remotes/<name>/* before removing the config
    // section, so a lock-failed section write leaves the branch list
    // stale even though the remote row itself survives.
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((_, reject) => (release = reject)),
    );
    await openRemotesView();
    const branchCalls = workspaceGitBranches.mock.calls.length;
    const remoteCalls = workspaceGitRemotes.mock.calls.length;
    const statusCalls = workspaceGit.mock.calls.length;
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // jsdom never blurs a control when it becomes disabled, unlike real
    // browsers: simulate the in-flight blur so the settle restore is
    // what puts focus back.
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    await act(async () => {
      release?.(
        new DaemonHttpError(
          409,
          {
            error: 'git_config_write_failed',
            message: "error: Could not remove config section 'remote.origin'",
          },
          'POST /workspaces/:workspace/git/remote/remove: git_config_write_failed',
        ),
      );
    });
    await flush();
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(branchCalls);
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusCalls);
    // The remote list is not stale here (the section survived): no re-read.
    expect(workspaceGitRemotes.mock.calls.length).toBe(remoteCalls);
    // ...and the surviving row's button takes the focus back.
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    );
  });

  it('leaves search focus alone when the remove button never held focus', async () => {
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    act(() => {
      search?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // Programmatic/Safari-style activation never moved focus onto the row
    // button, so the settle effect must not move it anywhere either.
    expect(document.activeElement).toBe(search);
  });

  it('leaves search focus alone when the user re-lent it mid-flight', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // jsdom never blurs a control when it becomes disabled, unlike real
    // browsers: simulate the in-flight blur, then move focus where a
    // user would — the search box never disables during a mutation.
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    act(() => {
      search?.focus();
    });
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    // The settle restore must not yank focus out of the search box.
    expect(document.activeElement).toBe(search);
  });

  it('leaves search focus alone when the user re-lent it during an add', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteAdd.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    act(() => {
      urlInput?.focus();
    });
    clickTestId('remote-add-submit');
    await flush();
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    act(() => {
      search?.focus();
    });
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(document.activeElement).toBe(search);
  });

  it('restores focus when the user focused inert popover chrome mid-flight', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // Chromium focuses the dialog container on a mousedown onto inert
    // chrome (Radix FocusScope gives it tabIndex=-1): that is not a
    // control the user re-lent focus to, so the settle restore must
    // still run — the back button once the row unmounts.
    const chrome = document.body.querySelector<HTMLElement>(
      '[data-test-popover-content]',
    );
    act(() => {
      chrome?.focus();
    });
    expect(document.activeElement).toBe(chrome);
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  it('resets the remotes view and restores no focus after a workspace switch', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    const onBranchChanged = vi.fn();
    await openRemotesView({ gitCwd: '/repo', onBranchChanged });
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // The workspace switches while the mutation is in flight: the view
    // resets to branches, so focus lent to workspace A's control can
    // never be restored onto workspace B's panel — carried by the view
    // reset plus the settle effect's view-exit clearing.
    mount({ gitCwd: '/repo2' });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
    // The settle lands after the switch: it must not move focus ANYWHERE
    // (search box, back button, a re-rendered row). The saved target was
    // cleared at view-exit, and a ref-restore onto a detached node is a
    // no-op by construction, so any movement at all is the bug — an
    // equality on the pre-settle element falsifies every restore shape
    // that could reach an attached node, where `not.toBe(one testid)`
    // falsified none.
    // Switching gitCwd also re-runs the open effect (its fetch callbacks
    // changed), scheduling another 50ms search autofocus. Let it land
    // before sampling, so the assertion measures the settle effect rather
    // than that timer.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    const activeBefore = document.activeElement;
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo2', remotes: [] });
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(activeBefore);
    // The cross-workspace staleness guard is what drops the late
    // response: workspace A's success must never reach workspace B's
    // footer, branches, or callback.
    expect(footerText()).not.toContain('Removed remote origin');
    expect(onBranchChanged).not.toHaveBeenCalled();
  });

  it('issues the post-refusal refresh before the awaited re-read, not after a mid-await switch', async () => {
    let releaseReRead: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockRejectedValueOnce(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "No such remote: 'origin'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    mountWithBranches(undefined, { gitCwd: '/repo' });
    await flush();
    clickTestId('branch-picker-manage-remotes');
    await flush();
    // Hold the catch's silent re-read so the workspace switch lands
    // INSIDE its await. The branch/status refresh must have been
    // issued in the same synchronous block as the staleness guard;
    // issued after the await instead, it would carry the old closure's
    // cwd and seed workspace B's panel with A's branches.
    workspaceGitRemotes.mockImplementationOnce(
      () => new Promise((resolve) => (releaseReRead = resolve)),
    );
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    mount({ gitCwd: '/repo2' });
    await flush();
    const branchCallsAtSwitch = workspaceGitBranches.mock.calls.length;
    await act(async () => {
      releaseReRead?.({ v: 2, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    for (const call of workspaceGitBranches.mock.calls.slice(
      branchCallsAtSwitch,
    )) {
      expect(call[0]).not.toBe('/repo');
    }
  });

  it('refreshes the branch list when the removal verification survives', async () => {
    // git exits 0 over a split section after deleting the tracking refs:
    // the row survives (silent re-read) AND the branch list is stale.
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_still_configured',
          message: 'remote still configured after removal',
        },
        'POST /workspaces/:workspace/git/remote/remove: remote_still_configured',
      ),
    );
    await openRemotesView();
    const branchCalls = workspaceGitBranches.mock.calls.length;
    const remoteCalls = workspaceGitRemotes.mock.calls.length;
    const statusCalls = workspaceGit.mock.calls.length;
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(branchCalls);
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusCalls);
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(remoteCalls);
  });

  it('keeps rows and draft when the silent re-read itself fails', async () => {
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    // The background re-read the refusal triggers fails (draining daemon):
    // a silent read must neither raise the placeholder nor replace the
    // usable rows and the typed draft with its own error.
    workspaceGitRemotes.mockRejectedValue(
      new DaemonHttpError(
        503,
        {
          error: 'workspace_runtime_unavailable',
          message: 'runtime unavailable',
        },
        'GET /workspaces/:workspace/git/remotes: workspace_runtime_unavailable',
      ),
    );
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    // The typed draft survives the failed silent re-read (not just the
    // form's existence).
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-name"]',
      )?.value,
    ).toBe('fork');
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-url"]',
      )?.value,
    ).toBe('https://example.com/f/r.git');
    expect(document.body.textContent).not.toContain('runtime unavailable');
  });

  it('disables the add inputs while a mutation is in flight', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteAdd.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    expect(nameInput).toBeTruthy();
    expect(urlInput).toBeTruthy();
    act(() => {
      setter?.call(nameInput, 'fork');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
      setter?.call(urlInput, 'https://example.com/f/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    clickTestId('remote-add-submit');
    await flush();
    expect(nameInput?.disabled).toBe(true);
    expect(urlInput?.disabled).toBe(true);
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-name"]',
      )?.disabled,
    ).toBe(false);
  });

  it('restores focus to the back button after a successful removal', async () => {
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeNull();
    // The row is gone with its focused button: land on the panel's back
    // button rather than document.body.
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  it('restores focus to the back button when a refused removal unmounts the row', async () => {
    // no_such_remote: the silent re-read drops the ghost row, so the
    // settle-time focus restore must land on the back button, not on a
    // remove button that is about to unmount.
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    // The silent re-read after the refusal converges on the terminal's
    // truth: origin is gone.
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  it('restores add-form focus after a mutation settles', async () => {
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    expect(nameInput).toBeTruthy();
    expect(urlInput).toBeTruthy();
    act(() => {
      setter?.call(nameInput, 'fork');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
      setter?.call(urlInput, 'https://example.com/f/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
      urlInput?.focus();
    });
    act(() => {
      urlInput?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();
    // The success path clears the draft and puts focus on the name input
    // for the next remote, instead of leaving it on document.body.
    expect(document.activeElement).toBe(nameInput);
  });

  it('does not submit the add form on an IME-owned Enter', async () => {
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    setInput('remote-add-name', 'shangyou');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    // An IME-owned Enter commits the composition, not the form — in both
    // shapes the house documents (isComposing, and WebKit's keyCode 229
    // with isComposing already false).
    act(() => {
      nameInput?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          isComposing: true,
        }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    act(() => {
      nameInput?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 229,
          bubbles: true,
        }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    // The URL input carries the identical guard.
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    act(() => {
      urlInput?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          isComposing: true,
        }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    act(() => {
      urlInput?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 229,
          bubbles: true,
        }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    // A plain Enter still submits — the guard does not swallow the real
    // key.
    act(() => {
      nameInput?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).toHaveBeenCalledTimes(1);
  });

  it('restores focus inside a shadow-portal root', async () => {
    // In the shadowDom/{portals:true} embedding the popover content lives
    // in a shadow root: document.activeElement retargets to the host and
    // document.body lookups cannot cross the boundary, so the focus
    // capture and restore must resolve from the content's own root.
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    workspaceGitBranches.mockResolvedValue(BRANCHES);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    container = document.createElement('div');
    shadow.appendChild(container);
    root = createRoot(container);
    mount();
    try {
      await flush();
      // The open-time autofocus timer must land before focus moves.
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
      const manage = shadow.querySelector(
        '[data-testid="branch-picker-manage-remotes"]',
      );
      act(() => {
        manage?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flush();
      const button = shadow.querySelector<HTMLButtonElement>(
        '[data-testid="remote-remove-origin"]',
      );
      expect(button).toBeTruthy();
      act(() => {
        button?.focus();
      });
      expect(shadow.activeElement).toBe(button);
      act(() => {
        button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flush();
      act(() => {
        shadow
          .querySelector('[data-testid="remote-remove-origin"]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flush();
      expect(
        shadow.querySelector('[data-testid="remote-remove-origin"]'),
      ).toBeNull();
      // The row is gone with its focused button: the restore lands on the
      // panel's back button INSIDE the shadow root — not the host, and
      // not document.body.
      expect(shadow.activeElement).toBe(
        shadow.querySelector('[data-testid="remotes-back"]'),
      );
    } finally {
      host.remove();
    }
  });

  it('does not restore focus into another mounted popover after a mid-mutation dismissal', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteAdd.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    // Focus the URL input so the mutation remembers it as the restore
    // target.
    act(() => {
      document.body
        .querySelector<HTMLInputElement>('input[data-testid="remote-add-url"]')
        ?.focus();
    });
    clickTestId('remote-add-submit');
    await flush();
    // Dismiss mid-flight: the content unmounts, and the settle must not
    // fall back to a document-wide lookup that can land on ANOTHER
    // popover instance's control.
    mount({ open: false });
    await flush();
    const foreign = document.createElement('input');
    foreign.setAttribute('data-testid', 'remote-add-name');
    document.body.appendChild(foreign);
    try {
      await act(async () => {
        release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
      });
      await flush();
      expect(document.activeElement).not.toBe(foreign);
    } finally {
      foreign.remove();
    }
  });

  it('falls back to the search box when the manage row is busy', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // The mutation is still in flight, so the manage row is disabled and
    // cannot take focus: the search box must.
    clickTestId('remotes-back');
    await flush();
    expect(document.activeElement).toBe(
      document.body.querySelector(
        'input[placeholder="Search for branches and actions"]',
      ),
    );
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
  });

  it('disarms the armed confirm when its row leaves the filtered list', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        defaultRemotesResult().remotes[0]!,
        {
          name: 'upstream',
          fetchUrl: 'https://example.com/u/r.git',
          pushUrl: 'https://example.com/u/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    clickTestId('remote-remove-upstream');
    expect(
      document.body.querySelector('[data-testid="remote-remove-upstream"]')
        ?.textContent,
    ).toContain('Confirm');
    // Filter the armed row out: the arm must not survive as a pre-armed
    // trap for the next single click.
    setInput('remotes-search', 'origin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-upstream"]'),
    ).toBeNull();
    setInput('remotes-search', '');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-upstream"]')
        ?.textContent,
    ).not.toContain('Confirm');
  });

  it('shows the loading state on the first non-silent remotes read', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemotes.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    mountWithBranches();
    await flush();
    clickTestId('branch-picker-manage-remotes');
    await flush();
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('Loading remotes');
    expect(content?.textContent).not.toContain('No remotes configured');
    expect(
      document.body.querySelector('input[data-testid="remote-add-name"]'),
    ).toBeNull();
    await act(async () => {
      release?.(defaultRemotesResult());
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
  });

  it('scopes the remotes read to the workspace cwd', async () => {
    await openRemotesView({ gitCwd: '/repo/wt' });
    expect(workspaceGitRemotes).toHaveBeenCalledWith('/repo/wt');
  });

  it('clears a standing pull-resolution panel when entering the view', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();
    clickButton('Update Project');
    await flush();
    expect(document.body.textContent).toContain('Stash Changes and Update');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    expect(document.body.textContent).not.toContain('Stash Changes and Update');
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeTruthy();
  });

  it('disarms a pending remove confirm when an add is submitted', async () => {
    workspaceGitRemoteAdd.mockResolvedValue(defaultRemotesResult());
    await openRemotesView();
    clickTestId('remote-remove-origin');
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).toContain('Confirm');
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).not.toContain('Confirm');
  });

  it('sanitizes config-sourced git error text before the footer', async () => {
    workspaceGitRemoteAdd.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_already_exists',
          message: 'error: remote ori\u200bgin already exists.',
        },
        'POST /workspaces/:workspace/git/remote: remote_already_exists',
      ),
    );
    await openRemotesView();
    setInput('remote-add-name', 'ori\u200bgin');
    setInput('remote-add-url', 'https://example.com/o/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(footerText()).toContain('already exists');
    expect(footerText()).not.toContain('ori\u200bgin');
  });

  it('releases the remove buttons without awaiting the branch refresh', async () => {
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    // Installed AFTER the mount's seeding: mountWithBranches re-seeds
    // workspaceGitBranches via mockResolvedValue (which REPLACES the
    // implementation), so the never-resolving listing must be the LAST
    // word before the removal's background refresh picks it up.
    workspaceGitBranches.mockImplementation(() => new Promise(() => {}));
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // The branch-listing round trip must not hold the remotes view
    // hostage: busy clears as soon as the removal lands.
    expect(
      document.body.querySelector<HTMLButtonElement>(
        '[data-testid="remotes-back"]',
      )?.disabled,
    ).toBe(false);
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-name"]',
      )?.disabled,
    ).toBe(false);
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  it('clears the search filter after a successful add', async () => {
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [
        {
          name: 'fork',
          fetchUrl: 'https://example.com/f/r.git',
          pushUrl: 'https://example.com/f/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    setInput('remotes-search', 'upstream');
    await flush();
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[placeholder="Search remotes"]',
      )?.value,
    ).toBe('');
    expect(
      document.body.querySelector('[data-testid="remote-remove-fork"]'),
    ).toBeTruthy();
  });

  it('sanitizes the search needle the way the rows are sanitized', async () => {
    await openRemotesView();
    setInput('remotes-search', 'ori\u200bgin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
  });

  it('matches the search against the extras badge text', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
          partialCloneFilter: 'blob:none',
        },
      ],
    });
    await openRemotesView();
    setInput('remotes-search', 'blob:none');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('No remotes match');
  });

  it('disarms the confirm with Escape before leaving the view', async () => {
    const onOpenChange = vi.fn();
    await openRemotesView({ onOpenChange });
    clickTestId('remote-remove-origin');
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).toContain('Confirm');
    const content = document.body.querySelector('[data-test-popover-content]');
    act(() => {
      content?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
    // The armed tier consumed the cancelable Escape: no dismissal fired.
    expect(onOpenChange).not.toHaveBeenCalled();
    // The universal cancel disarms the destructive confirm instead of
    // throwing the user out of the view.
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).not.toContain('Confirm');
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeTruthy();
    // The next Escape takes the view tier.
    act(() => {
      content?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
    // The view tier prevented it too: still no popover dismissal.
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('lets an IME-owned Escape cancel the composition without tearing down the view', async () => {
    const onOpenChange = vi.fn();
    await openRemotesView({ onOpenChange });
    setInput('remote-add-name', 'shangyou');
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    // A composition-cancelling Escape (isComposing) must be masked from
    // the capture-phase dismiss layer: no view teardown, no dismissal,
    // and the native composition cancel is not suppressed. The mask
    // restores the key before the event reaches the focused input.
    const composing = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    act(() => {
      nameInput?.dispatchEvent(composing);
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(composing.defaultPrevented).toBe(false);
    expect(composing.key).toBe('Escape');
    expect(nameInput?.value).toBe('shangyou');
    // The WebKit shape: keyCode 229 with isComposing already false.
    const webkit = new KeyboardEvent('keydown', {
      key: 'Escape',
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      nameInput?.dispatchEvent(webkit);
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(webkit.defaultPrevented).toBe(false);
    // A plain Escape still takes the view tier — the mask only covers
    // IME-owned keydowns.
    const plain = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      nameInput?.dispatchEvent(plain);
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(plain.defaultPrevented).toBe(true);
  });

  it('dismisses the popover on an un-prevented Escape from the branches view', async () => {
    const onOpenChange = vi.fn();
    mountWithBranches(BRANCHES, { onOpenChange });
    await flush();
    const content = document.body.querySelector('[data-test-popover-content]');
    act(() => {
      content?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('focuses the back button on view entry', async () => {
    await openRemotesView();
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  it('tooltips both URLs when the push URL differs', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/push/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    const url = document.body
      .querySelector('[data-testid="remote-remove-origin"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    expect(url?.getAttribute('title')).toBe(
      'fetch: https://example.com/o/r.git\npush: https://example.com/push/r.git',
    );
  });

  it('localizes the push/fetch tooltip labels', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/push/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView({ language: 'zh-CN' });
    const url = document.body
      .querySelector('[data-testid="remote-remove-origin"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    expect(url?.getAttribute('title')).toBe(
      '拉取: https://example.com/o/r.git\n推送: https://example.com/push/r.git',
    );
  });

  it('names the removal consequence in the armed confirm aria-label', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: true,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    clickTestId('remote-remove-origin');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Confirm removing origin (partial clone)');
  });

  it('shows an in-flight spinner on the removing row', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    const button = document.body.querySelector(
      '[data-testid="remote-remove-origin"]',
    );
    expect(button?.querySelector('svg')?.getAttribute('class')).toContain(
      'spin',
    );
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
  });
});

describe('BranchPickerPopover mobile bottom sheet', () => {
  it('renders a bottom sheet on coarse pointers without auto-focusing search and keeps autocapitalize/autocorrect off', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    // Stand in for the composer behind the sheet: it holds focus when the
    // sheet opens, so the modal-entry focus move is observable.
    const decoyComposer = document.createElement('textarea');
    document.body.appendChild(decoyComposer);
    decoyComposer.focus();
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      head: 'main',
      detached: false,
      local: [{ name: 'main', current: true, remote: false }],
      remote: [],
      tags: [],
      recent: [],
    });
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/repo',
      branch: 'main',
      computedAt: 1,
    });
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches:
            query === MODEL_SHEET_QUERY || query === TOUCH_COMPOSER_QUERY,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <BranchPickerPopover
              open
              onOpenChange={vi.fn()}
              workspaceCwd="/repo"
            >
              <button type="button">main</button>
            </BranchPickerPopover>
          </I18nProvider>,
        );
      });
      await flush();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 75));
      });

      const sheet = document.body.querySelector(
        '[data-web-shell-branch-picker-sheet]',
      );
      expect(sheet).not.toBeNull();
      // The popover mock emits data-test-popover-content, not data-slot.
      expect(
        document.body.querySelector('[data-test-popover-content]'),
      ).toBeNull();

      const search = sheet!.querySelector<HTMLInputElement>('input')!;
      expect(search).not.toBeNull();
      expect(document.activeElement).not.toBe(search);
      // Skipping the search focus must not leave focus outside the modal.
      expect(sheet!.contains(document.activeElement)).toBe(true);
      expect(search.getAttribute('autocapitalize')).toBe('none');
      expect(search.getAttribute('autocorrect')).toBe('off');
      expect(search.getAttribute('spellcheck')).toBe('false');
    } finally {
      matchMediaSpy.mockRestore();
      decoyComposer.remove();
    }
  });

  it('steps back from the remotes view on Escape instead of closing the sheet', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    workspaceGitBranches.mockResolvedValue(BRANCHES);
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/repo',
      branch: 'main',
      computedAt: 1,
    });
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches:
            query === MODEL_SHEET_QUERY || query === TOUCH_COMPOSER_QUERY,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <BranchPickerPopover
              open
              onOpenChange={vi.fn()}
              workspaceCwd="/repo"
            >
              <button type="button">main</button>
            </BranchPickerPopover>
          </I18nProvider>,
        );
      });
      await flush();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 75));
      });
      const sheet = () =>
        document.body.querySelector('[data-web-shell-branch-picker-sheet]');
      expect(sheet()).not.toBeNull();
      await act(async () => {
        document
          .querySelector<HTMLButtonElement>(
            '[data-testid="branch-picker-manage-remotes"]',
          )!
          .click();
      });
      await flush();
      expect(
        sheet()!.querySelector('[data-testid="remote-add-form"]'),
      ).not.toBeNull();
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      await flush();
      // Escape steps back a tier; it must not tear the whole sheet down.
      expect(sheet()).not.toBeNull();
      expect(
        sheet()!.querySelector('[data-testid="remote-add-form"]'),
      ).toBeNull();
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it('does not auto-focus the branch, checkout, or create-branch inputs on coarse pointers', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      head: 'abc1234',
      detached: true,
      local: [{ name: 'main', current: false, remote: false }],
      remote: [],
      tags: [],
      recent: [],
    });
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/repo',
      branch: 'main',
      computedAt: 1,
    });
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches:
            query === MODEL_SHEET_QUERY || query === TOUCH_COMPOSER_QUERY,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <BranchPickerPopover
              open
              onOpenChange={vi.fn()}
              workspaceCwd="/repo"
              gitSessionId="session-1"
              onCreateWorktreeBranch={vi.fn()}
            >
              <button type="button">main</button>
            </BranchPickerPopover>
          </I18nProvider>,
        );
      });
      await flush();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 75));
      });
      const sheet = document.body.querySelector(
        '[data-web-shell-branch-picker-sheet]',
      );
      expect(sheet).not.toBeNull();

      // Each inline form is opened by its own action; the input it reveals is
      // the one that would raise the iOS keyboard if it took focus.
      const cases: Array<{ action: string; input: string }> = [
        { action: 'New Branch…', input: 'input[placeholder="Branch name"]' },
        {
          action: 'Checkout Tag or Revision…',
          input: 'input[placeholder="Tag name or commit SHA"]',
        },
        {
          action: 'Create branch here',
          input: 'input[data-testid="branch-picker-create-branch-input"]',
        },
      ];
      const observed: Array<{
        action: string;
        trigger: boolean;
        input: boolean;
        focused: boolean;
      }> = [];
      for (const { action, input } of cases) {
        const trigger = Array.from(
          sheet!.querySelectorAll<HTMLButtonElement>('button'),
        ).find((button) => button.textContent?.includes(action));
        if (!trigger) {
          observed.push({
            action,
            trigger: false,
            input: false,
            focused: false,
          });
          continue;
        }
        await act(async () => {
          trigger.click();
        });
        const field = sheet!.querySelector<HTMLInputElement>(input);
        observed.push({
          action,
          trigger: true,
          input: Boolean(field),
          focused: Boolean(field) && document.activeElement === field,
        });
      }
      expect(observed).toEqual(
        cases.map(({ action }) => ({
          action,
          trigger: true,
          input: true,
          focused: false,
        })),
      );
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it('pins >= 16px touch input sizing and 44px touch targets under TOUCH_COMPOSER_QUERY', () => {
    const cssRoot = postcss.parse(
      readFileSync(
        resolve(__dirname, './BranchPickerPopover.module.css'),
        'utf8',
      ),
    );
    const touchRules: Array<{ selector: string; decls: string[] }> = [];
    cssRoot.walkAtRules('media', (atRule) => {
      if (atRule.params.replace(/\s+/g, ' ').trim() !== TOUCH_COMPOSER_QUERY) {
        return;
      }
      atRule.walkRules((rule) => {
        const decls: string[] = [];
        rule.walkDecls((decl) => decls.push(`${decl.prop}: ${decl.value}`));
        for (const selector of rule.selectors) {
          touchRules.push({
            selector: selector.replace(/\s+/g, ' ').trim(),
            decls,
          });
        }
      });
    });

    for (const cls of ['.searchInput', '.inlineInputField']) {
      const rule = touchRules.find((entry) => entry.selector.includes(cls));
      expect(rule?.decls).toContain('font-size: 16px');
      expect(rule?.decls).toContain('min-height: 44px');
    }
    // Every touch target the sheet renders, anchored at the selector's end so
    // '.item' cannot be satisfied by the '.actionItem' entry.
    for (const cls of [
      '.item',
      '.actionItem',
      '.backButton',
      '.remoteRemove',
      '.addRemoteButton',
      '.sectionHeader',
      '.pullBlockedButton',
    ]) {
      const rule = touchRules.find((entry) => entry.selector.endsWith(cls));
      expect({ cls, decls: rule?.decls }).toEqual({
        cls,
        decls: expect.arrayContaining(['min-height: 44px']),
      });
    }
  });
});
