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

const { I18nProvider } = await import('../i18n');
const { BranchPickerPopover } = await import('./BranchPickerPopover');

// A branch with an upstream it is behind on, so the Update Project row is
// enabled (the action hints disable it without an upstream).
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

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function mount(): void {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <BranchPickerPopover open onOpenChange={vi.fn()} workspaceCwd="/repo">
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

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  root = undefined as unknown as Root;
  container = undefined as unknown as HTMLDivElement;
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
// first test in the file would otherwise face a bare `vi.fn()` resolving
// undefined.
workspaceGitRemotes.mockResolvedValue(defaultRemotesResult());
workspaceGitCheckout.mockResolvedValue({ branch: 'main', detached: false });

function mountWithBranches(
  branchesResult: DaemonGitBranchesResult = BRANCHES,
): void {
  workspaceGitBranches.mockResolvedValue(branchesResult);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mount();
}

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

async function openRemotesView(): Promise<void> {
  mountWithBranches(BRANCHES);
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

describe('BranchPickerPopover pointer-aware focus', () => {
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
      const onOpenChange = vi.fn();
      act(() => {
        root.render(
          <I18nProvider language="en">
            <BranchPickerPopover
              open
              onOpenChange={onOpenChange}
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
        document.body.querySelector<HTMLElement>(
          '[data-web-shell-branch-picker-sheet]',
        );
      expect(sheet()).not.toBeNull();
      expect(sheet()!.style.touchAction).toBe('pan-y');
      // Sheet and overlay must stack above WorkspaceDetailsTooltip's popover z-index.
      expect(sheet()!.className).toContain(
        'z-[calc(var(--web-shell-popover-z-index,1000)+2)]',
      );
      const overlay = document.body.querySelector<HTMLElement>(
        '[data-slot="drawer-overlay"]',
      );
      expect(overlay?.className).toContain(
        'z-[calc(var(--web-shell-popover-z-index,1000)+2)]',
      );
      // In-sheet Done footer sits outside the scrollable sheet body and dismisses.
      const doneBtn = document.body.querySelector<HTMLButtonElement>(
        '[data-web-shell-branch-picker-sheet-done]',
      );
      expect(doneBtn).not.toBeNull();
      expect(doneBtn!.closest('[data-vaul-no-drag]')).toBeNull();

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

      // Pressing Enter in the URL field while name is blank must advance focus
      // to the name input instead of dead-ending.
      setInput('remote-add-url', 'https://example.com/o/new.git');
      const urlInput = sheet()!.querySelector<HTMLInputElement>(
        '[data-testid="remote-add-url"]',
      )!;
      const nameInput = sheet()!.querySelector<HTMLInputElement>(
        '[data-testid="remote-add-name"]',
      )!;
      await act(async () => {
        urlInput.focus();
        urlInput.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(document.activeElement).toBe(nameInput);

      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        document.dispatchEvent(escape);
      });
      await flush();
      // Escape steps back a tier and cancels Radix dismissal rather than tearing
      // down the whole sheet.
      expect(escape.defaultPrevented).toBe(true);
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(sheet()).not.toBeNull();
      expect(
        sheet()!.querySelector('[data-testid="remote-add-form"]'),
      ).toBeNull();

      await act(async () => {
        doneBtn!.click();
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it('keeps focus on the auto-focused search input in a narrow fine-pointer window', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    workspaceGitBranches.mockResolvedValue(BRANCHES);
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query === MODEL_SHEET_QUERY,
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
      const sheet = document.body.querySelector<HTMLElement>(
        '[data-web-shell-branch-picker-sheet]',
      );
      expect(sheet).not.toBeNull();
      const search = sheet!.querySelector<HTMLInputElement>('input');
      expect(search).not.toBeNull();
      expect(document.activeElement).toBe(search);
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
      const fontSizeDecl = rule?.decls.find((decl) =>
        decl.startsWith('font-size:'),
      );
      expect(fontSizeDecl).toBeDefined();
      const normalizedFontSize = fontSizeDecl!
        .replace(/\s*\(\s*/g, '(')
        .replace(/\s*\)\s*/g, ')')
        .replace(/\s*,\s*/g, ', ')
        .replace(/\s+/g, ' ')
        .trim();
      expect(normalizedFontSize).toBe(
        'font-size: max(16px, var(--web-shell-text-lg, calc(16px * var(--web-shell-font-scale, 1))))',
      );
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
    const listRule = touchRules.find((entry) =>
      entry.selector.endsWith('.list'),
    );
    expect(listRule?.decls).toContain('scroll-padding-block: 56px 56px');
  });
});
