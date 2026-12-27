// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  SessionActionSheet,
  type SessionActionSheetGroupPicker,
  type SessionActionSheetItem,
  type SessionActionSheetProps,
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
  session?: DaemonSessionSummary;
  actions: SessionActionSheetItem[];
  groupPicker?: SessionActionSheetGroupPicker;
  onOpenChange?: (open: boolean) => void;
  onRefreshPr?: SessionActionSheetProps['onRefreshPr'];
  prActions?: SessionActionSheetProps['prActions'];
  watchStatus?: SessionActionSheetProps['watchStatus'];
  details?: SessionActionSheetProps['details'];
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
            session={props.session ?? baseSession}
            label={(props.session ?? baseSession).displayName!}
            time="2m ago"
            completedUnread={false}
            watchStatus={props.watchStatus}
            onRefreshPr={props.onRefreshPr}
            prActions={props.prActions}
            details={props.details}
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
  it('keeps terminal and malformed PR bindings readable without offering refresh', () => {
    const onRefreshPr = vi.fn();
    renderSheet({
      actions: [],
      onRefreshPr,
      session: {
        ...baseSession,
        prs: [
          {
            number: 43,
            url: 'https://github.com/example/repo/pull/43',
            state: 'closed',
          },
          {
            number: 99,
            url: 'https://',
            state: 'open',
          },
          {
            number: 44,
            url: 'https://github.com/example/repo/pull/44',
            state: 'merged',
          },
        ],
      },
    });

    expect(portalRoot.textContent).toContain('#99');
    expect(portalRoot.textContent).not.toContain('#43');
    expect(portalRoot.textContent).not.toContain('#44');
    const toggle = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-terminal-toggle]',
    );
    expect(toggle?.textContent).toBe('Merged / closed PRs (2)');
    act(() => {
      toggle?.click();
    });
    expect(portalRoot.textContent).toContain('#43');
    expect(portalRoot.textContent).toContain('#44');
    for (const number of [43, 99, 44]) {
      expect(
        portalRoot.querySelector(`button[aria-label="Refresh PR #${number}"]`),
      ).toBeNull();
    }
    expect(onRefreshPr).not.toHaveBeenCalled();
  });

  it('keeps the disabled reason out of the touch action button accessible name', () => {
    renderSheet({
      actions: [
        {
          id: 'split',
          label: 'Add to Split View',
          disabled: true,
          disabledTitle: 'This session is already open in Split View',
          onSelect: vi.fn(),
        },
      ],
    });
    const button = screen.getByRole('button', {
      name: 'Add to Split View',
      exact: true,
    });
    const reason = button.querySelector(
      '[data-web-shell-action-disabled-reason]',
    );
    expect(reason?.textContent).toBe(
      'This session is already open in Split View',
    );
    expect(reason?.getAttribute('aria-hidden')).toBe('true');
  });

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

  it('shows a primary conclusion and complete decision metadata for every bound PR', () => {
    const session: DaemonSessionSummary = {
      ...baseSession,
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-01T10:00:00Z',
            commentsObservedAt: '2026-12-01T10:00:00Z',
            headSha: 'a'.repeat(40),
            checks: 'failing',
            failingChecks: ['CI / unit'],
            failingChecksTotal: 2,
            pendingChecks: ['CI / browser'],
            pendingChecksTotal: 3,
            reviewDecision: 'approved',
          },
        },
        {
          number: 43,
          url: 'https://github.com/example/repo/pull/43',
          state: 'open',
          activity: {
            observedAt: '2026-12-01T10:01:00Z',
            commentsObservedAt: '2026-12-01T10:01:00Z',
            headSha: 'b'.repeat(40),
            checks: 'pending',
            pendingChecks: ['CI / lint'],
            reviewDecision: 'review_required',
          },
        },
      ],
    };
    renderSheet({ actions: [], session });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const primaries = sheet.querySelectorAll(
      '[data-web-shell-session-pr-primary]',
    );
    expect(
      Array.from(primaries).map((item) =>
        item.getAttribute('data-web-shell-session-pr-primary'),
      ),
    ).toEqual(['ci_pending', 'ci']);
    expect(sheet.textContent).toContain('Checks failing (2)');
    expect(sheet.textContent).toContain('Checks pending (3)');
    expect(sheet.textContent).toContain('CI / browser');
    expect(sheet.textContent).toContain('Remote head aaaaaaa');
    expect(sheet.textContent).toContain('Remote head bbbbbbb');
    expect(sheet.textContent).toContain('Synced');
    for (const primary of primaries) {
      expect(primary.querySelector('a')).toBeNull();
    }
  });

  it('keeps the sheet and old snapshot while a refresh is busy or fails', async () => {
    const session: DaemonSessionSummary = {
      ...baseSession,
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-01T10:00:00Z',
            commentsObservedAt: '2026-12-01T10:00:00Z',
            headSha: 'a'.repeat(40),
            checks: 'pending',
            pendingChecks: ['CI / browser'],
          },
        },
        {
          number: 44,
          url: 'https://github.com/example/repo/pull/44',
          state: 'merged',
        },
      ],
    };
    let release = () => {};
    const request = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onOpenChange = vi.fn();
    const onRefreshPr = vi.fn(() => request);
    renderSheet({ actions: [], session, onOpenChange, onRefreshPr });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh PR #42' }));
    const busy = screen.getByRole('button', {
      name: 'Refreshing PR #42',
    });
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(busy).toHaveProperty('disabled', true);
    expect(onRefreshPr).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42 }),
    );

    await act(async () => {
      release();
      await request;
    });
    onRefreshPr.mockRejectedValueOnce(new Error('offline'));
    const ready = await screen.findByRole('button', {
      name: 'Refresh PR #42',
    });
    fireEvent.click(ready);
    expect(
      await screen.findByText(
        /Refresh failed\. Showing the previous snapshot\. offline/,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Remote head aaaaaaa/)).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Refresh PR #44' })).toBeNull();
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

  it('skips empty groups and shows the current group and busy reason', () => {
    renderSheet({
      showDetails: false,
      actions: [
        { id: 'delete', label: 'Delete', destructive: true, onSelect: vi.fn() },
        {
          id: 'group',
          label: 'Group',
          trailingLabel: 'Work',
          onSelect: vi.fn(),
        },
        {
          id: 'copyLink',
          label: 'Copy link',
          disabled: true,
          onSelect: vi.fn(),
        },
      ],
    });
    expect(screen.getAllByRole('group').map((el) => el.textContent)).toEqual([
      'Copy linkAction in progress',
      'GroupWork',
      'Delete',
    ]);
    expect(screen.getAllByRole('separator')).toHaveLength(2);
    expect(
      screen
        .getByRole('button', { name: 'Delete' })
        .classList.contains('text-destructive'),
    ).toBe(true);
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

  it('navigates into the Pull requests subpage, returns via Back, and hands off Bind PR after close', async () => {
    vi.useFakeTimers();
    try {
      const onWatch = vi.fn();
      const onBind = vi.fn();
      const onOpenChange = vi.fn();
      renderSheet({
        onOpenChange,
        actions: [
          {
            id: 'group',
            label: 'Group',
            trailingLabel: 'Work',
            trailingColor: 'green',
            opensGroupSubpage: true,
            onSelect: vi.fn(),
          },
          {
            id: 'pullRequests',
            label: 'Pull requests',
            trailingLabel: '#20284 +1',
            subpageId: 'pullRequests',
            subActions: [
              {
                key: 'p1',
                id: 'autofixStart',
                label: 'Watch and fix PR #20284 in this session',
                onSelect: onWatch,
              },
              {
                key: 'p2',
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
          {
            id: 'archive',
            label: 'Archive',
            disabled: true,
            disabledTitle: 'The current session cannot be archived',
            onSelect: vi.fn(),
          },
        ],
      });

      const dot = portalRoot.querySelector(
        '[data-web-shell-action-trailing-color="green"]',
      );
      expect(dot?.className).toContain('size-2');
      const archiveBtn = screen.getByRole('button', {
        name: 'Archive',
        exact: true,
      });
      expect(archiveBtn.className).toContain('items-start');

      const prBtn = screen.getByRole('button', {
        name: /Pull requests.*#20284 \+1/,
      });
      act(() => {
        fireEvent.click(prBtn);
      });
      const subMenu = portalRoot.querySelector('[role="menu"]');
      expect(subMenu?.getAttribute('aria-label')).toBe('Pull requests');
      expect(
        Array.from(
          subMenu!.querySelectorAll('[role="menuitem"]'),
          (n) => n.textContent,
        ),
      ).toEqual([
        'Watch and fix PR #20284 in this session',
        'PR #20281 watch (Watching)',
        'Bind PR',
      ]);
      expect(subMenu!.querySelectorAll('[role="separator"]')).toHaveLength(1);

      act(() => {
        fireEvent.click(screen.getByRole('button', { name: 'back' }));
      });
      expect(portalRoot.querySelector('[role="menu"]')).toBeNull();

      act(() => {
        fireEvent.click(
          screen.getByRole('button', { name: /Pull requests.*#20284 \+1/ }),
        );
      });
      act(() => {
        fireEvent.click(
          screen.getByRole('menuitem', { name: 'Bind PR', exact: true }),
        );
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(onBind).not.toHaveBeenCalled();
      act(() => {
        vi.runAllTimers();
      });
      expect(onBind).toHaveBeenCalledOnce();
      expect(onWatch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps subpage focus on the user-selected item across unrelated parent re-renders', async () => {
    const onLoad = vi.fn().mockResolvedValue(true);
    let bumpParent = () => {};
    function Wrapper() {
      const [, setTick] = useState(0);
      bumpParent = () => setTick((tick) => tick + 1);
      return (
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionActionSheet
              open
              onOpenChange={vi.fn()}
              session={baseSession}
              label={baseSession.displayName!}
              time="2m ago"
              completedUnread={false}
              showDetails={false}
              actions={[
                {
                  id: 'group',
                  label: 'Group',
                  opensGroupSubpage: true,
                  onSelect: vi.fn(),
                },
              ]}
              groupPicker={{
                loading: false,
                groups: [{ id: 'g1', name: 'Work', color: 'blue' }],
                colorOptions: ['red', 'blue'],
                selectedGroupId: null,
                selectedColor: null,
                onLoad,
                onAssignGroup: vi.fn(),
                onAssignColor: vi.fn(),
                onCreateGroup: vi.fn(),
              }}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>
      );
    }
    act(() => {
      root.render(<Wrapper />);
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
    // Let the one-shot subpage focus rAF land, then move focus to the third item.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    const items = Array.from(
      sheet.querySelectorAll<HTMLElement>(
        '[role="menuitemradio"], [role="menuitem"]',
      ),
    );
    expect(items.length).toBeGreaterThan(2);
    // The one-shot focus still lands on the first item when the subpage opens.
    expect(document.activeElement).toBe(items[0]);
    act(() => {
      items[2].focus();
    });
    expect(document.activeElement).toBe(items[2]);

    // An unrelated parent update rebuilds the subpages record; focus must stay.
    act(() => {
      bumpParent();
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(document.activeElement).toBe(items[2]);
  });

  it('isolates per-subpage loading so a pending Group load does not disable Pull requests', async () => {
    let releaseLoad = (_loaded: boolean) => {};
    const onLoad = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          releaseLoad = resolve;
        }),
    );
    const onWatch = vi.fn();
    renderSheet({
      actions: [
        {
          id: 'group',
          label: 'Group',
          opensGroupSubpage: true,
          onSelect: vi.fn(),
        },
        {
          id: 'pullRequests',
          label: 'Pull requests',
          subpageId: 'pullRequests',
          subActions: [
            {
              key: 'p1',
              id: 'autofixStart',
              label: 'Watch and fix PR #1 in this session',
              onSelect: onWatch,
            },
            {
              key: 'p2',
              id: 'autofixOpen',
              label: 'PR #2 watch (Watching)',
              onSelect: vi.fn(),
            },
          ],
          onSelect: vi.fn(),
        },
      ],
      groupPicker: {
        loading: false,
        groups: [],
        colorOptions: ['red'],
        selectedGroupId: null,
        selectedColor: null,
        onLoad,
        onAssignGroup: vi.fn(),
        onAssignColor: vi.fn(),
        onCreateGroup: vi.fn(),
      },
    });

    const groupButton = screen.getByRole('button', {
      name: 'Group',
      exact: true,
    });
    await act(async () => {
      groupButton.click();
      await Promise.resolve();
    });
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(groupButton).toHaveProperty('disabled', true);
    expect(
      groupButton.querySelector('[data-web-shell-action-disabled-reason]')
        ?.textContent,
    ).toBe('Action in progress');

    // The synchronous Pull requests subpage must stay usable during the load.
    const prButton = screen.getByRole('button', {
      name: 'Pull requests',
      exact: true,
    });
    expect(prButton).toHaveProperty('disabled', false);
    act(() => {
      prButton.click();
    });
    expect(
      portalRoot.querySelector('[role="menu"]')?.getAttribute('aria-label'),
    ).toBe('Pull requests');

    // A stale Group load resolving later must not yank navigation back.
    await act(async () => {
      releaseLoad(true);
      await Promise.resolve();
    });
    expect(
      portalRoot.querySelector('[role="menu"]')?.getAttribute('aria-label'),
    ).toBe('Pull requests');
  });

  it('forwards prActions into mobile sheet PR details and omits controls when capability is off', () => {
    const prUrl = 'https://github.com/example/repo/pull/42';
    const sessionWithActionablePr: DaemonSessionSummary = {
      ...baseSession,
      prs: [
        {
          number: 42,
          url: prUrl,
          state: 'open',
          activity: {
            observedAt: '2026-12-13T11:00:00Z',
            headSha: 'a'.repeat(40),
            mergeable: 'mergeable',
            mergeStateStatus: 'behind',
            reviewDecision: 'changes_requested',
          },
        },
      ],
    };

    renderSheet({
      actions: [],
      session: sessionWithActionablePr,
      prActions: {
        updateBranch: vi.fn(async () => ({ updated: true, message: 'ok' })),
        listBlockingReviews: vi.fn(async () => ({
          state: 'open',
          reviews: [],
        })),
        dismissReview: vi.fn(async (_pr, reviewId) => ({
          dismissed: true,
          reviewId,
        })),
      },
    });
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-update-branch="${prUrl}"]`,
      ),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-dismiss-review="${prUrl}"]`,
      ),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${prUrl}"]`,
      ),
    ).toBeNull();

    // Without prActions (capability off), controls are omitted.
    renderSheet({
      actions: [],
      session: sessionWithActionablePr,
      prActions: undefined,
    });
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-update-branch="${prUrl}"]`,
      ),
    ).toBeNull();
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-dismiss-review="${prUrl}"]`,
      ),
    ).toBeNull();
  });

  it('composes watchStatus alongside custom details without dropping either', () => {
    renderSheet({
      actions: [],
      watchStatus: 'Overdue',
      details: <div data-testid="custom-sheet-detail">Extra detail</div>,
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-watch-status]')
        ?.textContent,
    ).toBe('Overdue');
    expect(
      portalRoot.querySelector('[data-testid="custom-sheet-detail"]')
        ?.textContent,
    ).toBe('Extra detail');

    renderSheet({
      actions: [],
      details: <div data-testid="custom-sheet-detail">Only detail</div>,
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-watch-status]'),
    ).toBeNull();
    expect(
      portalRoot.querySelector('[data-testid="custom-sheet-detail"]')
        ?.textContent,
    ).toBe('Only detail');
  });
});
