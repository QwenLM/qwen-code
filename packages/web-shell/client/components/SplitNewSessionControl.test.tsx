// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { SplitNewSessionControl } from './SplitNewSessionControl';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function ws(
  cwd: string,
  extra: Partial<DaemonWorkspaceCapability> = {},
): DaemonWorkspaceCapability {
  return {
    id: cwd,
    cwd,
    primary: false,
    trusted: true,
    ...extra,
  };
}

function openRadixMenu(trigger: HTMLButtonElement) {
  act(() => {
    trigger.focus();
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'Enter',
      }),
    );
  });
}

describe('SplitNewSessionControl', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('creates directly on click when at most one trusted workspace is present', () => {
    const onCreateSession = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitNewSessionControl
            workspaces={[ws('/repo/app', { primary: true })]}
            disabled={false}
            creating={false}
            onCreateSession={onCreateSession}
          />
        </I18nProvider>,
      );
    });

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(button.getAttribute('aria-haspopup')).toBeNull();

    act(() => button.click());
    expect(onCreateSession).toHaveBeenCalledExactlyOnceWith('/repo/app');
  });

  it('opens a keyboard-navigable Radix DropdownMenu with disambiguated trusted workspaces and returns focus on Escape', async () => {
    const onCreateSession = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitNewSessionControl
            workspaces={[
              ws('/work/team-a/app', { primary: true }),
              ws('/work/team-b/app'),
            ]}
            disabled={false}
            creating={false}
            onCreateSession={onCreateSession}
          />
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');

    openRadixMenu(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const menu = document.querySelector<HTMLElement>(
      '[data-testid="split-new-session-menu"]',
    )!;
    expect(menu).not.toBeNull();
    const items = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    );
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('app (team-a)');
    expect(items[1]!.textContent).toContain('app (team-b)');

    // ArrowDown moves keyboard focus between menu items.
    await act(async () => {
      items[0]!.focus();
      items[0]!.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'ArrowDown',
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(items[1]);

    // Escape closes the menu and returns focus to the trigger.
    await act(async () => {
      menu.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      document.querySelector('[data-testid="split-new-session-menu"]'),
    ).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);

    // Reopen and select the second workspace.
    openRadixMenu(trigger);
    const secondItem = document.querySelectorAll<HTMLElement>(
      '[data-testid="split-new-session-menu"] [role="menuitem"]',
    )[1]!;
    act(() => {
      secondItem.click();
    });
    expect(onCreateSession).toHaveBeenCalledExactlyOnceWith('/work/team-b/app');
    expect(
      document.querySelector('[data-testid="split-new-session-menu"]'),
    ).toBeNull();
  });

  it('shows busy state and respects disabled', () => {
    const onCreateSession = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitNewSessionControl
            workspaces={[]}
            disabled
            creating
            onCreateSession={onCreateSession}
          />
        </I18nProvider>,
      );
    });

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.textContent).toContain('Creating…');
  });

  it('announces the creating state in the multi-workspace accessible name and live region', () => {
    const workspaces = [ws('/work/a', { primary: true }), ws('/work/b')];
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitNewSessionControl
            workspaces={workspaces}
            disabled
            creating
            onCreateSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(button.getAttribute('aria-label')).toBe('Creating…');
    expect(
      container.querySelector(
        '[role="status"][data-testid="split-new-session-status"]',
      )?.textContent,
    ).toBe('Creating…');
  });
});
