// @vitest-environment jsdom
import { act, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { useSessionTree } from './useSessionTree';
import { writeSessionTreeExpanded } from './sessionTree';
import { renderSessionTreeRows } from './SessionTreeControls';

function makeSession(
  sessionId: string,
  patch: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/w',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    displayName: sessionId,
    ...patch,
  };
}

const parent = makeSession('parent');
const other = makeSession('other');
const children = Array.from({ length: 6 }, (_, i) =>
  makeSession(`child-${i}`, { parentSessionId: 'parent' }),
);
const sessions = [parent, other, ...children];

function Harness({
  items,
  searchActive,
  activeSessionId,
  isTouchActions,
  inputFor,
  menuFor,
}: {
  items: readonly DaemonSessionSummary[];
  searchActive: boolean;
  activeSessionId?: string;
  isTouchActions?: boolean;
  inputFor?: string;
  menuFor?: string;
}) {
  const tree = useSessionTree('ws-1', items, searchActive, {
    activeSessionId,
    isTouchActions,
  });
  const [openMenuFor, setOpenMenuFor] = useState<string | null>(null);
  let menuOpenChange: ((open: boolean) => void) | undefined;
  const rows = tree.buildRows(items);
  return (
    <div data-web-shell-sidebar-body="">
      {renderSessionTreeRows(tree, rows, (row, options) => {
        if (menuFor === row.session.sessionId) {
          menuOpenChange = options.onRowMenuOpenChange;
        }
        return (
          <div
            tabIndex={0}
            data-row={row.session.sessionId}
            data-depth={row.depth}
            onFocus={
              options.onRowFocus
                ? (event) => options.onRowFocus?.(event.currentTarget)
                : undefined
            }
            onBlur={
              options.onRowBlur
                ? (event) => {
                    const next = event.relatedTarget;
                    if (
                      !(next instanceof Node) ||
                      !event.currentTarget.contains(next)
                    ) {
                      options.onRowBlur?.();
                    }
                  }
                : undefined
            }
          >
            {inputFor === row.session.sessionId && <input data-edit-input />}
            {menuFor === row.session.sessionId && (
              <button
                type="button"
                id="row-menu-trigger"
                aria-controls="row-menu"
                data-row-menu-trigger
                onClick={() => {
                  setOpenMenuFor(row.session.sessionId);
                  options.onRowMenuOpenChange?.(true);
                }}
              >
                More
              </button>
            )}
          </div>
        );
      })}
      {menuFor && openMenuFor === menuFor && (
        <div
          role="menu"
          id="row-menu"
          aria-labelledby="row-menu-trigger"
          tabIndex={-1}
        >
          <button type="button" data-menu-item>
            Action
          </button>
          <button
            type="button"
            data-menu-close
            onClick={() => {
              setOpenMenuFor(null);
              menuOpenChange?.(false);
            }}
          >
            Close
          </button>
        </div>
      )}
    </div>
  );
}

let root: Root;
let container: HTMLDivElement;

function treeView(
  items: readonly DaemonSessionSummary[],
  searchActive = false,
  activeSessionId?: string,
  isTouchActions?: boolean,
  inputFor?: string,
  menuFor?: string,
) {
  return (
    <I18nProvider language="en">
      <Harness
        items={items}
        searchActive={searchActive}
        activeSessionId={activeSessionId}
        isTouchActions={isTouchActions}
        inputFor={inputFor}
        menuFor={menuFor}
      />
    </I18nProvider>
  );
}

async function flushTimers() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function render(
  items: readonly DaemonSessionSummary[],
  searchActive = false,
  activeSessionId?: string,
  isTouchActions?: boolean,
  inputFor?: string,
  menuFor?: string,
) {
  act(() => {
    root.render(
      treeView(
        items,
        searchActive,
        activeSessionId,
        isTouchActions,
        inputFor,
        menuFor,
      ),
    );
  });
}

function childrenShown() {
  return [...container.querySelectorAll<HTMLElement>('[data-depth="1"]')].map(
    (row) => row.dataset.row,
  );
}

function disclosure() {
  return container.querySelector<HTMLButtonElement>(
    '[data-web-shell-child-preview]',
  )!;
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('sidebar child session preview', () => {
  it('shows three children on touch and expands the remainder on demand', () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions, false, undefined, true);
    expect(childrenShown()).toEqual(['child-0', 'child-1', 'child-2']);
    expect(disclosure().textContent).toBe('Show 3 more');
    act(() => disclosure().click());
    expect(childrenShown()).toHaveLength(6);
    expect(disclosure().textContent).toBe('Collapse');
  });

  it('resets full disclosure after switching away from an auto-expanded parent', () => {
    render(sessions, false, 'child-5');
    expect(childrenShown()).toHaveLength(5);
    act(() => disclosure().click());
    expect(childrenShown()).toHaveLength(6);

    render(sessions, false, 'other');
    expect(childrenShown()).toHaveLength(0);

    render(sessions, false, 'child-5');
    expect(childrenShown()).toHaveLength(5);
    expect(disclosure().textContent).toBe('Show 1 more');
  });

  it('resets full disclosure after a search round trip hides the family', () => {
    render(sessions, false, 'child-5');
    act(() => disclosure().click());
    expect(childrenShown()).toHaveLength(6);

    render([other], true, 'child-5');
    expect(childrenShown()).toHaveLength(0);

    render(sessions, false, 'child-5');
    expect(childrenShown()).toHaveLength(5);
    expect(disclosure().textContent).toBe('Show 1 more');
  });

  it('resets full disclosure after a persisted family is hidden or shrinks', () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions);
    act(() => disclosure().click());
    expect(childrenShown()).toHaveLength(6);

    render([other]);
    expect(childrenShown()).toHaveLength(0);
    render(sessions);
    expect(childrenShown()).toHaveLength(5);
    expect(disclosure().textContent).toBe('Show 1 more');

    act(() => disclosure().click());
    render([parent, other, ...children.slice(0, 5)]);
    expect(childrenShown()).toHaveLength(5);
    expect(
      container.querySelector('[data-web-shell-child-preview]'),
    ).toBeNull();
    render(sessions);
    expect(childrenShown()).toHaveLength(5);
    expect(disclosure().textContent).toBe('Show 1 more');
  });

  it('keeps a focused child visible when a status update changes the preview', async () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions);
    const focused = container.querySelector<HTMLElement>(
      '[data-row="child-4"]',
    )!;
    act(() => focused.focus());
    expect(document.activeElement).toBe(focused);

    const updated = sessions.map((session) =>
      session.sessionId === 'child-5'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    render(updated);
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).toContain('child-4');
    expect(childrenShown()).toContain('child-5');
    expect(document.activeElement).toBe(focused);

    act(() => focused.blur());
    await flushTimers();
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).not.toContain('child-4');
    expect(childrenShown()).toContain('child-5');
  });

  it('recalculates the preview immediately when focus moves between children', () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions);
    act(() =>
      container.querySelector<HTMLElement>('[data-row="child-4"]')!.focus(),
    );
    const updated = sessions.map((session) =>
      session.sessionId === 'child-5'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    render(updated);
    expect(childrenShown()).toContain('child-4');
    const next = container.querySelector<HTMLElement>('[data-row="child-0"]')!;
    act(() => next.focus());
    expect(document.activeElement).toBe(next);
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).not.toContain('child-4');
    expect(childrenShown()).toContain('child-5');
  });

  it('drops a focus pin when the focused element is removed without a blur event', async () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions);
    const focused = container.querySelector<HTMLElement>(
      '[data-row="child-4"]',
    )!;
    act(() => focused.focus());
    const input = document.createElement('input');
    focused.appendChild(input);
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
    act(() => input.remove());
    expect(document.activeElement).toBe(document.body);

    const updated = sessions.map((session) =>
      session.sessionId === 'child-5'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    render(updated);
    await flushTimers();
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).not.toContain('child-4');
    expect(childrenShown()).toContain('child-5');
  });

  it('drops a focus pin when the surface unmounts and remounts', () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions);
    act(() =>
      container.querySelector<HTMLElement>('[data-row="child-4"]')!.focus(),
    );
    render([other]);
    const updated = sessions.map((session) =>
      session.sessionId === 'child-5'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    render(updated);
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).not.toContain('child-4');
    expect(childrenShown()).toContain('child-5');
  });

  it('drops a focus pin after a missing parent flattens its child and focus leaves', async () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions);
    act(() =>
      container.querySelector<HTMLElement>('[data-row="child-4"]')!.focus(),
    );
    render([other, ...children]);
    const flat = container.querySelector<HTMLElement>('[data-row="child-4"]')!;
    expect(flat.dataset.depth).toBe('0');
    act(() => flat.blur());
    await flushTimers();
    const updated = sessions.map((session) =>
      session.sessionId === 'child-5'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    render(updated);
    await flushTimers();
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).not.toContain('child-4');
    expect(childrenShown()).toContain('child-5');
  });

  it('drops a focus pin removed by React in the same commit', async () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions, false, undefined, undefined, 'child-4');
    const input =
      container.querySelector<HTMLInputElement>('[data-edit-input]')!;
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
    const updated = sessions.map((session) =>
      session.sessionId === 'child-5'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    render(updated);
    await flushTimers();
    expect(document.activeElement).toBe(document.body);
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).not.toContain('child-4');
    expect(childrenShown()).toContain('child-5');
  });

  it('scrolls a focused disclosure button back into view after toggling', () => {
    const scrollIntoView = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollIntoView',
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollIntoView,
      configurable: true,
      writable: true,
    });
    try {
      writeSessionTreeExpanded('ws-1', new Set(['parent']));
      render(sessions);
      const button = disclosure();
      act(() => button.focus());
      expect(document.activeElement).toBe(button);
      act(() => button.click());
      expect(childrenShown()).toHaveLength(6);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      scrollIntoView.mockClear();
      act(() => button.click());
      expect(childrenShown()).toHaveLength(5);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      scrollIntoView.mockClear();
      render([...sessions]);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      if (descriptor) {
        Object.defineProperty(
          HTMLElement.prototype,
          'scrollIntoView',
          descriptor,
        );
      } else {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown })
          .scrollIntoView;
      }
    }
  });

  it('only restores a focused disclosure pushed out by layout, not user scrolling', async () => {
    const box = (top: number, height: number) =>
      ({
        top,
        bottom: top + height,
        left: 0,
        right: 300,
        width: 300,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    let scrollerTop = 100;
    let scrollerHeight = 200;
    const buttonHeight = 20;
    let contentTop = 750;
    let scrollTop = 600;
    let scrollHeight = 1000;
    const scrolledTargets: unknown[] = [];
    const scrollIntoView = vi.fn(function (this: HTMLElement) {
      scrolledTargets.push(this);
      const margin = parseFloat(this.style.scrollMarginBlockStart) || 0;
      if (contentTop - margin < scrollTop) {
        scrollTop = contentTop - margin;
      } else if (contentTop + buttonHeight > scrollTop + scrollerHeight) {
        scrollTop = contentTop + buttonHeight - scrollerHeight;
      }
      scrollTop = Math.min(
        Math.max(0, scrollHeight - scrollerHeight),
        Math.max(0, scrollTop),
      );
    });
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollIntoView',
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollIntoView,
      configurable: true,
      writable: true,
    });
    try {
      writeSessionTreeExpanded('ws-1', new Set(['parent']));
      render(sessions);
      const scroller = container.querySelector<HTMLElement>(
        '[data-web-shell-sidebar-body]',
      )!;
      Object.defineProperty(scroller, 'scrollTop', {
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
        configurable: true,
      });
      Object.defineProperty(scroller, 'scrollHeight', {
        get: () => scrollHeight,
        configurable: true,
      });
      scroller.getBoundingClientRect = () => box(scrollerTop, scrollerHeight);
      const button = disclosure();
      button.getBoundingClientRect = () =>
        box(scrollerTop + contentTop - scrollTop, buttonHeight);
      const buttonVisible = () => {
        const top = scrollerTop + contentTop - scrollTop;
        return (
          top + buttonHeight > scrollerTop && top < scrollerTop + scrollerHeight
        );
      };

      act(() => button.focus());
      // Expanding pushes the focused button below the viewport; it must
      // scroll back into view (same contract as keyboard toggling).
      contentTop = 1350;
      scrollHeight = 1600;
      act(() => button.click());
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrolledTargets[0]).toBe(button);
      expect(scrollTop).toBe(1170);
      expect(buttonVisible()).toBe(true);

      scrollIntoView.mockClear();
      render([...sessions]);
      expect(scrollIntoView).not.toHaveBeenCalled();

      // The user scrolls back to the top while the list also grows in the
      // same render (e.g. a new session arrives). Do not pull the viewport
      // back to the focused button.
      scrollTop = 0;
      scrollHeight = 1700;
      render([...sessions]);
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(scrollTop).toBe(0);
      expect(buttonVisible()).toBe(false);

      render([...sessions]);
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(scrollTop).toBe(0);

      // Scrolling back to the disclosure records it as visible.
      scrollTop = 1170;
      render([...sessions]);
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(buttonVisible()).toBe(true);

      // Partial scroll anchoring moves the content more than scrollTop;
      // the layout push still restores the focused button.
      scrollIntoView.mockClear();
      contentTop = 1650;
      scrollHeight = 1900;
      scrollTop = 1370;
      render([...sessions]);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollTop).toBe(1470);
      expect(buttonVisible()).toBe(true);

      // Layout above shrinks and pushes the button above the viewport.
      scrollIntoView.mockClear();
      contentTop = 1000;
      render([...sessions]);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollTop).toBe(1000);
      expect(buttonVisible()).toBe(true);

      // A user scroll opposite to content growth keeps the user's position.
      scrollIntoView.mockClear();
      scrollTop = 500;
      contentTop = 1800;
      render([...sessions]);
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(scrollTop).toBe(500);
      expect(buttonVisible()).toBe(false);

      // Scrolling the button back into view records it as visible.
      scrollHeight = 3000;
      scrollTop = 1700;
      render([...sessions]);
      expect(buttonVisible()).toBe(true);

      // A same-direction layout shift smaller than the user's scroll still
      // leaves the scroll in charge.
      scrollIntoView.mockClear();
      scrollTop = 2200;
      contentTop = 1900;
      render([...sessions]);
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(scrollTop).toBe(2200);

      // A shrinking layout shift larger than an upward user scroll restores
      // the focused button (negative-direction magnitude).
      scrollHeight = 3000;
      scrollTop = 600;
      contentTop = 640;
      render([...sessions]);
      expect(buttonVisible()).toBe(true);
      scrollIntoView.mockClear();
      contentTop = 340;
      scrollTop = 400;
      render([...sessions]);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollTop).toBe(340);
      expect(buttonVisible()).toBe(true);

      // Moving and shrinking the scroller itself while the user scrolls must
      // not look like content movement.
      scrollIntoView.mockClear();
      scrollTop = 1700;
      contentTop = 1800;
      render([...sessions]);
      expect(buttonVisible()).toBe(true);
      scrollerTop = 140;
      scrollerHeight = 80;
      scrollTop = 1710;
      render([...sessions]);
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(scrollTop).toBe(1710);
      scrollerTop = 100;
      scrollerHeight = 200;

      // A layout shift can hide the button inside the scroller's bounds.
      scroller.setAttribute('data-web-shell-workspace-section', '');
      const header = document.createElement('div');
      header.setAttribute('data-web-shell-workspace-header-sticky', '');
      header.getBoundingClientRect = () => box(scrollerTop, 44);
      scroller.prepend(header);
      scrollTop = 1700;
      contentTop = 1800;
      render([...sessions]);
      scrollIntoView.mockClear();
      contentTop = 1710;
      render([...sessions]);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(button.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        header.getBoundingClientRect().bottom,
      );

      // Losing focus resets the tracked state: a later layout shift while
      // unfocused and a fresh focus do not scroll.
      scrollTop = 1700;
      contentTop = 1800;
      render([...sessions]);
      expect(buttonVisible()).toBe(true);
      act(() => button.blur());
      await flushTimers();
      render([...sessions]);
      scrollIntoView.mockClear();
      contentTop = 2500;
      render([...sessions]);
      expect(scrollIntoView).not.toHaveBeenCalled();
      act(() => button.focus());
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      if (descriptor) {
        Object.defineProperty(
          HTMLElement.prototype,
          'scrollIntoView',
          descriptor,
        );
      } else {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown })
          .scrollIntoView;
      }
    }
  });

  it('does not scroll when a background update changes the hidden count while focused', () => {
    const scrollIntoView = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollIntoView',
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollIntoView,
      configurable: true,
      writable: true,
    });
    try {
      writeSessionTreeExpanded('ws-1', new Set(['parent']));
      render(sessions);
      const button = disclosure();
      expect(button.textContent).toBe('Show 1 more');
      act(() => button.focus());
      scrollIntoView.mockClear();

      render([
        ...sessions,
        makeSession('child-6', { parentSessionId: 'parent' }),
      ]);
      expect(disclosure().textContent).toBe('Show 2 more');
      expect(document.activeElement).toBe(button);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      if (descriptor) {
        Object.defineProperty(
          HTMLElement.prototype,
          'scrollIntoView',
          descriptor,
        );
      } else {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown })
          .scrollIntoView;
      }
    }
  });

  it('preserves a focused child row inside a shadow root', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowContainer = document.createElement('div');
    shadow.appendChild(shadowContainer);
    const shadowRoot = createRoot(shadowContainer);
    try {
      writeSessionTreeExpanded('ws-1', new Set(['parent']));
      act(() => shadowRoot.render(treeView(sessions)));
      const focused = shadowContainer.querySelector<HTMLElement>(
        '[data-row="child-4"]',
      )!;
      act(() => focused.focus());
      expect(shadow.activeElement).toBe(focused);
      expect(document.activeElement).not.toBe(focused);

      const updated = sessions.map((session) =>
        session.sessionId === 'child-5'
          ? { ...session, hasActivePrompt: true }
          : session,
      );
      act(() => shadowRoot.render(treeView(updated)));
      await flushTimers();
      expect(shadow.activeElement).toBe(focused);
      const shown = [
        ...shadowContainer.querySelectorAll<HTMLElement>('[data-depth="1"]'),
      ].map((row) => row.dataset.row);
      expect(shown).toHaveLength(5);
      expect(shown).toContain('child-4');
      expect(shown).toContain('child-5');
    } finally {
      act(() => shadowRoot.unmount());
      host.remove();
    }
  });

  it('preserves a focused child row inside a closed shadow root', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'closed' });
    const shadowContainer = document.createElement('div');
    shadow.appendChild(shadowContainer);
    const shadowRoot = createRoot(shadowContainer);
    try {
      writeSessionTreeExpanded('ws-1', new Set(['parent']));
      act(() => shadowRoot.render(treeView(sessions)));
      const focused = shadowContainer.querySelector<HTMLElement>(
        '[data-row="child-4"]',
      )!;
      act(() => focused.focus());
      expect(shadow.activeElement).toBe(focused);
      expect(host.shadowRoot).toBeNull();

      const updated = sessions.map((session) =>
        session.sessionId === 'child-5'
          ? { ...session, hasActivePrompt: true }
          : session,
      );
      act(() => shadowRoot.render(treeView(updated)));
      await flushTimers();
      const shown = [
        ...shadowContainer.querySelectorAll<HTMLElement>('[data-depth="1"]'),
      ].map((row) => row.dataset.row);
      expect(shown).toHaveLength(5);
      expect(shown).toContain('child-4');
      expect(shown).toContain('child-5');
    } finally {
      act(() => shadowRoot.unmount());
      host.remove();
    }
  });

  it('preserves a focused row inside a closed shadow root with a nested open menu shadow root', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const outer = host.attachShadow({ mode: 'closed' });
    const shadowContainer = document.createElement('div');
    outer.appendChild(shadowContainer);
    const innerHost = document.createElement('div');
    outer.appendChild(innerHost);
    const inner = innerHost.attachShadow({ mode: 'open' });
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.id = 'row-menu';
    const item = document.createElement('button');
    item.type = 'button';
    menu.appendChild(item);
    inner.appendChild(menu);
    const shadowRoot = createRoot(shadowContainer);
    try {
      writeSessionTreeExpanded('ws-1', new Set(['parent']));
      act(() =>
        shadowRoot.render(
          treeView(sessions, false, undefined, undefined, undefined, 'child-4'),
        ),
      );
      const focused = shadowContainer.querySelector<HTMLElement>(
        '[data-row="child-4"]',
      )!;
      act(() => focused.focus());
      act(() => item.focus());
      expect(outer.activeElement).toBe(innerHost);
      expect(inner.activeElement).toBe(item);
      expect(document.activeElement).toBe(host);
      await flushTimers();
      const updated = sessions.map((session) =>
        session.sessionId === 'child-5'
          ? { ...session, hasActivePrompt: true }
          : session,
      );
      act(() =>
        shadowRoot.render(
          treeView(updated, false, undefined, undefined, undefined, 'child-4'),
        ),
      );
      await flushTimers();
      const shown = [
        ...shadowContainer.querySelectorAll<HTMLElement>('[data-depth="1"]'),
      ].map((row) => row.dataset.row);
      expect(shown).toHaveLength(5);
      expect(shown).toContain('child-4');
    } finally {
      act(() => shadowRoot.unmount());
      host.remove();
    }
  });

  it('keeps a focused row pinned while focus is in its menu portal and clears when focus leaves', async () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions, false, undefined, undefined, undefined, 'child-4');
    act(() =>
      container.querySelector<HTMLElement>('[data-row="child-4"]')!.focus(),
    );
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.id = 'row-menu';
    const item = document.createElement('button');
    item.type = 'button';
    menu.appendChild(item);
    document.body.appendChild(menu);
    try {
      act(() => item.focus());
      expect(document.activeElement).toBe(item);
      await flushTimers();
      const updated = sessions.map((session) =>
        session.sessionId === 'child-5'
          ? { ...session, hasActivePrompt: true }
          : session,
      );
      render(updated, false, undefined, undefined, undefined, 'child-4');
      await flushTimers();
      expect(childrenShown()).toContain('child-4');
      expect(menu.isConnected).toBe(true);

      menu.remove();
      render(updated);
      await flushTimers();
      expect(childrenShown()).toHaveLength(5);
      expect(childrenShown()).not.toContain('child-4');
      expect(childrenShown()).toContain('child-5');
    } finally {
      menu.remove();
    }
  });

  it('pins an unfocused row while its mouse-opened menu stays open', async () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions, false, undefined, undefined, undefined, 'child-4');
    expect(document.activeElement).not.toBe(
      container.querySelector('[data-row="child-4"]'),
    );
    act(() =>
      container.querySelector<HTMLElement>('[data-row-menu-trigger]')!.click(),
    );
    expect(container.querySelector('[role="menu"]')).not.toBeNull();

    const updated = sessions.map((session) =>
      ['child-0', 'child-1', 'child-2', 'child-3', 'child-5'].includes(
        session.sessionId,
      )
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    render(updated, false, undefined, undefined, undefined, 'child-4');
    await flushTimers();
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).toContain('child-4');
    expect(childrenShown()).not.toContain('child-5');
    expect(container.querySelector('[role="menu"]')).not.toBeNull();

    act(() =>
      container.querySelector<HTMLElement>('[data-menu-close]')!.click(),
    );
    render(updated);
    await flushTimers();
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).not.toContain('child-4');
    expect(childrenShown()).toContain('child-5');
  });

  it('keeps a focused row pinned while focus is in a nested submenu', async () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions, false, undefined, undefined, undefined, 'child-4');
    act(() =>
      container.querySelector<HTMLElement>('[data-row="child-4"]')!.focus(),
    );
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.id = 'row-menu';
    const subTrigger = document.createElement('button');
    subTrigger.type = 'button';
    subTrigger.setAttribute('aria-controls', 'sub-menu');
    const submenu = document.createElement('div');
    submenu.setAttribute('role', 'menu');
    submenu.id = 'sub-menu';
    const item = document.createElement('button');
    item.type = 'button';
    item.dataset.submenuItem = '';
    submenu.appendChild(item);
    menu.appendChild(subTrigger);
    document.body.append(menu, submenu);
    try {
      act(() => item.focus());
      expect(document.activeElement).toBe(item);
      await flushTimers();
      const updated = sessions.map((session) =>
        session.sessionId === 'child-5'
          ? { ...session, hasActivePrompt: true }
          : session,
      );
      render(updated, false, undefined, undefined, undefined, 'child-4');
      await flushTimers();
      expect(childrenShown()).toContain('child-4');
    } finally {
      menu.remove();
      submenu.remove();
    }
  });

  it('keeps a focused row pinned while a closing menu still holds focus', async () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions, false, undefined, undefined, undefined, 'child-4');
    act(() =>
      container.querySelector<HTMLElement>('[data-row="child-4"]')!.focus(),
    );
    const trigger = container.querySelector<HTMLElement>(
      '[data-row-menu-trigger]',
    )!;
    trigger.removeAttribute('aria-controls');
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.id = 'row-menu';
    menu.setAttribute('aria-labelledby', 'row-menu-trigger');
    const item = document.createElement('button');
    item.type = 'button';
    menu.appendChild(item);
    document.body.appendChild(menu);
    try {
      act(() => item.focus());
      expect(document.activeElement).toBe(item);
      await flushTimers();
      const updated = sessions.map((session) =>
        session.sessionId === 'child-5'
          ? { ...session, hasActivePrompt: true }
          : session,
      );
      render(updated, false, undefined, undefined, undefined, 'child-4');
      await flushTimers();
      expect(childrenShown()).toContain('child-4');
    } finally {
      menu.remove();
    }
  });

  it('keeps a focused row pinned while focus is in a menu portaled in a shadow root', async () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render(sessions, false, undefined, undefined, undefined, 'child-4');
    act(() =>
      container.querySelector<HTMLElement>('[data-row="child-4"]')!.focus(),
    );
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.id = 'row-menu';
    const item = document.createElement('button');
    item.type = 'button';
    menu.appendChild(item);
    shadow.appendChild(menu);
    try {
      act(() => item.focus());
      expect(shadow.activeElement).toBe(item);
      expect(document.activeElement).toBe(host);
      await flushTimers();
      const updated = sessions.map((session) =>
        session.sessionId === 'child-5'
          ? { ...session, hasActivePrompt: true }
          : session,
      );
      render(updated, false, undefined, undefined, undefined, 'child-4');
      await flushTimers();
      expect(childrenShown()).toContain('child-4');
    } finally {
      host.remove();
    }
  });

  it('resets full disclosure before a synchronous reopen of the family', () => {
    render(sessions, false, 'child-5');
    act(() => disclosure().click());
    expect(childrenShown()).toHaveLength(6);
    act(() => {
      flushSync(() => root.render(treeView(sessions, false, 'other')));
      flushSync(() => root.render(treeView(sessions, false, 'child-5')));
    });
    expect(childrenShown()).toHaveLength(5);
    expect(disclosure().textContent).toBe('Show 1 more');
  });
});
