import { describe, expect, it, vi } from 'vitest';
import { buildForkToManagedAction } from './session-action-items';
import {
  DEFAULT_INLINE_ACTION_ITEMS,
  DEFAULT_SESSION_ACTION_ITEMS,
} from './WebShellSidebar';
import type {
  WebShellSidebarSessionActionItem,
  WebShellSidebarSessionInlineActionItem,
} from './WebShellSidebar';

const ALL_ITEMS = DEFAULT_SESSION_ACTION_ITEMS;

const DEFAULT_INLINE_ITEMS: readonly WebShellSidebarSessionInlineActionItem[] =
  DEFAULT_INLINE_ACTION_ITEMS;

/** Items that can never appear as inline buttons. */
const DROPDOWN_ONLY_ITEMS: readonly WebShellSidebarSessionActionItem[] = [
  'archive',
  'branch',
  'copyLink',
  'forkToManaged',
  'group',
  'split',
  'move',
];

interface VisibilityResult {
  inline: Set<WebShellSidebarSessionActionItem>;
  dropdown: Set<WebShellSidebarSessionActionItem>;
  hover: Set<WebShellSidebarSessionActionItem>;
  showDropdownTrigger: boolean;
}

/**
 * Pure computation mirroring the visibility logic in WebShellSidebar's
 * session-row render. Built-in capability conditions are assumed true
 * (this test covers the items × inlineItems matrix, not runtime state).
 */
function computeVisibility(
  items: readonly WebShellSidebarSessionActionItem[],
  inlineItems: readonly WebShellSidebarSessionInlineActionItem[],
): VisibilityResult {
  const itemSet = new Set(items);
  const inlineSet = new Set<WebShellSidebarSessionActionItem>(inlineItems);

  const inline = new Set<WebShellSidebarSessionActionItem>();
  const dropdown = new Set<WebShellSidebarSessionActionItem>();
  const hover = new Set<WebShellSidebarSessionActionItem>();

  for (const item of ALL_ITEMS) {
    if (!itemSet.has(item)) continue;

    if (item === 'details') {
      hover.add(item);
    } else if (DROPDOWN_ONLY_ITEMS.includes(item)) {
      dropdown.add(item);
    } else if (inlineSet.has(item as WebShellSidebarSessionInlineActionItem)) {
      inline.add(item);
    } else {
      dropdown.add(item);
    }
  }

  return {
    inline,
    dropdown,
    hover,
    showDropdownTrigger: dropdown.size > 0,
  };
}

describe('session action visibility matrix', () => {
  describe('defaults (no consumer config)', () => {
    it('shows details on hover and all optional actions in the dropdown', () => {
      const { inline, dropdown, hover, showDropdownTrigger } =
        computeVisibility(ALL_ITEMS, DEFAULT_INLINE_ITEMS);

      expect(inline.size).toBe(0);
      expect([...dropdown].sort()).toEqual([
        'archive',
        'bindPr',
        'branch',
        'copyLink',
        'delete',
        'export',
        'forkToManaged',
        'group',
        'move',
        'pin',
        'rename',
        'split',
      ]);
      expect([...hover]).toEqual(['details']);
      expect(showDropdownTrigger).toBe(true);
    });
  });

  describe('items × inlineItems interaction', () => {
    it('inlineItems: [] — all items fall to dropdown', () => {
      const { inline, dropdown, showDropdownTrigger } = computeVisibility(
        ALL_ITEMS,
        [],
      );

      expect(inline.size).toBe(0);
      expect([...dropdown].sort()).toEqual(
        ALL_ITEMS.filter((item) => item !== 'details').sort(),
      );
      expect(showDropdownTrigger).toBe(true);
    });

    it('items: [] — nothing renders anywhere, trigger hidden', () => {
      const { inline, dropdown, showDropdownTrigger } = computeVisibility(
        [],
        DEFAULT_INLINE_ITEMS,
      );

      expect(inline.size).toBe(0);
      expect(dropdown.size).toBe(0);
      expect(showDropdownTrigger).toBe(false);
    });

    it('inlineItems: ["delete"] — delete inline only, not in dropdown', () => {
      const { inline, dropdown } = computeVisibility(ALL_ITEMS, ['delete']);

      expect(inline.has('delete')).toBe(true);
      expect(dropdown.has('delete')).toBe(false);
      expect([...inline].sort()).toEqual(['delete']);
      expect([...dropdown].sort()).toEqual([
        'archive',
        'bindPr',
        'branch',
        'copyLink',
        'export',
        'forkToManaged',
        'group',
        'move',
        'pin',
        'rename',
        'split',
      ]);
    });

    it('items: ["pin", "delete"], inlineItems: ["delete"] — pin falls to dropdown', () => {
      const { inline, dropdown } = computeVisibility(
        ['pin', 'delete'],
        ['delete'],
      );

      expect([...inline].sort()).toEqual(['delete']);
      expect([...dropdown].sort()).toEqual(['pin']);
    });

    it('items: ["details", "group"] — details stays on hover', () => {
      const { inline, dropdown, hover, showDropdownTrigger } =
        computeVisibility(['details', 'group'], DEFAULT_INLINE_ITEMS);

      expect(inline.size).toBe(0);
      expect([...dropdown]).toEqual(['group']);
      expect([...hover]).toEqual(['details']);
      expect(showDropdownTrigger).toBe(true);
    });

    it('no item appears in both inline and dropdown simultaneously', () => {
      const configs: Array<{
        items: readonly WebShellSidebarSessionActionItem[];
        inlineItems: readonly WebShellSidebarSessionInlineActionItem[];
      }> = [
        { items: ALL_ITEMS, inlineItems: DEFAULT_INLINE_ITEMS },
        { items: ALL_ITEMS, inlineItems: [] },
        { items: ALL_ITEMS, inlineItems: ['pin', 'delete'] },
        { items: ALL_ITEMS, inlineItems: ['rename', 'export', 'delete'] },
        { items: ['delete', 'rename'], inlineItems: ['delete', 'rename'] },
        { items: ['pin', 'archive'], inlineItems: [] },
        { items: [], inlineItems: DEFAULT_INLINE_ITEMS },
      ];

      for (const config of configs) {
        const { inline, dropdown } = computeVisibility(
          config.items,
          config.inlineItems,
        );
        const overlap = [...inline].filter((item) => dropdown.has(item));
        expect(
          overlap,
          `overlap with config: ${JSON.stringify(config)}`,
        ).toEqual([]);
      }
    });
  });
});

describe('buildForkToManagedAction', () => {
  const session = { sessionId: 'session-1', displayName: 'Session One' };
  const scope: { cwd?: string } = { cwd: '/work/demo-project' };
  const flags = {
    standalone: false,
    isLiveSession: false,
    trusted: true,
    busy: false,
    allowed: true,
    label: 'Fork to Managed',
  };

  it('builds an opensDialog action that forwards the selected session target', () => {
    const onFork = vi.fn();
    const action = buildForkToManagedAction(session, scope, flags, onFork);
    expect(action).toMatchObject({
      id: 'forkToManaged',
      label: 'Fork to Managed',
      disabled: false,
      opensDialog: true,
    });
    action?.onSelect();
    expect(onFork).toHaveBeenCalledWith({
      sessionId: 'session-1',
      workspaceCwd: '/work/demo-project',
      displayName: 'Session One',
      archiveState: 'active',
    });
  });

  const hiddenCases: Array<[string, typeof flags, { cwd?: string }, boolean]> =
    [
      ['standalone surface', { ...flags, standalone: true }, scope, true],
      ['live session', { ...flags, isLiveSession: true }, scope, true],
      ['untrusted workspace', { ...flags, trusted: false }, scope, true],
      ['missing workspace cwd', flags, { cwd: undefined }, true],
      ['disallowed action item', { ...flags, allowed: false }, scope, true],
      ['missing handler', flags, scope, false],
    ];

  it.each(hiddenCases)(
    'hides the action in %s',
    (_name, actionFlags, actionScope, withFork) => {
      expect(
        buildForkToManagedAction(
          session,
          actionScope,
          actionFlags,
          withFork ? vi.fn() : undefined,
        ),
      ).toBeUndefined();
    },
  );
});
