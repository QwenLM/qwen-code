// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../hooks/useIsTouchComposer';
import {
  WorkspaceSelector,
  type WorkspaceSelectorOption,
} from './WorkspaceSelector';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

const PRIMARY_WORKSPACE: WorkspaceSelectorOption = {
  id: 'primary',
  cwd: '/primary',
  label: 'primary',
  primary: true,
  trusted: true,
};
const LOCKED_WORKSPACE: WorkspaceSelectorOption = {
  id: 'locked',
  cwd: '/locked',
  label: 'locked',
  primary: false,
  trusted: false,
};
// The trusted pair the focus suite selects from, in one place: every
// mount helper and inline mount below takes it instead of its own copy.
const TRUSTED_WORKSPACES: WorkspaceSelectorOption[] = [
  PRIMARY_WORKSPACE,
  {
    id: 'second',
    cwd: '/second',
    label: 'second',
    primary: false,
    trusted: true,
  },
];

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
});

function mountSelector(
  markup: string,
  workspaces: WorkspaceSelectorOption[],
  overrides: Partial<React.ComponentProps<typeof WorkspaceSelector>> = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  if (markup) container.innerHTML = markup;
  // Without markup the selector owns the whole container; with markup it
  // renders into the #fixture-slot the authored shell markup provides.
  const slot = markup
    ? container.querySelector<HTMLElement>('#fixture-slot')!
    : container;
  root = createRoot(slot);
  act(() => {
    root?.render(
      <I18nProvider language="en">
        <WorkspaceSelector
          workspaces={workspaces}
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

function renderSelector(
  overrides: Partial<React.ComponentProps<typeof WorkspaceSelector>> = {},
) {
  // Keeps its own fixture: the untrusted/locked row is what those cases
  // assert on.
  return mountSelector('', [PRIMARY_WORKSPACE, LOCKED_WORKSPACE], overrides);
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

describe('WorkspaceSelector composer focus', () => {
  beforeEach(() => {
    // A case that leaks a composer into the document means its fixture
    // cleanup is broken and would shadow the scoped lookups of later
    // cases; fail the case that leaked, not the next one.
    expect(
      document.querySelectorAll('[data-web-shell-composer-editor]').length,
    ).toBe(0);
  });

  function renderInShell(
    markup: string,
    overrides: Partial<React.ComponentProps<typeof WorkspaceSelector>> = {},
  ) {
    return mountSelector(markup, TRUSTED_WORKSPACES, overrides);
  }

  // ParentNode, not HTMLElement: the shadow-root case opens the menu from
  // a trigger inside a shadow root, and only the trigger lookup is scoped
  // (the menu content is portaled to the document either way).
  async function openAndSelect(scope: ParentNode, label: string) {
    const trigger = scope.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes(label))!;
    await act(async () => {
      option.click();
    });
  }

  // While the menu is closing, the open menu's focus scope still claims
  // focus; the selection's focus handling reclaims it on its 150 ms
  // retry, so wait that window out instead of asserting synchronously.
  async function waitForFocus(target: Element | null) {
    for (let i = 0; i < 25 && document.activeElement !== target; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
  }

  it('moves focus to the composer editor after a workspace selection', async () => {
    const onSelectWorkspace = vi.fn();
    const element = renderInShell(
      '<div data-web-shell-composer><textarea data-web-shell-composer-editor></textarea><div id="fixture-slot"></div></div>',
      { onSelectWorkspace },
    );
    const composer = element.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('second'))!;
    await act(async () => {
      option.click();
    });
    // Radix restores focus to the trigger when the menu closes unless the
    // selection guard suppresses the restore — check it immediately,
    // before any focus step could hide the restore under a re-focus.
    expect(document.activeElement).not.toBe(trigger);
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('/second');
    await waitForFocus(composer);
    expect(document.activeElement).toBe(composer);
  });

  it('scopes the focus to the composer shell around the trigger', async () => {
    // The competing composer comes FIRST in tree order: a document-wide
    // first-match would pick it, so only the trigger's own composer shell
    // can resolve the right one.
    const element = renderInShell(
      '<div data-web-shell-composer><textarea id="composer-first" data-web-shell-composer-editor></textarea></div>' +
        '<div data-web-shell-composer><textarea id="composer-second" data-web-shell-composer-editor></textarea><div id="fixture-slot"></div></div>',
    );
    await openAndSelect(element, 'second');
    await waitForFocus(element.querySelector('#composer-second'));
    expect(document.activeElement).toBe(
      element.querySelector('#composer-second'),
    );
  });

  it('focuses the composer when the shell is mounted in a shadow root', async () => {
    // Registered as the container so afterEach removes the host.
    const host = document.createElement('div');
    container = host;
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<div data-web-shell-composer><textarea data-web-shell-composer-editor></textarea><div id="fixture-slot"></div></div>';
    const slot = shadow.querySelector<HTMLElement>('#fixture-slot')!;
    root = createRoot(slot);
    act(() => {
      root?.render(
        <I18nProvider language="en">
          <WorkspaceSelector
            workspaces={TRUSTED_WORKSPACES}
            scratchSupported
            existingFolderSupported
            onSelectWorkspace={vi.fn()}
            onCreateScratch={vi.fn()}
            onOpenExistingFolder={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    // The trigger lookup is scoped to the shadow root; the menu content
    // is portaled to the document, so the shared helper covers both.
    await openAndSelect(shadow, 'second');
    const composer = shadow.querySelector('[data-web-shell-composer-editor]')!;
    // document.activeElement retargets to the shadow host, so poll the
    // shadow root's own active element.
    for (let i = 0; i < 25 && shadow.activeElement !== composer; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    expect(shadow.activeElement).toBe(composer);
    // The shadow-aware landed check is what arms the blur stop: after a
    // real user blur to the background, no pending step may pull the
    // caret back. With a shadow-host-retargeted active element the check
    // would never settle and the pull-back would return.
    await act(async () => {
      composer.blur();
    });
    for (let i = 0; i < 25; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    expect(shadow.activeElement).not.toBe(composer);
  });

  it('focuses CodeMirror content on the desktop editor', async () => {
    const element = renderInShell(
      '<div data-web-shell-composer><div data-web-shell-composer-editor><div class="cm-content" tabindex="-1"></div></div><div id="fixture-slot"></div></div>',
    );
    await openAndSelect(element, 'second');
    const content = element.querySelector('.cm-content');
    await waitForFocus(content);
    expect(document.activeElement).toBe(content);
  });

  it('recovers when the composer editor mounts after the selection', async () => {
    // The pane can still be mounting its editor when the selection lands;
    // the missing-target retry must keep the watch alive until the editor
    // appears. Stopping on the first miss would drop the focus with no
    // way back, and this case is the only one that ever takes that path.
    const element = renderInShell(
      '<div data-web-shell-composer id="shell"><div id="fixture-slot"></div></div>',
    );
    const shell = element.querySelector('#shell')!;
    await openAndSelect(element, 'second');
    const editor = document.createElement('textarea');
    editor.setAttribute('data-web-shell-composer-editor', '');
    shell.prepend(editor);
    await waitForFocus(editor);
    expect(document.activeElement).toBe(editor);
  });

  it('stops the watch when a keyed parent remounts the shell after the selection', async () => {
    // The shape React actually produces on a session switch: the keyed
    // parent remounts the whole shell, the selector unmounts with it, and
    // its cleanup stops the watch. A step that would otherwise fire must
    // not reach the replacement composer after teardown — recovery across
    // a real remount belongs to the mount site, not to a detached watch.
    let selection = 0;
    function RemountingShell() {
      const [key, setKey] = useState(1);
      return (
        <div key={key} id={`shell-${key}`} data-web-shell-composer>
          <textarea
            id={`composer-${key}`}
            data-web-shell-composer-editor
          ></textarea>
          <I18nProvider language="en">
            <WorkspaceSelector
              workspaces={TRUSTED_WORKSPACES}
              scratchSupported
              existingFolderSupported
              onSelectWorkspace={() => {
                selection += 1;
                setKey((current) => current + 1);
              }}
              onCreateScratch={vi.fn()}
              onOpenExistingFolder={vi.fn()}
            />
          </I18nProvider>
        </div>
      );
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(<RemountingShell />);
    });
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('second'))!;
    await act(async () => {
      option.click();
    });
    expect(selection).toBe(1);
    const replacement = container.querySelector('#composer-2')!;
    // Wait through every step the old watch could still have scheduled
    // (3 x 150 ms plus margin).
    for (let i = 0; i < 25; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    expect(document.activeElement).not.toBe(replacement);
    expect(document.activeElement).toBe(document.body);
  });

  it('does not steal focus back once the user has moved it elsewhere', async () => {
    const element = renderInShell(
      '<div data-web-shell-composer><textarea data-web-shell-composer-editor></textarea><div id="fixture-slot"></div><input id="other-field" /></div>',
    );
    const other = element.querySelector<HTMLInputElement>('#other-field')!;
    await openAndSelect(element, 'second');
    // Move focus into the user's own field while a focus step is still
    // pending; the pending step must not pull it back to the composer.
    await act(async () => {
      other.focus();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(document.activeElement).toBe(other);
  });

  it('keeps Radix trigger restore for a keyboard selection on a coarse pointer', async () => {
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query === TOUCH_COMPOSER_QUERY,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as MediaQueryList,
    );
    try {
      const element = renderInShell(
        '<div data-web-shell-composer><textarea data-web-shell-composer-editor></textarea><div id="fixture-slot"></div></div>',
      );
      const composer = element.querySelector(
        '[data-web-shell-composer-editor]',
      )!;
      const trigger = element.querySelector('button')!;
      await act(async () => {
        trigger.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
      });
      const option = [
        ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ].find((entry) => entry.textContent?.includes('second'))!;
      // Select from the keyboard: Enter on the focused item, so no
      // pointerdown reaches the content and no pointer dismissal
      // suppresses the restore. The selection must then leave focus on
      // the trigger, never on <body> or the composer.
      await act(async () => {
        option.focus();
        option.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      expect(document.activeElement).toBe(trigger);
      expect(document.activeElement).not.toBe(composer);
    } finally {
      matchMedia.mockRestore();
    }
  });

  it('cancels the pending focus watch when the menu reopens', async () => {
    const element = renderInShell(
      '<div data-web-shell-composer><textarea data-web-shell-composer-editor></textarea><div id="fixture-slot"></div></div>',
    );
    const composer = element.querySelector('[data-web-shell-composer-editor]')!;
    await openAndSelect(element, 'second');
    // Reopen the picker inside the retry window: a pending step would
    // focus the composer BEHIND the open menu (a focus fight the trap
    // then yanks back), so pin the composer itself, not the final state.
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const pulledOut = vi.fn();
    composer.addEventListener('focusin', pulledOut);
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('second'))!;
    await act(async () => {
      option.focus();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    composer.removeEventListener('focusin', pulledOut);
    expect(pulledOut).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(option);
    expect(document.activeElement).not.toBe(composer);
  });

  it('stops the watch when the claimed composer is blurred to the background', async () => {
    const element = renderInShell(
      '<div data-web-shell-composer><textarea data-web-shell-composer-editor></textarea><div id="fixture-slot"></div></div>',
    );
    const composer = element.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    await openAndSelect(element, 'second');
    // Wait for the focus to land, then drop it the way a click on an
    // unfocusable area of the transcript does: no focusin anywhere.
    await waitForFocus(composer);
    await act(async () => {
      composer.blur();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(document.activeElement).not.toBe(composer);
  });

  it('cancels the focus watch when the selector unmounts', async () => {
    // The selector owns only the slot. Keep its shell connected so a
    // leaked retry could actually focus the editor after unmount.
    const element = renderInShell(
      '<div data-web-shell-composer><div id="fixture-slot"></div></div>',
    );
    await openAndSelect(element, 'second');
    await act(async () => {
      root?.unmount();
    });
    root = undefined;
    const editor = document.createElement('textarea');
    editor.setAttribute('data-web-shell-composer-editor', '');
    element.querySelector('[data-web-shell-composer]')!.append(editor);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(document.activeElement).not.toBe(editor);
  });

  it('moves focus to the composer after a standalone selection', async () => {
    const onSelectStandalone = vi.fn();
    const element = renderInShell(
      '<div data-web-shell-composer><textarea data-web-shell-composer-editor></textarea><div id="fixture-slot"></div></div>',
      { standaloneSupported: true, onSelectStandalone },
    );
    await openAndSelect(element, 'No workspace');
    expect(onSelectStandalone).toHaveBeenCalledOnce();
    const composer = element.querySelector('[data-web-shell-composer-editor]');
    await waitForFocus(composer);
    expect(document.activeElement).toBe(composer);
  });
});
