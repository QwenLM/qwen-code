// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  SessionActionMenuItems,
  sessionActionGroups,
} from './SessionActionMenuItems';
import type {
  SessionActionSheetItem,
  SessionActionSheetItemId,
} from './SessionActionSheet';

afterEach(cleanup);

function renderMenu(actions: SessionActionSheetItem[]) {
  const onGroup = vi.fn();
  render(
    <I18nProvider initialLanguage="en">
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <SessionActionMenuItems actions={actions} onGroup={onGroup} />
        </DropdownMenuContent>
      </DropdownMenu>
    </I18nProvider>,
  );
  return onGroup;
}

it('orders desktop groups without reordering Autofix actions and anchors the group picker', () => {
  const onSelect = vi.fn();
  const onGroup = renderMenu([
    { id: 'delete', label: 'Delete', destructive: true, onSelect },
    { id: 'autofixStart', label: 'Start', onSelect },
    {
      id: 'group',
      label: 'Group',
      trailingLabel: 'Work',
      trailingColor: 'green',
      onSelect,
    },
    { id: 'pin', label: 'Pin', onSelect },
    { id: 'split', label: 'Split', onSelect },
    { id: 'copyLink', label: 'Copy link', onSelect },
    {
      id: 'move',
      label: 'Move',
      disabled: true,
      disabledTitle: 'Running',
      onSelect,
    },
    { id: 'bindPr', label: 'Bind', onSelect },
    { id: 'autofixOpen', label: 'View', onSelect },
    { id: 'rename', label: 'Rename', onSelect },
    { id: 'export', label: 'Export', disabled: true, onSelect },
    { id: 'archive', label: 'Archive', onSelect },
  ]);
  expect(
    screen.getAllByRole('group').map((group) =>
      within(group)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ),
  ).toEqual([
    ['Copy link', 'Split'],
    ['Rename', 'Pin', 'GroupWork', 'MoveRunning'],
    ['Bind', 'Start', 'View'],
    ['ExportAction in progress'],
    ['Archive', 'Delete'],
  ]);
  expect(screen.getAllByRole('separator')).toHaveLength(4);
  expect(
    screen
      .getByRole('menuitem', { name: 'Delete' })
      .getAttribute('data-variant'),
  ).toBe('destructive');
  fireEvent.click(screen.getByText('Move'));
  const anchor = screen.getByRole('menuitem', { name: 'Group Work' });
  expect(
    anchor.querySelector('[data-web-shell-action-trailing-color="green"]'),
  ).not.toBeNull();
  fireEvent.click(screen.getByText('Work'));
  expect(onGroup).toHaveBeenCalledWith(anchor);
  expect(onSelect).not.toHaveBeenCalled();
});

it('keeps the disabled reason out of the menuitem accessible name', () => {
  renderMenu([
    {
      id: 'split',
      label: 'Add to Split View',
      disabled: true,
      disabledTitle: 'This session is already open in Split View',
      onSelect: vi.fn(),
    },
  ]);
  // An exact-label query must still find the disabled item: the visible reason
  // sublabel must not leak into the accessible name (regression for the
  // split-persist smoke spec's getByRole name match).
  const item = screen.getByRole('menuitem', {
    name: 'Add to Split View',
    exact: true,
  });
  const reason = item.querySelector('[data-web-shell-action-disabled-reason]');
  expect(reason?.textContent).toBe(
    'This session is already open in Split View',
  );
  expect(reason?.getAttribute('aria-hidden')).toBe('true');
  expect(item.getAttribute('title')).toBe(
    'This session is already open in Split View',
  );
});

it('omits empty groups and selects the requested action', () => {
  const onSelect = vi.fn();
  renderMenu([{ id: 'unarchive', label: 'Restore', onSelect }]);
  expect(screen.queryByRole('separator')).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Restore' }));
  expect(onSelect).toHaveBeenCalledOnce();
});

it('places every SessionActionSheetItemId union member into its group once', () => {
  const onSelect = vi.fn();
  const allIds: SessionActionSheetItemId[] = [
    'delete',
    'unarchive',
    'archive',
    'export',
    'details',
    'autofixStart',
    'autofixResume',
    'autofixOpen',
    'bindPr',
    'pullRequests',
    'move',
    'group',
    'pin',
    'rename',
    'branch',
    'split',
    'copyLink',
  ];
  const groups = sessionActionGroups(
    allIds.map((id) => ({ id, label: id, onSelect })),
  );
  expect(groups.map((group) => group.map((item) => item.id))).toEqual([
    ['copyLink', 'split', 'branch'],
    ['rename', 'pin', 'group', 'move'],
    ['bindPr', 'pullRequests', 'autofixStart', 'autofixResume', 'autofixOpen'],
    ['details', 'export'],
    ['archive', 'unarchive', 'delete'],
  ]);
});

it('renders a Pull requests submenu for grouped PR actions and falls back to a disabled item when busy', () => {
  const onWatch = vi.fn();
  const onBind = vi.fn();
  renderMenu([
    {
      id: 'pullRequests',
      label: 'Pull requests',
      trailingLabel: '#20284 +1',
      subActions: [
        {
          key: 'pr-1',
          id: 'autofixStart',
          label: 'Watch and fix PR #20284 in this session',
          onSelect: onWatch,
        },
        {
          key: 'pr-2',
          id: 'autofixOpen',
          label: 'PR #20281 watch (Watching)',
          onSelect: vi.fn(),
        },
        {
          id: 'bindPr',
          label: 'Bind PR',
          opensDialog: true,
          onSelect: onBind,
        },
      ],
      onSelect: vi.fn(),
    },
  ]);

  const trigger = screen.getByRole('menuitem', {
    name: 'Pull requests #20284 +1',
  });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'ArrowRight' });
  const menus = screen.getAllByRole('menu');
  const subMenu = menus[menus.length - 1];
  expect(
    within(subMenu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual([
    'Watch and fix PR #20284 in this session',
    'PR #20281 watch (Watching)',
    'Bind PR',
  ]);
  expect(within(subMenu).getAllByRole('separator')).toHaveLength(1);
  fireEvent.click(within(subMenu).getByRole('menuitem', { name: 'Bind PR' }));
  expect(onBind).toHaveBeenCalledOnce();
  expect(onWatch).not.toHaveBeenCalled();

  cleanup();
  renderMenu([
    {
      id: 'pullRequests',
      label: 'Pull requests',
      trailingLabel: '#20284 +1',
      disabled: true,
      subActions: [
        {
          id: 'autofixStart',
          label: 'Watch and fix PR #20284 in this session',
          disabled: true,
          onSelect: onWatch,
        },
      ],
      onSelect: vi.fn(),
    },
  ]);
  const disabledTrigger = screen.getByRole('menuitem', {
    name: 'Pull requests #20284 +1',
  });
  expect(disabledTrigger.getAttribute('data-disabled')).not.toBeNull();
  expect(disabledTrigger.className).toContain('items-start');
  expect(
    disabledTrigger.querySelector('[data-web-shell-action-disabled-reason]')
      ?.textContent,
  ).toBe('Action in progress');
});

it('uses an 8px trailing group dot and top-aligns icons when a disabled reason is rendered', () => {
  renderMenu([
    {
      id: 'group',
      label: 'Group',
      trailingLabel: 'Work',
      trailingColor: 'green',
      onSelect: vi.fn(),
    },
    {
      id: 'archive',
      label: 'Archive',
      disabled: true,
      disabledTitle: 'The current session cannot be archived',
      onSelect: vi.fn(),
    },
  ]);
  const dot = document.querySelector(
    '[data-web-shell-action-trailing-color="green"]',
  );
  expect(dot?.className).toContain('size-2');
  expect(dot?.className).toContain('rounded-full');
  const archive = screen.getByRole('menuitem', { name: 'Archive' });
  expect(archive.className).toContain('items-start');
  expect(archive.querySelector('svg')?.getAttribute('class')).toContain(
    'mt-0.5',
  );
});
