// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonGitBranchesResult } from '@qwen-code/sdk/daemon';

vi.mock('./ui/popover', async () => {
  const { createElement, createContext, forwardRef, useContext } = await import(
    'react'
  );
  const OpenContext = createContext<{ open: boolean }>({ open: true });
  const PopoverContent = forwardRef<HTMLDivElement, { children?: unknown }>(
    ({ children }, ref) => {
      const { open } = useContext(OpenContext);
      if (!open) return null;
      return createElement(
        'div',
        { 'data-test-popover-content': '', ref },
        children,
      );
    },
  );
  PopoverContent.displayName = 'PopoverContent';
  return {
    Popover: ({ children, open }: { children?: unknown; open?: boolean }) =>
      createElement(
        OpenContext.Provider,
        { value: { open: open ?? true } },
        children,
      ),
    PopoverTrigger: ({ children }: { children?: unknown }) =>
      createElement('div', null, children),
    PopoverContent,
  };
});

const { workspaceGitBranches, workspaceClient } = vi.hoisted(() => {
  const workspaceGitBranches = vi.fn();
  const workspaceClient = {
    workspaceByCwd: () => ({
      workspaceGitBranches,
      workspaceGit: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        available: true,
        branch: 'main',
      }),
      workspaceGitCheckout: vi.fn(),
      workspaceGitCreateBranch: vi.fn(),
      workspaceGitPush: vi.fn(),
      workspaceGitPull: vi.fn(),
      workspaceGitRemotes: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        available: true,
        remotes: [],
      }),
      workspaceGitRemoteAdd: vi.fn(),
      workspaceGitRemoteRemove: vi.fn(),
    }),
  };
  return { workspaceGitBranches, workspaceClient };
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

const BRANCHES: DaemonGitBranchesResult = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  local: [{ name: 'main', isHead: true }],
  remote: [],
  tags: [],
  recent: [],
  head: 'main',
  detached: false,
};

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.clearAllMocks();
});

describe('BranchPickerPopover Pull requests entry', () => {
  it('renders Pull requests when onOpenPrs is provided, invokes it, and closes the popover', async () => {
    workspaceGitBranches.mockResolvedValue(BRANCHES);
    const onOpenPrs = vi.fn();
    const onOpenChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <BranchPickerPopover
            open
            onOpenChange={onOpenChange}
            workspaceCwd="/repo"
            onOpenDiff={vi.fn()}
            onOpenLog={vi.fn()}
            onOpenPrs={onOpenPrs}
          >
            <button type="button">main</button>
          </BranchPickerPopover>
        </I18nProvider>,
      );
    });
    await flush();

    const prsButton = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-prs"]',
    );
    expect(prsButton).not.toBeNull();
    expect(prsButton?.textContent).toContain('Pull requests');

    await act(async () => {
      prsButton!.click();
    });
    expect(onOpenPrs).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('omits Pull requests when onOpenPrs is undefined', async () => {
    workspaceGitBranches.mockResolvedValue(BRANCHES);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <BranchPickerPopover
            open
            onOpenChange={vi.fn()}
            workspaceCwd="/repo"
            onOpenDiff={vi.fn()}
          >
            <button type="button">main</button>
          </BranchPickerPopover>
        </I18nProvider>,
      );
    });
    await flush();

    expect(
      document.body.querySelector('[data-testid="branch-picker-prs"]'),
    ).toBeNull();
  });

  it('keeps Pull requests visible while the search matches its label', async () => {
    workspaceGitBranches.mockResolvedValue(BRANCHES);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <BranchPickerPopover
            open
            onOpenChange={vi.fn()}
            workspaceCwd="/repo"
            onOpenDiff={vi.fn()}
            onOpenPrs={vi.fn()}
          >
            <button type="button">main</button>
          </BranchPickerPopover>
        </I18nProvider>,
      );
    });
    await flush();

    const search = document.body.querySelector(
      'input[type="text"], input:not([type])',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(search, 'pull');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(
      document.body.querySelector('[data-testid="branch-picker-prs"]'),
    ).not.toBeNull();
  });
});
