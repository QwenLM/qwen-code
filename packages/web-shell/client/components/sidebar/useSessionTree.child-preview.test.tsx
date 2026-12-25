// @vitest-environment jsdom
import { act } from 'react';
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
  const rows = tree.buildRows(items);
  return (
    <div>
      {renderSessionTreeRows(tree, rows, (row, options) => (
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
              aria-controls="row-menu"
              data-row-menu-trigger
            >
              More
            </button>
          )}
        </div>
      ))}
      {menuFor && (
        <div role="menu" id="row-menu" tabIndex={-1}>
          <button type="button" data-menu-item>
            Action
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
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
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

  it('preserves a focused child row inside a shadow root', () => {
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

  it('keeps a focused row pinned while focus is in its menu portal', async () => {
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

    render(updated, false, undefined, undefined, undefined, 'child-4');
    const item = container.querySelector<HTMLElement>('[data-menu-item]')!;
    await act(async () => {
      item.focus();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(item);
    expect(childrenShown()).toContain('child-4');
    expect(container.querySelector('[role="menu"]')).not.toBeNull();

    render(updated);
    await flushTimers();
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).not.toContain('child-4');
    expect(childrenShown()).toContain('child-5');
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
