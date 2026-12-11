/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonGitBranchesResult,
  DaemonGitRemotesResult,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';

// The real popover shell is Radix, whose focus/scroll-lock effects never
// settle under `act` in jsdom. Render the trigger and content inline instead
// so the action wiring can be exercised directly.
vi.mock('../components/ui/popover', async () => {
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
const { BranchPickerPopover } = await import(
  '../components/BranchPickerPopover'
);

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

let container: HTMLDivElement | undefined;
let root: Root;

function setupRoot(parent: HTMLElement | ShadowRoot = document.body): void {
  container = document.createElement('div');
  parent.appendChild(container);
  root = createRoot(container);
}

function unmount(): void {
  if (!container) return;
  act(() => root.unmount());
  container.remove();
  container = undefined;
}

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

afterEach(() => {
  unmount();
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
  setupRoot();
  mount(overrides);
}

export {
  BRANCHES,
  clickButton,
  defaultRemotesResult,
  dirtyTreeError,
  flush,
  footerText,
  mount,
  mountWithBranches,
  setupRoot,
  unmount,
  workspaceGit,
  workspaceGitBranches,
  workspaceGitCheckout,
  workspaceGitCreateBranch,
  workspaceGitPull,
  workspaceGitPush,
  workspaceGitRemoteAdd,
  workspaceGitRemoteRemove,
  workspaceGitRemotes,
};
