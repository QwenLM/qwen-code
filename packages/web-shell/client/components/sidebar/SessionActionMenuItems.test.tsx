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
    'autofixStart',
    'autofixResume',
    'autofixOpen',
    'bindPr',
    'move',
    'group',
    'pin',
    'rename',
    'split',
    'copyLink',
  ];
  const groups = sessionActionGroups(
    allIds.map((id) => ({ id, label: id, onSelect })),
  );
  expect(groups.map((group) => group.map((item) => item.id))).toEqual([
    ['copyLink', 'split'],
    ['rename', 'pin', 'group', 'move'],
    ['bindPr', 'autofixStart', 'autofixResume', 'autofixOpen'],
    ['export'],
    ['archive', 'unarchive', 'delete'],
  ]);
});
