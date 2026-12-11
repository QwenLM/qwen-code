// @vitest-environment jsdom
import { renderApp, flush } from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { WebShellApi } from './App';
import { mobileDrawerKeepsEscape } from './components/sidebar/sidebar-drawer-overlays';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './components/ui/dropdown-menu';

/**
 * Nested dropdown submenus portal outside the drawer subtree. The drawer's
 * document-level touchmove and Escape guards must recognise them, otherwise
 * iOS cannot scroll the submenu and Escape closes the drawer underneath it.
 */
describe('App drawer nested overlay guards', () => {
  it('allows touch scrolling and preserves the drawer on Escape for dropdown-menu-sub-content', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();

    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    const drawer = container.querySelector<HTMLElement>(
      '[data-sidebar-shell][role="dialog"]',
    );
    expect(drawer).not.toBeNull();

    const subMenu = document.createElement('div');
    subMenu.setAttribute('data-slot', 'dropdown-menu-sub-content');
    subMenu.setAttribute('data-state', 'open');
    const subItem = document.createElement('div');
    subItem.textContent = 'Workspace A';
    subMenu.appendChild(subItem);
    document.body.appendChild(subMenu);

    try {
      const subMove = new Event('touchmove', {
        bubbles: true,
        cancelable: true,
      });
      subItem.dispatchEvent(subMove);
      expect(subMove.defaultPrevented).toBe(false);

      // Escape while the submenu is open must not close the underlying drawer.
      act(() => {
        drawer!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      await flush();
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).not.toBeNull();

      // Escape originating inside the submenu must also leave the drawer open.
      subMenu.removeAttribute('data-state');
      act(() => {
        subItem.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      await flush();
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).not.toBeNull();

      // Negative control: with no submenu left, the same Escape closes the
      // drawer, so the two survivals above are caused by the allowlist.
      subMenu.remove();
      act(() => {
        drawer!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      await flush();
      expect(
        container.querySelector('[data-sidebar-shell][role="dialog"]'),
      ).toBeNull();
    } finally {
      subMenu.remove();
    }
  });

  it('pins the markers on a real Radix submenu so the guard cannot silently stop matching', async () => {
    // The hand-built node above proves the wiring; this renders the actual
    // component so a Radix upgrade that drops data-slot or data-state fails
    // here instead of letting Escape close the drawer under an open submenu.
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(
          <DropdownMenu open>
            <DropdownMenuTrigger>More</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuSub open>
                <DropdownMenuSubTrigger>Group</DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuItem>Workspace A</DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </DropdownMenuContent>
          </DropdownMenu>,
        );
      });
      await flush();

      const real = document.querySelector(
        '[data-slot="dropdown-menu-sub-content"]',
      );
      expect(real).not.toBeNull();
      expect(real!.getAttribute('data-state')).toBe('open');
      expect(real!.matches('[data-slot="dropdown-menu-sub-content"]')).toBe(
        true,
      );

      const item = real!.querySelector('[role="menuitem"]') ?? real!;
      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(escape, 'target', { value: item });
      expect(
        mobileDrawerKeepsEscape(escape, {
          sidebarRoot: undefined,
          pendingApproval: false,
          artifactFullscreen: false,
          isWebTerminalTarget: () => false,
          isEditableTarget: () => false,
        }),
      ).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
