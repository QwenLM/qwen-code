// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  SidebarActionMenuContent,
  SidebarActionMenuItems,
} from '../../sidebar-core/SidebarActionMenu';
import { WebShellPortalRootContext } from '../../portalRoot';
import { DropdownMenu, DropdownMenuTrigger } from '../ui/dropdown-menu';
import {
  focusFirstShadowMenuItem,
  focusFirstSubmenuItem,
  handleShadowMenuKeyDown,
} from './shadow-menu';

afterEach(cleanup);

const noop = () => undefined;

function renderShadowMenu() {
  const host = document.createElement('div');
  document.body.append(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const mount = document.createElement('div');
  shadow.append(mount);

  render(
    <WebShellPortalRootContext.Provider value={mount}>
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>open</DropdownMenuTrigger>
        <SidebarActionMenuContent
          onFocus={focusFirstShadowMenuItem}
          onKeyDownCapture={handleShadowMenuKeyDown}
        >
          <SidebarActionMenuItems
            actionGroups={[
              [
                { id: 'rename', icon: null, label: 'Rename', onSelect: noop },
                {
                  id: 'export',
                  icon: null,
                  label: 'Export',
                  subActionGroups: [
                    [
                      {
                        id: 'html',
                        icon: null,
                        label: 'Export HTML',
                        onSelect: noop,
                      },
                      {
                        id: 'md',
                        icon: null,
                        label: 'Export Markdown',
                        onSelect: noop,
                      },
                    ],
                  ],
                  onSelect: noop,
                },
              ],
            ]}
            subContentProps={{
              onFocus: focusFirstShadowMenuItem,
              onKeyDownCapture: handleShadowMenuKeyDown,
            }}
          />
        </SidebarActionMenuContent>
      </DropdownMenu>
    </WebShellPortalRootContext.Provider>,
    { container: mount },
  );

  const item = (label: string) => {
    const found = Array.from(
      shadow.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
    ).find((el) => el.textContent === label);
    if (!found) throw new Error(`missing menuitem: ${label}`);
    return found;
  };

  return { host, shadow, item };
}

const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

it('focusFirstSubmenuItem focuses the first submenu item in a shadow root', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  const first = document.createElement('div');
  first.setAttribute('role', 'menuitem');
  first.tabIndex = -1;
  const second = document.createElement('div');
  second.setAttribute('role', 'menuitem');
  second.tabIndex = -1;
  menu.append(first, second);
  shadow.append(menu);

  focusFirstSubmenuItem(menu);
  expect(shadow.activeElement).toBe(first);

  second.focus();
  focusFirstSubmenuItem(menu);
  expect(shadow.activeElement).toBe(second);

  host.remove();
  expect(document.activeElement).not.toBe(first);
});

it('keeps arrow keys inside an open submenu instead of yanking focus to the parent menu', async () => {
  const { host, shadow, item } = renderShadowMenu();
  act(() => {
    item('Export').focus();
    fireEvent.keyDown(item('Export'), { key: 'ArrowRight' });
  });
  await nextFrame();

  const menus = Array.from(
    shadow.querySelectorAll<HTMLElement>('[role="menu"]'),
  );
  expect(menus).toHaveLength(2);
  expect(
    menus[1]!.querySelector('[data-web-shell-submenu-probe]'),
  ).not.toBeNull();

  const first = item('Export HTML');
  const second = item('Export Markdown');
  act(() => {
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
  });

  expect(shadow.activeElement).toBe(second);
  expect(document.activeElement).not.toBe(item('Rename'));
  expect(document.activeElement).not.toBe(item('Export'));
  host.remove();
});
