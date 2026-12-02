// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  SessionActionSheet,
  type SessionActionSheetGroupPicker,
  type SessionActionSheetItem,
} from './SessionActionSheet';

let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let root: Root;

const baseSession: DaemonSessionSummary = {
  sessionId: 'sess-mobile-001',
  workspaceCwd: '/repo/demo',
  displayName: 'Fix touch sidebar menu on iPad',
  updatedAt: '2026-11-28T10:00:00Z',
  clientCount: 1,
  branch: { name: 'feat/touch-sidebar' },
  prs: [
    {
      number: 42,
      url: 'https://github.com/example/repo/pull/42',
      state: 'open',
    },
  ],
};

beforeEach(() => {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  portalRoot.remove();
});

function renderSheet(props: {
  open?: boolean;
  showDetails?: boolean;
  actions: SessionActionSheetItem[];
  groupPicker?: SessionActionSheetGroupPicker;
  onOpenChange?: (open: boolean) => void;
}) {
  function Wrapper() {
    const [open, setOpen] = useState(props.open ?? true);
    return (
      <I18nProvider initialLanguage="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <SessionActionSheet
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              props.onOpenChange?.(next);
            }}
            session={baseSession}
            label={baseSession.displayName!}
            time="2m ago"
            completedUnread={false}
            showDetails={props.showDetails ?? true}
            actions={props.actions}
            groupPicker={props.groupPicker}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    );
  }
  act(() => {
    root.render(<Wrapper />);
  });
}

describe('SessionActionSheet', () => {
  it('renders embedded session details and action items inside the portal root', () => {
    const onPin = vi.fn();
    const onDelete = vi.fn();
    renderSheet({
      actions: [
        { id: 'pin', label: 'Pin', onSelect: onPin },
        {
          id: 'delete',
          label: 'Delete',
          destructive: true,
          opensDialog: true,
          onSelect: onDelete,
        },
      ],
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain('Fix touch sidebar menu on iPad');
    expect(sheet?.textContent).toContain('/repo/demo');
    expect(sheet?.textContent).toContain('feat/touch-sidebar');
    expect(sheet?.textContent).toContain('sess-mobile-001');
    expect(sheet?.textContent).toContain('#42');
    expect(
      sheet?.querySelector('[data-web-shell-session-id-copy]'),
    ).not.toBeNull();

    const pinButton = Array.from(sheet!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Pin'),
    );
    expect(pinButton).toBeDefined();
    act(() => {
      pinButton!.click();
    });
    expect(onPin).toHaveBeenCalledTimes(1);
  });

  it('navigates to the in-sheet group picker and assigns group or color', async () => {
    const onAssignGroup = vi.fn();
    const onAssignColor = vi.fn();
    const onCreateGroup = vi.fn();
    const onLoad = vi.fn().mockResolvedValue(true);

    renderSheet({
      actions: [
        {
          id: 'group',
          label: 'Group',
          opensGroupSubpage: true,
          onSelect: () => undefined,
        },
      ],
      groupPicker: {
        loading: false,
        groups: [{ id: 'g1', name: 'Work', color: 'blue' }],
        colorOptions: ['red', 'blue'],
        selectedGroupId: null,
        selectedColor: null,
        onLoad,
        onAssignGroup,
        onAssignColor,
        onCreateGroup,
      },
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const groupButton = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Group'),
    )!;

    await act(async () => {
      groupButton.click();
      await Promise.resolve();
    });

    expect(onLoad).toHaveBeenCalledTimes(1);
    const workItem = Array.from(
      sheet.querySelectorAll('[role="menuitemradio"]'),
    ).find((el) => el.textContent?.includes('Work')) as HTMLButtonElement;
    expect(workItem).toBeDefined();

    act(() => {
      workItem.click();
    });
    expect(onAssignGroup).toHaveBeenCalledWith('g1');
  });

  it('hands off dialog-opening actions cleanly when closing', async () => {
    vi.useFakeTimers();
    try {
      const onRename = vi.fn();
      const onOpenChange = vi.fn();
      renderSheet({
        onOpenChange,
        actions: [
          {
            id: 'rename',
            label: 'Rename',
            opensDialog: true,
            onSelect: onRename,
          },
        ],
      });

      const sheet = portalRoot.querySelector(
        '[data-web-shell-session-action-sheet]',
      )!;
      const renameButton = Array.from(sheet.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('Rename'),
      )!;

      act(() => {
        renameButton.click();
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);

      act(() => {
        vi.runAllTimers();
      });
      expect(onRename).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores focus to the triggering element on Escape even when returnFocusEl clears on close', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Trigger';
    document.body.appendChild(trigger);

    function Controlled() {
      const [targetEl, setTargetEl] = useState<HTMLElement | null>(trigger);
      return (
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionActionSheet
              open={targetEl !== null}
              onOpenChange={(next) => {
                if (!next) setTargetEl(null);
              }}
              session={baseSession}
              label={baseSession.displayName!}
              time="2m ago"
              completedUnread={false}
              showDetails={false}
              actions={[{ id: 'pin', label: 'Pin', onSelect: vi.fn() }]}
              returnFocusEl={targetEl}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>
      );
    }

    act(() => {
      root.render(<Controlled />);
    });

    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet).not.toBeNull();
    expect(sheet.style.touchAction).toBe('pan-y');

    await act(async () => {
      sheet.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).toBeNull();
    // Focus restoration is queued by the close effect and its timer.
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
    trigger.remove();
  });

  it('renders disabled reasons visibly for disabled standard and destructive items', () => {
    renderSheet({
      actions: [
        {
          id: 'archive',
          label: 'Archive',
          disabled: true,
          disabledTitle: 'Cannot archive the active session',
          onSelect: vi.fn(),
        },
        {
          id: 'delete',
          label: 'Delete',
          destructive: true,
          disabled: true,
          disabledTitle: 'Stop the active turn before deleting',
          onSelect: vi.fn(),
        },
      ],
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const reasons = Array.from(
      sheet.querySelectorAll('[data-web-shell-action-disabled-reason]'),
    ).map((el) => el.textContent);
    expect(reasons).toEqual([
      'Cannot archive the active session',
      'Stop the active turn before deleting',
    ]);
  });

  it('pins the closed-state handoff rules on the sheet and its overlay', () => {
    renderSheet({
      actions: [
        { id: 'pin', label: 'Pin', onSelect: vi.fn() },
        { id: 'delete', label: 'Delete', destructive: true, onSelect: vi.fn() },
      ],
    });

    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    const overlay = portalRoot.querySelector<HTMLElement>(
      '[data-slot="drawer-overlay"]',
    )!;
    expect(sheet.getAttribute('data-state')).toBe('open');

    // Derived from the rendered classes rather than asserted verbatim so a
    // wholesale class rename cannot silently drop the handoff behavior.
    const closedStateClasses = (el: HTMLElement) =>
      el.className
        .split(/\s+/)
        .filter((cls) => /^data-\[state=closed\]:/.test(cls));
    const sheetClosedRules = closedStateClasses(sheet);
    const overlayClosedRules = closedStateClasses(overlay);

    // A closing sheet must stop hit-testing immediately, and drop behind modal
    // dialogs, so a dialog it hands off to is interactive on the same gesture.
    expect(
      sheetClosedRules.some((cls) => cls.endsWith(':pointer-events-none')),
    ).toBe(true);
    const sheetClosedZ = sheetClosedRules.find((cls) =>
      /^data-\[state=closed\]:z-\[calc\(/.test(cls),
    );
    const sheetOpenZ = sheet.className
      .split(/\s+/)
      .find((cls) => /^z-\[calc\(/.test(cls));
    expect(sheetClosedZ).toBeDefined();
    expect(sheetOpenZ).toBeDefined();
    expect(sheetClosedZ).toMatch(/-1\)\]$/);
    expect(sheetOpenZ).toMatch(/\+2\)\]$/);

    // The overlay is the full-viewport layer behind the sheet; the same rules
    // are required there or the closing overlay still eats the dialog's taps.
    expect(
      overlayClosedRules.some((cls) => cls.endsWith(':pointer-events-none')),
    ).toBe(true);
    expect(
      overlayClosedRules.some((cls) =>
        /^data-\[state=closed\]:z-\[calc\(/.test(cls),
      ),
    ).toBe(true);
  });
});
