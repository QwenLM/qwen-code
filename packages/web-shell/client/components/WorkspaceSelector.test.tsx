// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../hooks/useIsTouchComposer';
import { WorkspaceSelector } from './WorkspaceSelector';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
});

function setFilterInput(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )!.set!;
  act(() => {
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// A real keystroke: keydown (what the menu's typeahead search listens to)
// plus the value change + input event.
async function typeFilterKey(
  element: HTMLInputElement,
  key: string,
): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )!.set!;
  act(() => {
    setter.call(element, element.value + key);
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // Radix typeahead focuses the matched item on a timer.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

async function openMenu(element: HTMLElement): Promise<void> {
  const trigger = element.querySelector('button')!;
  await act(async () => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
}

function renderSelector(
  overrides: Partial<React.ComponentProps<typeof WorkspaceSelector>> = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <I18nProvider language="en">
        <WorkspaceSelector
          workspaces={[
            {
              id: 'primary',
              cwd: '/primary',
              label: 'primary',
              primary: true,
              trusted: true,
            },
            {
              id: 'locked',
              cwd: '/locked',
              label: 'locked',
              primary: false,
              trusted: false,
            },
          ]}
          scratchSupported
          existingFolderSupported
          onSelectWorkspace={vi.fn()}
          onCreateScratch={vi.fn()}
          onOpenExistingFolder={vi.fn()}
          {...overrides}
        />
      </I18nProvider>,
    );
  });
  return container;
}

describe('WorkspaceSelector', () => {
  it('hides for a single workspace without creation capabilities', () => {
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'primary',
          primary: true,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
    });
    expect(element.querySelector('button')).toBeNull();
  });

  it('allows explicit selection of a sole Managed Workspace without a primary fallback', async () => {
    const onSelectWorkspace = vi.fn();
    const element = renderSelector({
      workspaces: [
        { id: 'ws-a', cwd: 'ws-a', label: 'A', primary: false, trusted: true },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
      alwaysVisible: true,
      onSelectWorkspace,
    });
    await act(async () => {
      element
        .querySelector('button')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    const option = document.querySelector<HTMLElement>(
      '[role="menuitemradio"]',
    )!;
    expect(option.textContent).toContain('A');
    await act(async () => option.click());
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('ws-a');
  });

  it('selects an opaque Workspace ID matching the disabled standalone sentinel', async () => {
    const onSelectWorkspace = vi.fn();
    const element = renderSelector({
      workspaces: [
        {
          id: '__standalone__',
          cwd: '__standalone__',
          label: 'Managed workspace',
          primary: false,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
      alwaysVisible: true,
      onSelectWorkspace,
    });
    await act(async () => {
      element
        .querySelector('button')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    const option = document.querySelector<HTMLElement>(
      '[role="menuitemradio"]',
    )!;
    expect(option.textContent).toContain('Managed workspace');
    await act(async () => option.click());
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('__standalone__');
  });

  it('gates creation actions and disables untrusted workspaces', async () => {
    const onCreateScratch = vi.fn();
    const element = renderSelector({ onCreateScratch });
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    expect(document.body.textContent).toContain('New workspace');
    expect(document.body.textContent).toContain('untrusted');
    const newWorkspace = document.querySelector(
      '[data-slot="dropdown-menu-sub-trigger"]',
    )!;
    await act(async () => {
      newWorkspace.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.body.textContent).toContain('Start from scratch');
    expect(document.body.textContent).toContain('Use an existing folder');
    const locked = [
      ...document.querySelectorAll('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('locked'));
    expect(locked?.getAttribute('data-disabled')).not.toBeNull();
  });

  it('resets the nested New workspace submenu when the desktop menu closes', async () => {
    const element = renderSelector();
    const trigger = element.querySelector('button')!;
    const openMenu = async () => {
      await act(async () => {
        trigger.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
      });
    };
    await openMenu();
    await act(async () => {
      document
        .querySelector('[data-slot="dropdown-menu-sub-trigger"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
    });
    expect(document.body.textContent).toContain('Start from scratch');

    await act(async () => {
      document.body.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();

    await openMenu();
    expect(
      document.querySelector('[data-slot="dropdown-menu-sub-trigger"]'),
    ).not.toBeNull();
    expect(document.body.textContent).not.toContain('Start from scratch');
  });

  it('offers the projectless target and reports selecting it', async () => {
    const onSelectStandalone = vi.fn();
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'primary',
          primary: true,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
      standaloneSupported: true,
      onSelectStandalone,
    });
    // A single workspace hides the selector unless the projectless target
    // gives it a second choice.
    const trigger = element.querySelector('button')!;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const standaloneEntry = [
      ...document.querySelectorAll('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('No workspace'));
    expect(standaloneEntry).toBeDefined();
    await act(async () => {
      standaloneEntry?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      standaloneEntry?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(onSelectStandalone).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(trigger);
  });

  it('labels the trigger with the projectless target when selected', () => {
    const element = renderSelector({
      standaloneSupported: true,
      selectedStandalone: true,
      onSelectStandalone: vi.fn(),
    });
    expect(element.querySelector('button')?.textContent).toContain(
      'No workspace',
    );
  });

  it('groups workspaces by host and routes hosted selection', async () => {
    const onSelectWorkspace = vi.fn();
    const onSelectHostedWorkspace = vi.fn();
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'remote',
          cwd: '/srv/remote',
          label: 'remote',
          primary: false,
          trusted: true,
          hostOrigin: 'https://b.example:4170',
        },
      ],
      onSelectWorkspace,
      onSelectHostedWorkspace,
    });
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const headers = [
      ...document.querySelectorAll('[data-slot="dropdown-menu-label"]'),
    ];
    expect(headers.map((header) => header.textContent)).toEqual([
      'Local',
      'b.example:4170',
    ]);

    const remoteEntry = [
      ...document.querySelectorAll('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('remote'));
    await act(async () => {
      remoteEntry?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      remoteEntry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onSelectHostedWorkspace).toHaveBeenCalledWith(
      'https://b.example:4170',
      '/srv/remote',
    );
    expect(onSelectWorkspace).not.toHaveBeenCalled();
  });

  it('marks remote options with their host and disambiguates the tooltip', async () => {
    const element = renderSelector({
      workspaces: [
        {
          id: 'local-one',
          cwd: '/primary',
          label: 'qwen-code',
          primary: true,
          trusted: true,
        },
        {
          id: 'remote-one',
          cwd: '/srv/remote',
          label: 'qwen-code',
          primary: false,
          trusted: true,
          hostOrigin: 'https://b.example:4170',
        },
      ],
      onSelectHostedWorkspace: vi.fn(),
    });
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const items = [...document.querySelectorAll('[role="menuitemradio"]')];
    const localEntry = items.find((entry) =>
      entry.textContent?.includes('qwen-code'),
    )!;
    const remoteEntry = items.find((entry) =>
      entry.textContent?.includes('b.example:4170'),
    )!;
    // A remote option shows its host next to the label…
    expect(remoteEntry.textContent).toContain('b.example:4170');
    expect(remoteEntry.getAttribute('title')).toBe(
      'https://b.example:4170 — /srv/remote',
    );
    // …while a same-page option stays unadorned, so identical basenames
    // across hosts stay tell-apart.
    expect(localEntry.getAttribute('title')).toBe('/primary');
    expect(
      items.some(
        (entry) =>
          entry !== remoteEntry &&
          entry.textContent?.includes('b.example:4170'),
      ),
    ).toBe(false);
  });

  it('keeps the same-host menu flat without host headers', async () => {
    const element = renderSelector();
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    expect(
      document.querySelector('[data-slot="dropdown-menu-label"]'),
    ).toBeNull();
    expect(document.querySelectorAll('[role="menuitemradio"]').length).toBe(2);
  });

  it('keeps the trigger tooltip closed after dismissing the menu', async () => {
    const element = renderSelector();
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }));
      document.body.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(document.activeElement).not.toBe(trigger);
  });

  it('re-enables the trigger tooltip after a controlled close from the host', async () => {
    const onOpenChange = vi.fn();
    let currentOpen = false;
    const renderControlled = (open: boolean) => {
      currentOpen = open;
      act(() => {
        root?.render(
          <I18nProvider language="en">
            <WorkspaceSelector
              workspaces={[
                {
                  id: 'primary',
                  cwd: '/primary',
                  label: 'primary',
                  primary: true,
                  trusted: true,
                },
                {
                  id: 'other',
                  cwd: '/other',
                  label: 'other',
                  primary: false,
                  trusted: true,
                },
              ]}
              scratchSupported={false}
              existingFolderSupported={false}
              open={currentOpen}
              onOpenChange={(next) => {
                onOpenChange(next);
                renderControlled(next);
              }}
              onSelectWorkspace={vi.fn()}
              onCreateScratch={vi.fn()}
              onOpenExistingFolder={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    renderControlled(false);

    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    // While the menu stays open, hovering the trigger keeps the tooltip suppressed.
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      trigger.dispatchEvent(new Event('pointermove', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // Host switches to another menu by setting open=false without onOpenChange.
    renderControlled(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      trigger.dispatchEvent(new Event('pointermove', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
  });

  it.each([
    { contentSide: undefined, expectedSide: 'top' },
    { contentSide: 'bottom' as const, expectedSide: 'bottom' },
  ])('places the menu $expectedSide', async ({ contentSide, expectedSide }) => {
    const element = renderSelector({ contentSide });
    await act(async () => {
      element
        .querySelector('button')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    expect(
      document
        .querySelector('[data-slot="dropdown-menu-content"]')
        ?.getAttribute('data-side'),
    ).toBe(expectedSide);
  });

  it('renders a filter field that hides non-matching workspaces', async () => {
    const element = renderSelector();
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    expect(filter).not.toBeNull();
    expect(filter.placeholder).toBe('Filter workspaces…');
    // Case-insensitive substring across all options.
    setFilterInput(filter, 'PRI');
    let items = [...document.querySelectorAll('[role="menuitemradio"]')];
    expect(items.length).toBe(1);
    expect(items[0]!.textContent).toContain('primary');
    setFilterInput(filter, 'zzz');
    items = [...document.querySelectorAll('[role="menuitemradio"]')];
    expect(items.length).toBe(0);
    expect(document.body.textContent).toContain('No workspaces match');
  });

  it('keeps keyboard focus in the filter input while typing', async () => {
    const element = renderSelector();
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    expect(document.activeElement).toBe(filter);
    // The menu runs a typeahead search on character keys; typing in the
    // filter field must not hand focus over to a matching menu item.
    await typeFilterKey(filter, 'p');
    expect(document.activeElement).toBe(filter);
    expect(filter.value).toBe('p');
    await typeFilterKey(filter, 'r');
    expect(document.activeElement).toBe(filter);
    const items = [...document.querySelectorAll('[role="menuitemradio"]')];
    expect(items.length).toBe(1);
    expect(items[0]!.textContent).toContain('primary');
    expect(document.activeElement).not.toBe(items[0]);
  });

  it('hands ArrowDown from the filter to the first enabled item', async () => {
    const element = renderSelector();
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    // The menu only moves keyboard focus between items; typeahead covers
    // character keys — so the selector itself hands ArrowDown to the first
    // enabled item (the disabled "locked" entry is skipped).
    act(() => {
      filter.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const primary = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('primary'))!;
    expect(document.activeElement).toBe(primary);
  });

  it('hands ArrowUp from the filter to the last enabled item', async () => {
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'second',
          cwd: '/second',
          label: 'second',
          primary: false,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
    });
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    act(() => {
      filter.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const items = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ];
    expect(items.length).toBe(2);
    const second = items.find((entry) =>
      entry.textContent?.includes('second'),
    )!;
    expect(document.activeElement).toBe(second);
  });

  it('selects the focused item with Enter after arrow navigation', async () => {
    const onSelectWorkspace = vi.fn();
    const element = renderSelector({
      workspaces: [
        {
          id: 'first',
          cwd: '/first',
          label: 'first',
          primary: false,
          trusted: true,
        },
        {
          id: 'second',
          cwd: '/second',
          label: 'second',
          primary: false,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
      onSelectWorkspace,
    });
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    act(() => {
      filter.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const first = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('first'))!;
    expect(document.activeElement).toBe(first);
    await act(async () => {
      first.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('/first');
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('returns focus to the filter from the first enabled item on ArrowUp', async () => {
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'second',
          cwd: '/second',
          label: 'second',
          primary: false,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
    });
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    act(() => {
      filter.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const items = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ];
    const first = items.find((entry) =>
      entry.textContent?.includes('primary'),
    )!;
    expect(document.activeElement).toBe(first);
    // There is no item above the first one, so ArrowUp goes back to the
    // filter field instead of roving nowhere.
    act(() => {
      first.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(filter);
  });

  it('does not return to the filter on ArrowUp from a non-first item', async () => {
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'second',
          cwd: '/second',
          label: 'second',
          primary: false,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
    });
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    act(() => {
      filter.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const items = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ];
    const second = items.find((entry) =>
      entry.textContent?.includes('second'),
    )!;
    expect(document.activeElement).toBe(second);
    // ArrowUp from a non-first item stays inside the list (roving focus
    // moves to the previous item) and must not hand focus to the filter.
    await act(async () => {
      second.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(document.activeElement).not.toBe(filter);
  });

  it('keeps matching host groups and drops empty ones while filtering', async () => {
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'qwen-code',
          primary: true,
          trusted: true,
        },
        {
          id: 'remote',
          cwd: '/srv/remote',
          label: 'qwen-code',
          primary: false,
          trusted: true,
          hostOrigin: 'https://b.example:4170',
        },
        {
          id: 'other',
          cwd: '/other',
          label: 'other',
          primary: false,
          trusted: true,
        },
      ],
    });
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    setFilterInput(filter, 'qwen');
    const headers = [
      ...document.querySelectorAll('[data-slot="dropdown-menu-label"]'),
    ];
    expect(headers.map((header) => header.textContent)).toEqual([
      'Local',
      'b.example:4170',
    ]);
    const items = [...document.querySelectorAll('[role="menuitemradio"]')];
    expect(items.length).toBe(2);
  });

  it('auto-focuses the filter when the menu opens', async () => {
    const element = renderSelector();
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    expect(filter).not.toBeNull();
    expect(document.activeElement).toBe(filter);
  });

  it('keeps modified arrow gestures on the filter input', async () => {
    const element = renderSelector();
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    // Cmd/Ctrl/Alt/Shift+arrow are text gestures: the list must not
    // intercept them, so they reach the focused input untouched.
    for (const modifiers of [
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true },
      { shiftKey: true },
    ]) {
      const event = new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        bubbles: true,
        cancelable: true,
        ...modifiers,
      });
      act(() => {
        filter.dispatchEvent(event);
      });
      expect(document.activeElement).toBe(filter);
      expect(event.defaultPrevented).toBe(false);
    }
  });

  it('does not move focus to a hovered row while the filter owns focus', async () => {
    const element = renderSelector();
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    const primary = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('primary'))!;
    const move = new MouseEvent('pointermove', {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(move, 'pointerType', { value: 'mouse' });
    act(() => {
      primary.dispatchEvent(move);
    });
    expect(document.activeElement).toBe(filter);
  });

  it('still opens the "New workspace" submenu on hover while the filter owns focus', async () => {
    const element = renderSelector();
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    const hasSubContent = () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some(
        (entry) => entry.textContent?.includes('Start from scratch'),
      );
    expect(hasSubContent()).toBe(false);
    const subTrigger = document.querySelector<HTMLElement>(
      '[data-web-shell-ws-subtrigger]',
    )!;
    const move = new MouseEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      clientX: 10,
      clientY: 10,
    });
    Object.defineProperty(move, 'pointerType', { value: 'mouse' });
    await act(async () => {
      subTrigger.dispatchEvent(move);
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(document.activeElement).toBe(filter);
    expect(hasSubContent()).toBe(true);
  });

  it('does not close the "New workspace" submenu when the pointer moves onto an item while the filter owns focus', async () => {
    const element = renderSelector();
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.focus();
    });
    const hasSubContent = () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some(
        (entry) => entry.textContent?.includes('Start from scratch'),
      );
    const subTrigger = document.querySelector<HTMLElement>(
      '[data-web-shell-ws-subtrigger]',
    )!;
    const move = new MouseEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      clientX: 10,
      clientY: 10,
    });
    Object.defineProperty(move, 'pointerType', { value: 'mouse' });
    await act(async () => {
      subTrigger.dispatchEvent(move);
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(hasSubContent()).toBe(true);
    const subItem = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((entry) => entry.textContent?.includes('Start from scratch'))!;
    await act(async () => {
      subItem.dispatchEvent(move);
    });
    expect(hasSubContent()).toBe(true);
    expect(document.activeElement).toBe(filter);
  });

  it('keeps filter focus for a portalled menu when the root is a shadow root', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const portal = document.createElement('div');
    shadow.appendChild(portal);
    const mount = document.createElement('div');
    shadow.appendChild(mount);
    const shadowTreeRoot = createRoot(mount);
    act(() => {
      shadowTreeRoot.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <WorkspaceSelector
              workspaces={[
                {
                  id: 'primary',
                  cwd: '/primary',
                  label: 'primary',
                  primary: true,
                  trusted: true,
                },
              ]}
              scratchSupported
              existingFolderSupported
              onSelectWorkspace={vi.fn()}
              onCreateScratch={vi.fn()}
              onOpenExistingFolder={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    try {
      const trigger = mount.querySelector('button')!;
      await act(async () => {
        trigger.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
      });
      // The menu content lands in the portal root inside the shadow tree.
      const filter = portal.querySelector<HTMLInputElement>(
        '[data-web-shell-ws-filter] input',
      )!;
      act(() => {
        filter.focus();
      });
      expect(shadow.activeElement).toBe(filter);
      const primary = [
        ...portal.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ].find((entry) => entry.textContent?.includes('primary'))!;
      const move = new MouseEvent('pointermove', {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(move, 'pointerType', { value: 'mouse' });
      act(() => {
        primary.dispatchEvent(move);
      });
      // document.activeElement retargets to the shadow host, so the guard
      // must resolve from the input's own root.
      expect(shadow.activeElement).toBe(filter);
    } finally {
      await act(async () => shadowTreeRoot.unmount());
      host.remove();
    }
  });

  it('filters remote workspaces by their host', async () => {
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'qwen-code',
          primary: true,
          trusted: true,
        },
        {
          id: 'remote',
          cwd: '/srv/remote',
          label: 'other',
          primary: false,
          trusted: true,
          hostOrigin: 'https://b.example:4170',
        },
      ],
    });
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    setFilterInput(filter, 'b.example');
    const items = [...document.querySelectorAll('[role="menuitemradio"]')];
    expect(items.length).toBe(1);
    expect(items[0]!.textContent).toContain('b.example:4170');
  });

  it('commits the filter only when the IME composition ends', async () => {
    const element = renderSelector();
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    act(() => {
      filter.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });
    setFilterInput(filter, 'pri');
    // The preedit is displayed but must not refilter the list yet.
    expect(filter.value).toBe('pri');
    expect(document.querySelectorAll('[role="menuitemradio"]').length).toBe(2);
    act(() => {
      filter.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    const items = [...document.querySelectorAll('[role="menuitemradio"]')];
    expect(items.length).toBe(1);
    expect(items[0]!.textContent).toContain('primary');
  });

  it('resets the filter when the menu reopens after a filtered close', async () => {
    const element = renderSelector();
    const trigger = element.querySelector('button')!;
    await openMenu(element);
    const filter = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    setFilterInput(filter, 'PRI');
    expect(document.querySelectorAll('[role="menuitemradio"]').length).toBe(1);
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }));
      document.body.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    // While the content is still mounted for the exit animation, the
    // filtered list must not snap back to the full one.
    const exiting = document.querySelector('[role="menu"]');
    if (exiting) {
      expect(exiting.querySelectorAll('[role="menuitemradio"]').length).toBe(1);
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();

    await openMenu(element);
    const reopened = document.querySelector<HTMLInputElement>(
      '[data-web-shell-ws-filter] input',
    )!;
    expect(reopened.value).toBe('');
    expect(document.querySelectorAll('[role="menuitemradio"]').length).toBe(2);
  });

  describe('mobile bottom sheet', () => {
    const originalMatchMedia = window.matchMedia;

    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    function mockMobileSheetMedia() {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query === MODEL_SHEET_QUERY || query === TOUCH_COMPOSER_QUERY,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    }

    it('opens a bottom sheet with flat workspace creation actions and selects a workspace', async () => {
      mockMobileSheetMedia();
      const onSelectWorkspace = vi.fn();
      const onCreateScratch = vi.fn();
      const onOpenExistingFolder = vi.fn();
      const element = renderSelector({
        workspaces: [
          {
            id: 'primary',
            cwd: '/primary',
            label: 'primary',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/secondary',
            label: 'secondary',
            primary: false,
            trusted: true,
          },
        ],
        onSelectWorkspace,
        onCreateScratch,
        onOpenExistingFolder,
      });

      const trigger = element.querySelector<HTMLButtonElement>('button')!;
      await act(async () => trigger.click());

      const sheet = document.querySelector('[data-web-shell-workspace-sheet]');
      expect(sheet).not.toBeNull();
      expect(
        document.querySelector('[data-slot="dropdown-menu-content"]'),
      ).toBeNull();
      // Search input is omitted below the 5-item threshold.
      expect(
        sheet!.querySelector('[data-testid="workspace-sheet-search"]'),
      ).toBeNull();

      // Flat creation buttons appear directly without a hover submenu.
      const scratch = sheet!.querySelector<HTMLButtonElement>(
        '[data-testid="workspace-sheet-new-scratch"]',
      );
      const existing = sheet!.querySelector<HTMLButtonElement>(
        '[data-testid="workspace-sheet-new-existing"]',
      );
      expect(scratch).not.toBeNull();
      expect(existing).not.toBeNull();

      const options = sheet!.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]',
      );
      expect(options).toHaveLength(2);
      await act(async () => options[1]!.click());
      expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('/secondary');
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).toBeNull();

      // Reopen and trigger flat creation action.
      await act(async () => trigger.click());
      await act(async () =>
        document
          .querySelector<HTMLButtonElement>(
            '[data-testid="workspace-sheet-new-existing"]',
          )!
          .click(),
      );
      expect(onOpenExistingFolder).toHaveBeenCalledOnce();
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).toBeNull();
    });

    it('tells the host the new-workspace submenu closed when the sheet closes', async () => {
      mockMobileSheetMedia();
      const onNewWorkspaceOpenChange = vi.fn();
      const element = renderSelector({
        newWorkspaceOpen: true,
        onNewWorkspaceOpenChange,
      });
      const trigger = element.querySelector<HTMLButtonElement>('button')!;
      await act(async () => trigger.click());
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).not.toBeNull();
      onNewWorkspaceOpenChange.mockClear();
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).toBeNull();
      // Radix tears its own submenu down, but only this reset informs a host
      // that controls newWorkspaceOpen, so a later resize back to the desktop
      // menu does not reopen a stale submenu.
      expect(onNewWorkspaceOpenChange).toHaveBeenCalledWith(false);
    });

    it('does not let the drawer pin the document body on iOS', async () => {
      mockMobileSheetMedia();
      // Vaul only writes body { position: fixed; height: auto } on iOS, which
      // is what jumps the full-viewport composer behind the sheet.
      const ua = vi
        .spyOn(window.navigator, 'userAgent', 'get')
        .mockReturnValue(
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        );
      try {
        const element = renderSelector();
        await act(async () =>
          element.querySelector<HTMLButtonElement>('button')!.click(),
        );
        expect(
          document.querySelector('[data-web-shell-workspace-sheet]'),
        ).not.toBeNull();
        expect(document.body.style.position).not.toBe('fixed');
        expect(document.body.style.height).not.toBe('auto');
      } finally {
        ua.mockRestore();
        document.body.style.position = '';
        document.body.style.height = '';
      }
    });

    it('closes the sheet from the Done button', async () => {
      mockMobileSheetMedia();
      const element = renderSelector();
      const trigger = element.querySelector<HTMLButtonElement>('button')!;
      await act(async () => trigger.click());
      const done = document.querySelector<HTMLButtonElement>(
        '[data-web-shell-workspace-sheet-done]',
      );
      expect(done).not.toBeNull();
      await act(async () => done!.click());
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).toBeNull();
    });

    it('runs the scratch action from the sheet and closes it', async () => {
      mockMobileSheetMedia();
      const onCreateScratch = vi.fn();
      const onOpenExistingFolder = vi.fn();
      const element = renderSelector({
        onCreateScratch,
        onOpenExistingFolder,
      });
      const trigger = element.querySelector<HTMLButtonElement>('button')!;
      await act(async () => trigger.click());
      const scratch = document.querySelector<HTMLButtonElement>(
        '[data-testid="workspace-sheet-new-scratch"]',
      );
      expect(scratch).not.toBeNull();
      await act(async () => scratch!.click());
      expect(onCreateScratch).toHaveBeenCalledOnce();
      expect(onOpenExistingFolder).not.toHaveBeenCalled();
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).toBeNull();
    });

    it('refuses the trigger tooltip while a host-controlled sheet is open', async () => {
      mockMobileSheetMedia();
      // A controlled open never runs the Drawer's onOpenChange, so the
      // suppression latch stays clear and the open-menu clause is the only
      // thing that can refuse the tooltip here.
      const element = renderSelector({ open: true, onOpenChange: vi.fn() });
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).not.toBeNull();
      const trigger = element.querySelector<HTMLButtonElement>('button')!;
      await act(async () => {
        trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 350));
      });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    });

    it('keeps the trigger tooltip closed after the sheet is dismissed', async () => {
      mockMobileSheetMedia();
      const element = renderSelector();
      const trigger = element.querySelector<HTMLButtonElement>('button')!;
      await act(async () => trigger.click());
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).not.toBeNull();

      // While the sheet is open the tooltip must not paint over it. Tapping it
      // open also sets the latch, so this shape does not isolate either clause;
      // the host-controlled fixture above is what pins the open-menu clause.
      await act(async () => {
        trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 350));
      });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).not.toBeNull();

      // Dismiss without a pointerleave or blur on the trigger, so the
      // suppression latch is the only thing keeping the tooltip shut when
      // focus returns to the trigger.
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).toBeNull();

      await act(async () => {
        trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 350));
      });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    });

    it('shows a search filter at 5+ workspaces and renders structured menuItems', async () => {
      mockMobileSheetMedia();
      const onExtraSelect = vi.fn();
      const workspaces = Array.from({ length: 5 }, (_, index) => ({
        id: `ws-${index}`,
        cwd: `/repos/project-${index}`,
        label: `project-${index}`,
        primary: index === 0,
        trusted: true,
      }));
      const element = renderSelector({
        workspaces,
        scratchSupported: false,
        existingFolderSupported: false,
        menuItems: [
          {
            key: 'managed-a',
            label: 'Managed Alpha',
            searchText: 'Managed Alpha',
            onSelect: onExtraSelect,
          },
        ],
      });

      await act(async () =>
        element.querySelector<HTMLButtonElement>('button')!.click(),
      );
      const sheet = document.querySelector('[data-web-shell-workspace-sheet]')!;
      const search = sheet.querySelector<HTMLInputElement>(
        '[data-testid="workspace-sheet-search"]',
      )!;
      expect(search).not.toBeNull();
      expect(search.getAttribute('autocapitalize')).toBe('off');
      expect(search.getAttribute('autocorrect')).toBe('off');
      expect(search.getAttribute('enterkeyhint')).toBe('search');

      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!;
        setter.call(search, 'project-3');
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const filtered = sheet.querySelectorAll('[role="menuitemradio"]');
      expect(filtered).toHaveLength(1);
      expect(filtered[0]!.textContent).toContain('project-3');

      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!;
        setter.call(search, 'Managed');
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const extraBtn = sheet.querySelector<HTMLButtonElement>(
        'button[role="menuitem"]',
      )!;
      expect(extraBtn.textContent).toContain('Managed Alpha');
      await act(async () => extraBtn.click());
      expect(onExtraSelect).toHaveBeenCalledOnce();
    });

    it('guards touch-down mousedown against blurring a focused composer while leaving mouse presses alone', () => {
      mockMobileSheetMedia();
      const element = renderSelector();
      const trigger = element.querySelector<HTMLButtonElement>('button')!;

      // Touch sequence prevents compatibility mousedown default.
      act(() => {
        trigger.dispatchEvent(new Event('touchstart', { bubbles: true }));
      });
      const touchMouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        trigger.dispatchEvent(touchMouseDown);
      });
      expect(touchMouseDown.defaultPrevented).toBe(true);

      // Mouse pointerdown resets the guard so desktop mouse presses are untouched.
      act(() => {
        const mousePointer = new MouseEvent('pointerdown', { bubbles: true });
        Object.defineProperty(mousePointer, 'pointerType', { value: 'mouse' });
        trigger.dispatchEvent(mousePointer);
      });
      const realMouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        trigger.dispatchEvent(realMouseDown);
      });
      expect(realMouseDown.defaultPrevented).toBe(false);
    });

    it('moves focus with ArrowDown/ArrowUp/Home/End across workspace and creation rows in the sheet menu', async () => {
      mockMobileSheetMedia();
      const element = renderSelector({
        workspaces: [
          { id: 'a', cwd: '/a', label: 'a', primary: true, trusted: true },
          { id: 'b', cwd: '/b', label: 'b', primary: false, trusted: true },
          { id: 'c', cwd: '/c', label: 'c', primary: false, trusted: true },
        ],
      });
      await act(async () =>
        element.querySelector<HTMLButtonElement>('button')!.click(),
      );
      const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
      const rows = () =>
        Array.from(
          menu.querySelectorAll<HTMLButtonElement>(
            '[role="menuitemradio"]:not([disabled]), [role="menuitem"]:not([disabled])',
          ),
        );
      const press = async (key: string) => {
        await act(async () => {
          menu.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true }),
          );
        });
      };
      expect(rows()).toHaveLength(5);
      await act(async () => rows()[0]!.focus());
      await press('ArrowDown');
      expect(document.activeElement).toBe(rows()[1]);
      await press('End');
      expect(document.activeElement).toBe(rows()[4]);
      expect(rows()[4]!.getAttribute('data-testid')).toBe(
        'workspace-sheet-new-existing',
      );
      await press('ArrowDown');
      expect(document.activeElement).toBe(rows()[0]);
      await press('ArrowUp');
      expect(document.activeElement).toBe(rows()[4]);
      await press('Home');
      expect(document.activeElement).toBe(rows()[0]);
    });

    it('keeps opaque host menuItems on the desktop dropdown under mobile media', async () => {
      mockMobileSheetMedia();
      const element = renderSelector({
        menuItems: <div data-testid="host-opaque-row">Host row</div>,
      });
      await act(async () => {
        element
          .querySelector<HTMLButtonElement>('button')!
          .dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
          );
      });
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-testid="host-opaque-row"]'),
      ).not.toBeNull();
    });

    it('guards the desktop dropdown trigger against touch-down blur too', () => {
      // No mobile media: this is the DropdownMenu branch, whose trigger carries
      // its own copy of the guard.
      const element = renderSelector();
      const trigger = element.querySelector<HTMLButtonElement>('button')!;
      act(() => {
        trigger.dispatchEvent(new Event('touchstart', { bubbles: true }));
      });
      const touchMouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        trigger.dispatchEvent(touchMouseDown);
      });
      expect(touchMouseDown.defaultPrevented).toBe(true);

      act(() => {
        const mousePointer = new MouseEvent('pointerdown', { bubbles: true });
        Object.defineProperty(mousePointer, 'pointerType', { value: 'mouse' });
        trigger.dispatchEvent(mousePointer);
      });
      const realMouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        trigger.dispatchEvent(realMouseDown);
      });
      expect(realMouseDown.defaultPrevented).toBe(false);
    });
  });
});
