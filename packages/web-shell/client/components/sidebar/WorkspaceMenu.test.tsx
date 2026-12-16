// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WorkspaceDetailsTooltip } from './WorkspaceDetailsTooltip';
import {
  WorkspaceMenu,
  hasWorkspaceMenuActions,
  type WorkspaceMenuActions,
} from './WorkspaceMenu';
import { resolveWorkspaceManagementTargets } from './workspaceOverviewModel';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const workspace: DaemonWorkspaceCapability = {
  id: 'ws-api',
  cwd: '/tmp/qwen-api-service',
  primary: false,
  trusted: true,
  removable: true,
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

async function render(node: ReactNode): Promise<void> {
  await act(async () => {
    root.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

function click(element: HTMLElement): void {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

async function open(): Promise<HTMLElement[]> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Workspace actions"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => {
    click(trigger!);
    await Promise.resolve();
  });
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  );
}

function labels(items: HTMLElement[]): string[] {
  return items.map((item) => item.textContent ?? '');
}

describe('WorkspaceMenu', () => {
  it('renders nothing without actions', async () => {
    expect(hasWorkspaceMenuActions({})).toBe(false);
    await render(<WorkspaceMenu workspace={workspace} actions={{}} />);
    expect(container.innerHTML).toBe('');
  });

  it('forwards outside-dismissal hooks to the menu content', async () => {
    const onPointerDownOutside = vi.fn();
    const onCloseAutoFocus = vi.fn((event: Event) => event.preventDefault());
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn() }}
        onPointerDownOutside={onPointerDownOutside}
        onCloseAutoFocus={onCloseAutoFocus}
      />,
    );
    await open();
    // Radix registers its outside-press listener a macrotask after opening
    // (so the opening click cannot dismiss the menu); wait for it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await act(async () => {
      document.body.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      await Promise.resolve();
    });
    expect(onPointerDownOutside).toHaveBeenCalledTimes(1);
    // FocusScope dispatches the close-auto-focus event from a macrotask
    // after the content unmounts.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it('lists only the offered actions, in a fixed order', async () => {
    const actions: WorkspaceMenuActions = {
      copyPath: vi.fn(),
      remove: vi.fn(),
    };
    await render(<WorkspaceMenu workspace={workspace} actions={actions} />);
    const items = await open();
    expect(labels(items)).toEqual(['Copy path', 'Remove workspace']);
    expect(items[1]!.getAttribute('aria-label')).toBe(
      'Remove workspace: /tmp/qwen-api-service',
    );
    expect(document.body.querySelectorAll('[role="separator"]').length).toBe(1);
  });

  it('offers the local-open actions after Copy path and dispatches them', async () => {
    const openFolder = vi.fn();
    const openTerminal = vi.fn();
    const actions = {
      copyPath: vi.fn(),
      openFolder,
      openTerminal,
      newSession: vi.fn(),
    };
    await render(<WorkspaceMenu workspace={workspace} actions={actions} />);
    const items = await open();
    expect(labels(items)).toEqual([
      'Copy path',
      'Open folder',
      'Open terminal',
      'New session',
    ]);
    await act(async () => {
      click(items[1]!);
      await Promise.resolve();
    });
    expect(openFolder).toHaveBeenCalledTimes(1);
    // Selecting an item closes the menu; reopen for the next one.
    const reopened = await open();
    await act(async () => {
      click(reopened[2]!);
      await Promise.resolve();
    });
    expect(openTerminal).toHaveBeenCalledTimes(1);
  });

  it('opens group creation and closes the menu', async () => {
    const createGroup = vi.fn();
    await render(
      <WorkspaceMenu workspace={workspace} actions={{ createGroup }} />,
    );
    const items = await open();
    expect(labels(items)).toEqual(['Create group']);
    await act(async () => click(items[0]!));
    expect(createGroup).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it('shows the management group with live counts and dispatches its target', async () => {
    const openManagement = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ rename: vi.fn(), openManagement, reload: vi.fn() }}
        overview={{
          mcp: {
            initialized: true,
            configured: 4,
            connected: 3,
            failed: 1,
            disabled: 0,
          },
          skills: { initialized: true, total: 12, enabled: 12 },
          fetchedAt: 1,
        }}
      />,
    );
    const items = await open();
    expect(labels(items)).toEqual([
      'Rename…',
      'MCP3/4',
      'Skills12',
      'Extensions',
      'Channels',
      'Settings',
      'Reload runtime',
    ]);
    expect(document.body.textContent).toContain('Manage');
    // The count is part of the item's accessible name, like the chips: the
    // badge span carries no aria-hidden (the icon SVG legitimately does).
    expect(items[1]!.querySelector('span[aria-hidden]')).toBeNull();
    expect(items[1]!.textContent).toBe('MCP3/4');
    await act(async () => {
      click(items[2]!);
    });
    expect(openManagement).toHaveBeenCalledWith('skills');
  });

  it('invokes the selected action and reports open state changes', async () => {
    const rename = vi.fn();
    const onOpenChange = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ rename, newWorktreeSession: vi.fn() }}
        onOpenChange={onOpenChange}
      />,
    );
    const items = await open();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(labels(items)).toEqual(['Rename…', 'New worktree session']);
    await act(async () => {
      click(items[0]!);
    });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('signals close when unmounted while open', async () => {
    const onOpenChange = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn() }}
        onOpenChange={onOpenChange}
      />,
    );
    await open();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    await act(async () => {
      root.render(<I18nProvider language="en">{null}</I18nProvider>);
    });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('signals close when the renderer swaps to touch while open', async () => {
    const onOpenChange = vi.fn();
    const actions = { copyPath: vi.fn() };
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={actions}
        onOpenChange={onOpenChange}
      />,
    );
    await open();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    // The dropdown unmounts but WorkspaceMenu stays mounted, so the
    // empty-deps unmount cleanup never runs; the swap itself must emit the
    // close signal or the sidebar's menu-open state latches true.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceMenu
            workspace={workspace}
            actions={actions}
            onOpenChange={onOpenChange}
            touchFriendly
          />
        </I18nProvider>,
      );
    });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('renders the management section as one flat group', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn(), openManagement: vi.fn() }}
      />,
    );
    await open();
    expect(
      document.body.querySelectorAll('[role="group"] [role="group"]').length,
    ).toBe(0);
    expect(document.body.textContent).toContain('Manage');
  });

  it('keeps the full action set in its documented order', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{
          rename: vi.fn(),
          copyPath: vi.fn(),
          openFolder: vi.fn(),
          openTerminal: vi.fn(),
          newSession: vi.fn(),
          newWorktreeSession: vi.fn(),
          createGroup: vi.fn(),
          openManagement: vi.fn(),
          reload: vi.fn(),
          remove: vi.fn(),
        }}
      />,
    );
    const items = await open();
    expect(labels(items)).toEqual([
      'Rename…',
      'Copy path',
      'Open folder',
      'Open terminal',
      'New session',
      'New worktree session',
      'Create group',
      'MCP',
      'Skills',
      'Extensions',
      'Channels',
      'Settings',
      'Reload runtime',
      'Remove workspace',
    ]);
  });

  it('disables the trigger', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn() }}
        disabled
      />,
    );
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Workspace actions"]',
      )?.disabled,
    ).toBe(true);
  });

  it('offers Trust workspace when provided and disables it while pending', async () => {
    const trust = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={{ ...workspace, trusted: false }}
        actions={{ trust, remove: vi.fn() }}
      />,
    );
    const items = await open();
    expect(labels(items)).toEqual(['Trust workspace', 'Remove workspace']);

    await act(async () => {
      click(items[0]!);
    });
    expect(trust).toHaveBeenCalledTimes(1);

    await render(
      <WorkspaceMenu
        workspace={{ ...workspace, trusted: false }}
        actions={{ trust, trustPending: true, remove: vi.fn() }}
      />,
    );
    const pendingItems = await open();
    expect(labels(pendingItems)).toEqual(['Trusting…', 'Remove workspace']);
    expect(pendingItems[0]?.getAttribute('data-disabled')).not.toBeNull();
  });

  it('filters management entries by managementTargets and drops an empty group', async () => {
    const openManagement = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{
          openManagement,
          managementTargets: ['mcp', 'extensions', 'settings'],
        }}
      />,
    );
    const items = await open();
    expect(labels(items)).toEqual(['MCP', 'Extensions', 'Settings']);

    expect(
      hasWorkspaceMenuActions({
        openManagement,
        managementTargets: [],
      }),
    ).toBe(false);
  });

  it('renders a path and git branch summary header when summary and touchFriendly are provided', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ newSession: vi.fn(), copyPath: vi.fn() }}
        summary={{
          path: '/repo/demo',
          branch: 'feat/touch',
          gitSummary: '2 modified',
        }}
        touchFriendly
      />,
    );
    const items = await open();
    const summary = document.body.querySelector(
      '[data-web-shell-workspace-menu-summary]',
    );
    expect(summary).not.toBeNull();
    expect(summary?.textContent).toContain('/repo/demo');
    expect(summary?.textContent).toContain('feat/touch');
    const gitSummary = summary?.querySelector(
      '[data-web-shell-workspace-menu-git-summary]',
    );
    expect(gitSummary?.textContent).toBe('2 modified');
    expect(gitSummary?.getAttribute('title')).toBe('2 modified');
    expect(gitSummary?.classList.contains('ps-5')).toBe(true);
    expect(gitSummary?.classList.contains('pl-5')).toBe(false);
    expect(items.every((item) => item.className.includes('min-h-11'))).toBe(
      true,
    );
    const sheet = document.body.querySelector<HTMLElement>(
      '[data-web-shell-workspace-menu-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet?.hasAttribute('data-web-shell-session-action-sheet')).toBe(
      true,
    );
    expect(sheet?.style.touchAction).toBe('pan-y');
    const pathSpan = summary?.querySelector<HTMLElement>(
      'span[title="/repo/demo"]',
    );
    expect(pathSpan).not.toBeNull();
    expect(pathSpan?.className).toContain('truncate');
    expect(pathSpan?.className).not.toContain('break-all');
  });

  it('truncates long workspace paths without break-all on desktop and closes touch sheet cleanly on action or unmount', async () => {
    const rename = vi.fn();
    const onOpenChange = vi.fn();
    const longPath = '/home/shaojin.wensj/git/qwen-code';

    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ rename }}
        summary={{ path: longPath }}
      />,
    );
    await open();
    const desktopPath = document.body.querySelector<HTMLElement>(
      `[data-web-shell-workspace-menu-summary] span[title="${longPath}"]`,
    );
    expect(desktopPath).not.toBeNull();
    expect(desktopPath?.className).toContain('truncate');
    expect(desktopPath?.className).not.toContain('break-all');

    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ rename, copyPath: vi.fn(), remove: vi.fn() }}
        summary={{ path: longPath, branch: 'main' }}
        touchFriendly
        onOpenChange={onOpenChange}
      />,
    );
    const touchItems = await open();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    const renameBtn = touchItems.find((item) =>
      item.textContent?.includes('Rename…'),
    );
    expect(renameBtn).toBeDefined();
    await act(async () => {
      renameBtn!.click();
      await Promise.resolve();
    });
    expect(rename).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    // Reopen and unmount directly to verify dismissal guard cleanup.
    await open();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    await act(async () => {
      root.render(null);
      await Promise.resolve();
    });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('restores focus to the touch-sheet trigger after Escape without reopening details tooltip', async () => {
    await render(
      <WorkspaceDetailsTooltip label="api-service" cwd={workspace.cwd}>
        <div>
          <WorkspaceMenu
            workspace={workspace}
            actions={{ copyPath: vi.fn() }}
            contentStyle={{ zIndex: 99 }}
            touchFriendly
          />
        </div>
      </WorkspaceDetailsTooltip>,
    );
    await open();
    const sheet = document.querySelector<HTMLElement>(
      '[data-web-shell-workspace-menu-sheet]',
    );
    expect(sheet?.style.zIndex).toBe('99');
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace actions"]',
    )!;
    await act(async () => {
      sheet?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-web-shell-workspace-menu-sheet]'),
      ).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
    // Wait past WorkspaceDetailsTooltip's 300ms focus-open delay: restoring
    // focus from the dismissed sheet must not reopen the details popover.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    // Positive control: a normal subsequent keyboard focus still opens the
    // details popover after the 300ms delay.
    await act(async () => {
      trigger.blur();
      trigger.focus();
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(
      document.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
  });

  it('honors caller onCloseAutoFocus and does not steal focus after invoking a sheet action', async () => {
    const outsideTarget = document.createElement('input');
    document.body.appendChild(outsideTarget);
    const rename = vi.fn(() => {
      // Mimics a follow-up dialog focusing its own field after the close
      // state update commits; the closing sheet must not steal focus back.
      queueMicrotask(() => outsideTarget.focus());
    });
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ rename }}
        touchFriendly
      />,
    );
    await open();
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace actions"]',
    )!;
    const renameBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((btn) => btn.textContent?.includes('Rename'));
    expect(renameBtn).toBeDefined();
    await act(async () => {
      renameBtn!.click();
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-web-shell-workspace-menu-sheet]'),
      ).toBeNull();
    });
    expect(document.activeElement).not.toBe(trigger);
    outsideTarget.remove();

    const preventCloseFocus = vi.fn((event: Event) => event.preventDefault());
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn() }}
        onCloseAutoFocus={preventCloseFocus}
        touchFriendly
      />,
    );
    await open();
    const suppressedTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace actions"]',
    )!;
    await act(async () => {
      document
        .querySelector<HTMLElement>('[data-web-shell-workspace-menu-sheet]')
        ?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-web-shell-workspace-menu-sheet]'),
      ).toBeNull();
      expect(preventCloseFocus).toHaveBeenCalledOnce();
    });
    expect(document.activeElement).not.toBe(suppressedTrigger);
  });

  it('R5-3: returns focus to the trigger after a non-dialog action (Copy path)', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn() }}
        touchFriendly
      />,
    );
    await open();
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace actions"]',
    )!;
    const copyBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((btn) => btn.textContent?.includes('Copy path'));
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-web-shell-workspace-menu-sheet]'),
      ).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
  });

  it('R5-2: elevates the sheet to the caller zIndex while open', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn() }}
        contentStyle={{ zIndex: '1001' }}
        touchFriendly
      />,
    );
    await open();
    const sheet = document.querySelector<HTMLElement>(
      '[data-web-shell-workspace-menu-sheet]',
    )!;
    expect(sheet.style.zIndex).toBe('1001');
    // The closed-state drop-behind (clearing the inline z so SHEET_Z_CLASS's
    // data-[state=closed] rule applies) is only observable while the exit
    // animation keeps the content mounted. jsdom unmounts it in the same
    // commit, so that branch is witnessed by the real-browser mobile E2E
    // (web-shell.sheet-focus.mobile.spec.ts), not here.
    await act(async () => {
      sheet.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-web-shell-workspace-menu-sheet]'),
      ).toBeNull();
    });
  });

  it('renders a disabled Remove workspace item with reason when removeDisabledReason is provided', async () => {
    const primaryWs: DaemonWorkspaceCapability = {
      ...workspace,
      primary: true,
      removable: false,
    };
    const actions: WorkspaceMenuActions = {
      copyPath: vi.fn(),
      removeDisabledReason: 'Primary workspace cannot be removed',
    };
    expect(hasWorkspaceMenuActions(actions)).toBe(true);
    await render(<WorkspaceMenu workspace={primaryWs} actions={actions} />);
    const items = await open();
    const removeItem = items.find((item) =>
      item.textContent?.includes('Remove workspace'),
    );
    expect(removeItem).toBeDefined();
    expect(removeItem?.getAttribute('aria-disabled')).toBe('true');
    expect(removeItem?.getAttribute('title')).toBe(
      'Primary workspace cannot be removed',
    );
    expect(removeItem?.textContent).toContain(
      'Primary workspace cannot be removed',
    );
  });
});

describe('resolveWorkspaceManagementTargets', () => {
  it('keeps every primary target, including skills and channels', () => {
    expect(
      resolveWorkspaceManagementTargets(true, {
        splitSkillsEnabled: false,
        channelManagementEnabled: false,
      }),
    ).toEqual(['mcp', 'skills', 'extensions', 'channels', 'settings']);
  });

  it('gates secondary skills and channels on their own capability flags', () => {
    expect(
      resolveWorkspaceManagementTargets(false, {
        splitSkillsEnabled: true,
        channelManagementEnabled: true,
      }),
    ).toEqual(['mcp', 'skills', 'extensions', 'channels', 'settings']);
    expect(
      resolveWorkspaceManagementTargets(false, {
        splitSkillsEnabled: false,
        channelManagementEnabled: true,
      }),
    ).toEqual(['mcp', 'extensions', 'channels', 'settings']);
    expect(
      resolveWorkspaceManagementTargets(false, {
        splitSkillsEnabled: true,
        channelManagementEnabled: false,
      }),
    ).toEqual(['mcp', 'skills', 'extensions', 'settings']);
    expect(
      resolveWorkspaceManagementTargets(false, {
        splitSkillsEnabled: false,
        channelManagementEnabled: false,
      }),
    ).toEqual(['mcp', 'extensions', 'settings']);
  });
});
