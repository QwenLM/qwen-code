// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import {
  DownloadIcon,
  FileCodeIcon,
  FileTextIcon,
  LinkIcon,
  Trash2Icon,
} from 'lucide-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu';
import {
  SIDEBAR_ACTION_MENU_PORTAL_STYLE,
  SidebarActionMenuContent,
  SidebarActionMenuItems,
  type SidebarActionMenuGroup,
} from './SidebarActionMenu';

afterEach(cleanup);

function renderMenu(
  actionGroups: readonly SidebarActionMenuGroup[],
  disabledReasonFallback?: string,
) {
  render(
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <SidebarActionMenuContent>
        <SidebarActionMenuItems
          actionGroups={actionGroups}
          disabledReasonFallback={disabledReasonFallback}
        />
      </SidebarActionMenuContent>
    </DropdownMenu>,
  );
}

describe('SidebarActionMenu', () => {
  it('renders grouped items with separators, icons, destructive styling, data attributes, and shared portal styling', () => {
    const onCopy = vi.fn();
    const onDelete = vi.fn();
    const onAnchor = vi.fn();
    renderMenu([
      [
        {
          id: 'copy',
          icon: <LinkIcon className="size-4 shrink-0" aria-hidden="true" />,
          label: 'Copy link',
          dataAttributes: { 'data-test-copy': 'true' },
          onSelect: onCopy,
        },
        {
          id: 'picker',
          icon: <LinkIcon className="size-4 shrink-0" aria-hidden="true" />,
          label: 'Group',
          hasSubmenu: true,
          trailingLabel: 'Work',
          onSelect: vi.fn(),
          onSelectAnchor: onAnchor,
        },
      ],
      [],
      [
        {
          id: 'delete',
          icon: <Trash2Icon className="size-4 shrink-0" aria-hidden="true" />,
          label: 'Delete',
          destructive: true,
          onSelect: onDelete,
        },
      ],
    ]);

    const menu = screen.getByRole('menu');
    expect(menu.className).toContain('min-w-32');
    expect(menu.className).toContain('max-w-80');
    expect(menu.style.zIndex).toBe(SIDEBAR_ACTION_MENU_PORTAL_STYLE.zIndex);

    expect(screen.getAllByRole('group')).toHaveLength(2);
    expect(screen.getAllByRole('separator')).toHaveLength(1);

    const copyItem = screen.getByRole('menuitem', { name: 'Copy link' });
    expect(copyItem.getAttribute('data-test-copy')).toBe('true');
    expect(copyItem.querySelector('svg')).not.toBeNull();

    const deleteItem = screen.getByRole('menuitem', { name: 'Delete' });
    expect(deleteItem.getAttribute('data-variant')).toBe('destructive');
    expect(deleteItem.querySelector('svg')).not.toBeNull();

    const pickerItem = screen.getByRole('menuitem', { name: 'Group Work' });
    fireEvent.click(pickerItem);
    expect(onAnchor).toHaveBeenCalledWith(pickerItem);
  });

  it('keeps disabled reasons out of accessible names and renders submenu groups with descriptions', () => {
    const onHtml = vi.fn();
    renderMenu(
      [
        [
          {
            id: 'export',
            icon: (
              <DownloadIcon className="size-4 shrink-0" aria-hidden="true" />
            ),
            label: 'Export',
            subActionGroups: [
              [
                {
                  id: 'html',
                  icon: (
                    <FileCodeIcon
                      className="size-4 shrink-0"
                      aria-hidden="true"
                    />
                  ),
                  label: 'Export HTML',
                  description: 'Offline reading; scripts blocked.',
                  onSelect: onHtml,
                },
              ],
              [
                {
                  id: 'md',
                  icon: (
                    <FileTextIcon
                      className="size-4 shrink-0"
                      aria-hidden="true"
                    />
                  ),
                  label: 'Export Markdown',
                  disabled: true,
                  disabledTitle: 'Preparing export…',
                  onSelect: vi.fn(),
                },
              ],
            ],
            onSelect: vi.fn(),
          },
        ],
      ],
      'Action in progress',
    );

    const trigger = screen.getByRole('menuitem', { name: 'Export' });
    act(() => {
      trigger.focus();
      fireEvent.keyDown(trigger, { key: 'ArrowRight' });
    });

    const menus = screen.getAllByRole('menu');
    const subMenu = menus[menus.length - 1];
    expect(within(subMenu).getAllByRole('separator')).toHaveLength(1);
    const htmlItem = within(subMenu).getByRole('menuitem', {
      name: 'Export HTML',
      exact: true,
    });
    const describedBy = htmlItem.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const descriptionEl = subMenu.querySelector(`#${describedBy}`);
    expect(descriptionEl?.textContent).toBe(
      'Offline reading; scripts blocked.',
    );
    // The description must stay in the accessibility tree: hiding it would
    // make the aria-describedby reference unusable for screen readers.
    expect(descriptionEl?.getAttribute('aria-hidden')).toBeNull();

    const disabledSub = within(subMenu).getByRole('menuitem', {
      name: 'Export Markdown',
      exact: true,
    });
    const reason = disabledSub.querySelector(
      '[data-web-shell-action-disabled-reason]',
    );
    expect(reason?.textContent).toBe('Preparing export…');
    expect(reason?.getAttribute('aria-hidden')).toBe('true');

    fireEvent.click(
      within(subMenu).getByRole('menuitem', { name: /Export HTML/ }),
    );
    expect(onHtml).toHaveBeenCalledOnce();
  });

  it('does not advertise a submenu chevron on a disabled item that has sub-actions', () => {
    renderMenu([
      [
        {
          id: 'export',
          icon: null,
          label: 'Export',
          description: 'Offline reading; scripts blocked.',
          disabled: true,
          disabledTitle: 'Preparing export…',
          subActionGroups: [
            [
              {
                id: 'html',
                icon: null,
                label: 'Export HTML',
                onSelect: vi.fn(),
              },
            ],
          ],
          onSelect: vi.fn(),
        },
      ],
    ]);
    const item = screen.getByRole('menuitem', { name: 'Export', exact: true });
    expect(item.querySelector('svg')).toBeNull();
    // The description is not rendered while disabled, so no dangling IDREF.
    expect(item.getAttribute('aria-describedby')).toBeNull();
    expect(
      item.querySelector('[data-web-shell-action-disabled-reason]')
        ?.textContent,
    ).toBe('Preparing export…');
  });

  it('renders a group header status notice even when the group has no actionable items', () => {
    renderMenu([
      {
        key: 'status',
        header: <div role="alert">Closing this session failed.</div>,
        items: [],
      },
    ]);
    expect(screen.getByRole('alert').textContent).toBe(
      'Closing this session failed.',
    );
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
  });
});
