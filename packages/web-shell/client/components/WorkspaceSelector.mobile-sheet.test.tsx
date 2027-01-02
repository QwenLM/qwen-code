// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { daemonWorkspacePresentation } from '../utils/workspace';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../hooks/useIsTouchComposer';
import { WorkspaceSelector } from './WorkspaceSelector';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const originalMatchMedia = window.matchMedia;

afterEach(async () => {
  window.matchMedia = originalMatchMedia;
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function stubMedia(match: (query: string) => boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: match(query),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function mockCoarseSheetMedia() {
  stubMedia(
    (query) => query === MODEL_SHEET_QUERY || query === TOUCH_COMPOSER_QUERY,
  );
}

function mockWidthOnlySheetMedia() {
  stubMedia((query) => query === MODEL_SHEET_QUERY);
}

function renderSelector(
  overrides: Partial<React.ComponentProps<typeof WorkspaceSelector>> = {},
  portalRoot: HTMLElement | null = null,
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const render = (
    next: Partial<React.ComponentProps<typeof WorkspaceSelector>> = overrides,
  ) => {
    act(() => {
      root?.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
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
                  id: 'secondary',
                  cwd: '/secondary',
                  label: 'secondary',
                  primary: false,
                  trusted: true,
                },
              ]}
              scratchSupported
              existingFolderSupported
              onSelectWorkspace={vi.fn()}
              onCreateScratch={vi.fn()}
              onOpenExistingFolder={vi.fn()}
              {...next}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
  };
  render();
  return { container, rerender: render };
}

describe('WorkspaceSelector mobile sheet edge cases', () => {
  it('includes the host in the trigger aria-label for an idle remote worker', () => {
    stubMedia(() => false);
    const { container: view } = renderSelector({
      workspaces: [
        {
          id: 'remote',
          cwd: 'remote',
          label: 'fastjson2',
          primary: true,
          trusted: true,
          remoteWorker: true,
          executionBadge: 'MacBook Pro',
        },
      ],
      selectedWorkspaceCwd: 'remote',
    });
    const trigger = view.querySelector('button')!;
    expect(trigger.getAttribute('aria-label')).toContain('MacBook Pro');
    expect(trigger.getAttribute('aria-label')).toContain('fastjson2');
  });

  it('keeps a busy remote workspace visible when searching its status suffix', async () => {
    mockCoarseSheetMedia();
    const fillers = Array.from({ length: 5 }, (_, index) => ({
      id: `ws-${index}`,
      cwd: `/repos/p-${index}`,
      label: `plainrepo-${index}`,
      primary: false,
      trusted: true,
    }));
    const { container: view } = renderSelector({
      workspaces: [
        {
          id: 'pw_e3690eef6ced117d',
          cwd: 'pw_e3690eef6ced117d',
          label: 'fastjson2',
          primary: true,
          trusted: true,
          remoteWorker: true,
          executionBadge: 'MacBook Pro',
          executionStatus: { state: 'BUSY', suffix: ' (Busy)' },
        },
        ...fillers,
      ],
    });
    await act(async () =>
      view.querySelector<HTMLButtonElement>('button')!.click(),
    );
    const search = document.querySelector<HTMLInputElement>(
      '[data-testid="workspace-sheet-search"]',
    )!;
    expect(search).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(search, 'Busy');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const items = Array.from(
      document.querySelectorAll(
        '[data-web-shell-workspace-sheet] [role="menuitemradio"]',
      ),
    ).map((item) => item.textContent ?? '');
    expect(items.some((text) => text.includes('fastjson2'))).toBe(true);
    expect(items.some((text) => text.includes('plainrepo'))).toBe(false);
  });

  it.each(['desktop', 'mobile'])(
    'keeps the busy suffix separate on the %s trigger and menu item',
    async (mode) => {
      if (mode === 'mobile') mockCoarseSheetMedia();
      else stubMedia(() => false);
      const host = 'Fixture Worker With A Very Long Name';
      const { container: view } = renderSelector({
        workspaces: [
          {
            id: 'remote',
            cwd: 'remote',
            label: 'Project',
            primary: true,
            trusted: true,
            remoteWorker: true,
            executionBadge: host,
            executionStatus: { state: 'BUSY', suffix: ' (Busy)' },
          },
        ],
      });
      const trigger = view.querySelector('button')!;
      expect(trigger.getAttribute('aria-label')).toContain(`${host} (Busy)`);
      await act(async () => {
        if (mode === 'mobile') trigger.click();
        else
          trigger.dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
          );
      });
      const item = document.querySelector('[role="menuitemradio"]')!;
      for (const row of [trigger, item]) {
        const pill = row.querySelector(
          '[data-workspace-execution="remote-worker"]',
        )!;
        expect(pill.firstElementChild?.textContent).toBe(host);
        expect(pill.lastElementChild?.textContent).toBe(' (Busy)');
      }
    },
  );

  it.each(['desktop', 'mobile'])(
    'shows the SSH destination but selects the daemon cwd on %s',
    async (mode) => {
      if (mode === 'mobile') mockCoarseSheetMedia();
      else stubMedia(() => false);
      const onSelectWorkspace = vi.fn();
      const entry = {
        cwd: '/anchor',
        displayName: 'Production',
        ssh: { host: 'alice@build-box', port: 2222, directory: '/srv/project' },
      };
      const { container: view } = renderSelector({
        workspaces: [
          {
            id: 'prod',
            cwd: entry.cwd,
            primary: false,
            trusted: true,
            ...daemonWorkspacePresentation(entry, 'Local', 'This machine'),
          },
        ],
        selectedWorkspaceCwd: entry.cwd,
        onSelectWorkspace,
      });
      const trigger = view.querySelector('button')!;
      await act(async () => {
        if (mode === 'mobile') trigger.click();
        else
          trigger.dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
          );
      });
      const item = document.querySelector<HTMLElement>(
        '[role="menuitemradio"]',
      )!;
      expect(item.textContent).toContain('Production');
      expect(item.textContent).toContain('alice@build-box');
      expect(item.textContent).not.toContain('This machine');
      expect(item.textContent).not.toContain('/anchor');
      expect(item.title).toBe('alice@build-box:2222:/srv/project');
      if (mode === 'mobile') expect(item.textContent).toContain('/srv/project');
      await act(async () => item.click());
      expect(onSelectWorkspace).toHaveBeenCalledWith('/anchor');
    },
  );

  it('sets touchAction pan-y on DrawerContent and prevents extra host rows from yanking focus back to the trigger', async () => {
    mockCoarseSheetMedia();
    const dialogInput = document.createElement('input');
    document.body.appendChild(dialogInput);
    try {
      const onSelect = vi.fn(() => {
        dialogInput.focus();
      });
      const { container: view } = renderSelector({
        menuItems: [
          {
            key: 'working-dir',
            label: 'Working directory',
            onSelect,
          },
        ],
      });
      const trigger = view.querySelector<HTMLButtonElement>('button')!;
      await act(async () => trigger.click());

      const sheet = document.querySelector<HTMLElement>(
        '[data-web-shell-workspace-sheet]',
      )!;
      expect(sheet).not.toBeNull();
      expect(sheet.style.touchAction).toBe('pan-y');

      const extraRow = Array.from(
        sheet.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
      ).find((button) => button.textContent?.includes('Working directory'))!;
      expect(extraRow).not.toBeNull();
      await act(async () => {
        extraRow.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(onSelect).toHaveBeenCalledOnce();
      expect(
        document.querySelector('[data-web-shell-workspace-sheet]'),
      ).toBeNull();
      expect(document.activeElement).not.toBe(trigger);
      expect(document.activeElement).toBe(dialogInput);

      // Even when the host dialog mounts asynchronously (leaving focus on
      // document.body when onCloseAutoFocus runs), the pointerDismissedRef
      // latch alone must still stop focus from returning to the trigger.
      const asyncSelect = vi.fn();
      const { container: asyncView } = renderSelector({
        menuItems: [
          {
            key: 'async-dialog',
            label: 'Choose directory',
            onSelect: asyncSelect,
          },
        ],
      });
      const asyncTrigger =
        asyncView.querySelector<HTMLButtonElement>('button')!;
      await act(async () => asyncTrigger.click());
      const asyncRow = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-workspace-sheet] button[role="menuitem"]',
        ),
      ).find((button) => button.textContent?.includes('Choose directory'))!;
      await act(async () => {
        asyncRow.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(asyncSelect).toHaveBeenCalledOnce();
      expect(document.activeElement).not.toBe(asyncTrigger);
    } finally {
      dialogInput.remove();
    }
  });

  it('navigates menu items with ArrowDown inside a shadow-root portal and from initial sheet-body focus', async () => {
    mockCoarseSheetMedia();
    const shadowHost = document.createElement('div');
    document.body.appendChild(shadowHost);
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    const portalRoot = document.createElement('div');
    shadowRoot.appendChild(portalRoot);
    try {
      const { container: view } = renderSelector(
        {
          workspaces: [
            { id: 'a', cwd: '/a', label: 'a', primary: true, trusted: true },
            { id: 'b', cwd: '/b', label: 'b', primary: false, trusted: true },
            { id: 'c', cwd: '/c', label: 'c', primary: false, trusted: true },
          ],
        },
        portalRoot,
      );
      await act(async () => {
        view.querySelector<HTMLButtonElement>('button')!.click();
        await Promise.resolve();
      });

      const sheet = portalRoot.querySelector<HTMLElement>(
        '[data-web-shell-workspace-sheet]',
      )!;
      expect(sheet).not.toBeNull();
      const body = sheet.querySelector<HTMLElement>('[tabindex="-1"]')!;
      const rows = Array.from(
        sheet.querySelectorAll<HTMLButtonElement>(
          '[role="menuitemradio"]:not([disabled]), [role="menuitem"]:not([disabled])',
        ),
      );
      expect(rows).toHaveLength(5);

      // Right after opening, focus sits on sheetBody; ArrowDown enters row 0.
      expect(shadowRoot.activeElement).toBe(body);
      await act(async () => {
        body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowDown',
            bubbles: true,
            composed: true,
          }),
        );
      });
      expect(shadowRoot.activeElement).toBe(rows[0]);

      // Inside a shadow root, document.activeElement is the shadow host; only
      // shadow-aware activeElement resolution can advance from row 0 to row 1.
      await act(async () => {
        rows[0]!.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowDown',
            bubbles: true,
            composed: true,
          }),
        );
      });
      expect(shadowRoot.activeElement).toBe(rows[1]);
    } finally {
      shadowHost.remove();
    }
  });

  it('disables untrusted workspace rows in the mobile sheet and refuses clicks on them', async () => {
    mockCoarseSheetMedia();
    const onSelectWorkspace = vi.fn();
    const { container: view } = renderSelector({
      workspaces: [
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
          label: 'locked-repo',
          primary: false,
          trusted: false,
        },
      ],
      onSelectWorkspace,
    });
    await act(async () =>
      view.querySelector<HTMLButtonElement>('button')!.click(),
    );
    const rows = document.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-workspace-sheet] [role="menuitemradio"]',
    );
    expect(rows).toHaveLength(2);
    expect(rows[1]!.disabled).toBe(true);
    await act(async () => rows[1]!.click());
    expect(onSelectWorkspace).not.toHaveBeenCalled();
  });

  it('keeps the sheet and typed search query intact on IME-cancelling Escape and leaves search caret keys alone', async () => {
    mockCoarseSheetMedia();
    const workspaces = Array.from({ length: 5 }, (_, index) => ({
      id: `ws-${index}`,
      cwd: `/repos/project-${index}`,
      label: `project-${index}`,
      primary: index === 0,
      trusted: true,
    }));
    const { container: view } = renderSelector({ workspaces });
    await act(async () =>
      view.querySelector<HTMLButtonElement>('button')!.click(),
    );
    const search = document.querySelector<HTMLInputElement>(
      '[data-testid="workspace-sheet-search"]',
    )!;
    expect(search).not.toBeNull();
    await act(async () => {
      search.focus();
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(search, 'project-2');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(escape, 'isComposing', { value: true });
      search.dispatchEvent(escape);
    });
    expect(
      document.querySelector('[data-web-shell-workspace-sheet]'),
    ).not.toBeNull();
    expect(
      document.querySelector<HTMLInputElement>(
        '[data-testid="workspace-sheet-search"]',
      )!.value,
    ).toBe('project-2');

    // Home/End inside the search field must stay with the input caret.
    await act(async () => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(search);
  });

  it('omits "No results" when an empty catalog has no search query, and drops stale filtering once the search box unmounts', async () => {
    mockCoarseSheetMedia();
    const { container: view, rerender } = renderSelector({
      workspaces: [],
      scratchSupported: true,
      existingFolderSupported: false,
    });
    await act(async () =>
      view.querySelector<HTMLButtonElement>('button')!.click(),
    );
    expect(
      document.querySelector(
        '[data-web-shell-workspace-sheet] [role="status"]',
      ),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="workspace-sheet-new-scratch"]'),
    ).not.toBeNull();

    // Grow catalog to 5+ so search mounts, filter to zero matches, verify status.
    const five = Array.from({ length: 5 }, (_, index) => ({
      id: `ws-${index}`,
      cwd: `/repos/p-${index}`,
      label: `p-${index}`,
      primary: index === 0,
      trusted: true,
    }));
    rerender({ workspaces: five, scratchSupported: true });
    const search = document.querySelector<HTMLInputElement>(
      '[data-testid="workspace-sheet-search"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(search, 'no-such-repo');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      document.querySelector('[data-web-shell-workspace-sheet] [role="status"]')
        ?.textContent,
    ).toBe('No results');

    // Shrink catalog below threshold while open: search unmounts and leftover
    // query must stop filtering the remaining rows.
    rerender({ workspaces: five.slice(0, 2), scratchSupported: true });
    expect(
      document.querySelector('[data-testid="workspace-sheet-search"]'),
    ).toBeNull();
    expect(
      document.querySelectorAll(
        '[data-web-shell-workspace-sheet] [role="menuitemradio"]',
      ),
    ).toHaveLength(2);
  });

  it('keeps search inputs compact in a narrow fine-pointer window (width-only MODEL_SHEET_QUERY)', async () => {
    mockWidthOnlySheetMedia();
    const workspaces = Array.from({ length: 5 }, (_, index) => ({
      id: `ws-${index}`,
      cwd: `/repos/project-${index}`,
      label: `project-${index}`,
      primary: index === 0,
      trusted: true,
    }));
    const { container: view } = renderSelector({ workspaces });
    await act(async () =>
      view.querySelector<HTMLButtonElement>('button')!.click(),
    );
    const search = document.querySelector<HTMLInputElement>(
      '[data-testid="workspace-sheet-search"]',
    )!;
    expect(search).not.toBeNull();
    expect(search.className).not.toContain('h-11');
    expect(search.getAttribute('enterkeyhint')).toBeNull();
  });

  it('keeps the sheet open on Shadow DOM trigger focusin / secondary pointerdown and toggles closed on click', async () => {
    mockCoarseSheetMedia();
    const shadowHost = document.createElement('div');
    document.body.appendChild(shadowHost);
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    const appMount = document.createElement('div');
    const portalRoot = document.createElement('div');
    shadowRoot.appendChild(appMount);
    shadowRoot.appendChild(portalRoot);
    const shadowReactRoot = createRoot(appMount);
    try {
      await act(async () => {
        shadowReactRoot.render(
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <I18nProvider language="en">
              <WorkspaceSelector
                workspaces={[
                  {
                    id: 'a',
                    cwd: '/a',
                    label: 'a',
                    primary: true,
                    trusted: true,
                  },
                  {
                    id: 'b',
                    cwd: '/b',
                    label: 'b',
                    primary: false,
                    trusted: true,
                  },
                ]}
                onSelectWorkspace={vi.fn()}
                onCreateScratch={vi.fn()}
                onOpenExistingFolder={vi.fn()}
              />
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
      const trigger = appMount.querySelector<HTMLButtonElement>('button')!;
      await act(async () => {
        trigger.click();
      });
      // Radix DismissableLayer attaches its document pointerdown listener in
      // a setTimeout(0) macrotask scheduled inside useEffect after commit;
      // yield in a separate act() so the outside-dismiss listener is armed.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(
        portalRoot.querySelector('[data-web-shell-workspace-sheet]'),
      ).not.toBeNull();

      // 1) Keyboard focus returning to the trigger inside a Shadow DOM host
      // (without a preceding pointerdown) retargets event.target to shadowHost;
      // onFocusOutside must match via composedPath() and prevent dismissal.
      await act(async () => {
        trigger.focus();
        trigger.dispatchEvent(
          new FocusEvent('focusin', { bubbles: true, composed: true }),
        );
      });
      expect(
        portalRoot.querySelector('[data-web-shell-workspace-sheet]'),
      ).not.toBeNull();

      // 2) Secondary-button pointerdown bypasses Radix's button===0 deferral
      // and fires onPointerDownOutside synchronously; composedPath() must keep
      // the sheet open instead of dismissing on the trigger itself.
      await act(async () => {
        trigger.dispatchEvent(
          new MouseEvent('pointerdown', {
            button: 2,
            bubbles: true,
            composed: true,
            cancelable: true,
          }),
        );
      });
      expect(
        portalRoot.querySelector('[data-web-shell-workspace-sheet]'),
      ).not.toBeNull();

      // 3) Primary click on the trigger still toggles the sheet closed cleanly.
      await act(async () => {
        trigger.click();
      });
      expect(
        portalRoot.querySelector('[data-web-shell-workspace-sheet]'),
      ).toBeNull();
    } finally {
      await act(async () => shadowReactRoot.unmount());
      shadowHost.remove();
    }
  });
});
