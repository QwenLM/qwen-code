/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, useLayoutEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { writeSessionTreeExpanded } from './sessionTree';
import { useSessionTree } from './useSessionTree';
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

function box(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 200,
    width: 200,
    x: 0,
    y: top,
    toJSON: () => ({}),
  };
}

const parent = makeSession('parent');
const other = makeSession('other');

function FocusClaimer() {
  const inputRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);
  return <input ref={inputRef} data-claim-focus="" />;
}

function Harness({
  items,
  activeSessionId,
  isTouchActions,
  autoFocusInput,
  onRender,
  storageId = 'ws-1',
}: {
  items: readonly DaemonSessionSummary[];
  activeSessionId?: string;
  isTouchActions?: boolean;
  autoFocusInput?: boolean;
  onRender?: (focusedParentId: string | null) => void;
  storageId?: string;
}) {
  const tree = useSessionTree(storageId, items, false, {
    activeSessionId,
    isTouchActions,
  });
  onRender?.(tree.focusedDisclosureParentId);
  const rows = tree.buildRows(items);
  return (
    <div data-web-shell-sidebar-body="" data-web-shell-workspace-section="">
      {autoFocusInput && <FocusClaimer />}
      {renderSessionTreeRows(tree, rows, (row) => (
        <div
          tabIndex={0}
          data-row={row.session.sessionId}
          data-depth={row.depth}
        />
      ))}
    </div>
  );
}

describe('sidebar child session incremental disclosure', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  });

  const render = (
    items: readonly DaemonSessionSummary[],
    options: {
      activeSessionId?: string;
      isTouchActions?: boolean;
      autoFocusInput?: boolean;
      onRender?: (focusedParentId: string | null) => void;
      storageId?: string;
    } = {},
  ) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <Harness items={items} {...options} />
        </I18nProvider>,
      );
    });
  };

  const childrenShown = () =>
    Array.from(container.querySelectorAll<HTMLElement>('[data-depth="1"]')).map(
      (el) => el.dataset.row,
    );

  const disclosure = () =>
    container.querySelector<HTMLButtonElement>(
      '[data-web-shell-child-preview]',
    )!;

  it('returns focus and a late active child to the touch preview mid-batch', () => {
    const items = [
      parent,
      ...Array.from({ length: 103 }, (_, i) =>
        makeSession(`child-${i}`, { parentSessionId: 'parent' }),
      ),
    ];
    render(items, { activeSessionId: 'child-102', isTouchActions: true });
    const more = disclosure();
    expect(childrenShown()).toEqual(['child-0', 'child-1', 'child-102']);
    for (const count of [13, 23]) {
      act(() => more.click());
      expect(childrenShown()).toHaveLength(count);
      expect(childrenShown()).toContain('child-102');
    }
    const reset = more.nextElementSibling as HTMLButtonElement;
    expect(reset.getAttribute('aria-label')).toBe(
      'Collapse · parent · 103 sub-sessions',
    );
    act(() => reset.focus());
    act(() => reset.click());
    expect(document.activeElement).toBe(more);
    expect(childrenShown()).toEqual(['child-0', 'child-1', 'child-102']);
    expect(more.nextElementSibling).toBeNull();
  });

  it('stops at hidden continuation rows and labels the next batch', () => {
    const items = [
      parent,
      ...Array.from({ length: 5 }, (_, i) =>
        makeSession(`approval-${i}`, {
          parentSessionId: 'parent',
          isWaitingForPermission: true,
        }),
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        makeSession(`continuation-${i}`, {
          parentSessionId: 'parent',
          needsContinuation: true,
        }),
      ),
      ...Array.from({ length: 12 }, (_, i) =>
        makeSession(`idle-${i}`, { parentSessionId: 'parent' }),
      ),
    ];
    render(items, { activeSessionId: 'approval-0' });
    expect(childrenShown()).toHaveLength(5);
    expect(disclosure().textContent).toBe(
      'Show 3 more · Continue execution needed: 3',
    );
    act(() => disclosure().click());
    expect(childrenShown()).toHaveLength(8);
    expect(disclosure().textContent).toBe('Show 10 more');
    const reset = disclosure().nextElementSibling as HTMLButtonElement;
    expect(reset.getAttribute('aria-label')).toBe(
      'Collapse · parent · 20 sub-sessions',
    );
    act(() => reset.click());
    expect(childrenShown()).toHaveLength(5);
    expect(disclosure().textContent).toBe(
      'Show 3 more · Continue execution needed: 3',
    );
  });

  it('keeps a fully revealed family expanded as new children arrive', () => {
    const initial = [
      parent,
      ...Array.from({ length: 6 }, (_, i) =>
        makeSession(`child-${i}`, { parentSessionId: 'parent' }),
      ),
    ];
    render(initial, { activeSessionId: 'child-0' });
    expect(childrenShown()).toHaveLength(5);
    act(() => disclosure().click());
    expect(childrenShown()).toHaveLength(6);
    expect(disclosure().textContent).toBe('Collapse');
    expect(disclosure().nextElementSibling).toBeNull();

    const grown = [
      ...initial,
      makeSession('child-6', {
        parentSessionId: 'parent',
        hasActivePrompt: true,
      }),
    ];
    render(grown, { activeSessionId: 'child-0' });
    expect(childrenShown()).toHaveLength(7);
    expect(disclosure().textContent).toBe('Collapse');
    expect(disclosure().nextElementSibling).toBeNull();
    act(() => disclosure().click());
    expect(childrenShown()).toHaveLength(5);
  });

  it('resets the temporary child count when the storage scope changes', () => {
    const items = [
      parent,
      ...Array.from({ length: 20 }, (_, i) =>
        makeSession(`child-${i}`, { parentSessionId: 'parent' }),
      ),
    ];
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    writeSessionTreeExpanded('ws-2', new Set(['parent']));
    render(items, { storageId: 'ws-1' });
    expect(childrenShown()).toHaveLength(5);
    act(() => disclosure().click());
    expect(childrenShown()).toHaveLength(15);
    render(items, { storageId: 'ws-2' });
    expect(childrenShown()).toHaveLength(5);
    expect(disclosure().textContent).toBe('Show 10 more');
  });

  it('restores a focused secondary collapse button on layout push and on shrink handoff', () => {
    const items = [
      parent,
      ...Array.from({ length: 20 }, (_, i) =>
        makeSession(`child-${i}`, { parentSessionId: 'parent' }),
      ),
    ];
    let scrollTop = 0;
    let contentTop = 80;
    const scrolledTargets: HTMLElement[] = [];
    const scrollIntoView = vi.fn(function (this: HTMLElement) {
      scrolledTargets.push(this);
    });
    const original = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollIntoView',
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollIntoView,
      configurable: true,
      writable: true,
    });
    try {
      render(items, { activeSessionId: 'child-0' });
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
      scroller.getBoundingClientRect = () => box(100, 200);
      const header = document.createElement('div');
      header.setAttribute('data-web-shell-workspace-header-sticky', '');
      header.getBoundingClientRect = () => box(100, 44);
      scroller.prepend(header);

      const more = disclosure();
      more.getBoundingClientRect = () => box(100 + contentTop - scrollTop, 20);
      act(() => more.click());
      const reset = more.nextElementSibling as HTMLButtonElement;
      reset.getBoundingClientRect = () => box(100 + contentTop - scrollTop, 20);

      act(() => reset.focus());
      scrollIntoView.mockClear();
      contentTop = 360;
      render([...items], { activeSessionId: 'child-0' });
      expect(scrolledTargets.at(-1)).toBe(reset);
      expect(reset.style.scrollMarginBlockStart).toBe('48px');

      // Moving reset back into view, then simultaneously shrinking the family
      // and pulling the disclosure behind the sticky header must hand focus to
      // the primary button and scroll it clear of the header.
      contentTop = 80;
      render([...items], { activeSessionId: 'child-0' });
      scrolledTargets.length = 0;
      contentTop = 20;
      render(items.slice(0, 16), { activeSessionId: 'child-0' });
      expect(document.activeElement).toBe(more);
      expect(scrolledTargets.at(-1)).toBe(more);
      expect(more.style.scrollMarginBlockStart).toBe('48px');
    } finally {
      if (original)
        Object.defineProperty(
          HTMLElement.prototype,
          'scrollIntoView',
          original,
        );
      else
        delete (HTMLElement.prototype as { scrollIntoView?: unknown })
          .scrollIntoView;
    }
  });

  it('does not steal focus on secondary collapse unmount when another element owns focus', () => {
    const items = [
      parent,
      ...Array.from({ length: 20 }, (_, i) =>
        makeSession(`child-${i}`, { parentSessionId: 'parent' }),
      ),
      other,
    ];
    render(items, { activeSessionId: 'child-0' });
    const more = disclosure();
    act(() => more.click());
    const reset = more.nextElementSibling as HTMLButtonElement;
    const otherRow =
      container.querySelector<HTMLElement>('[data-row="other"]')!;
    act(() => reset.focus());
    act(() => otherRow.focus());
    render([...items.slice(0, 16), other], { activeSessionId: 'child-0' });
    expect(document.activeElement).toBe(otherRow);
  });

  it('does not override a same-commit focus claim when secondary collapse unmounts', () => {
    const items = [
      parent,
      ...Array.from({ length: 20 }, (_, i) =>
        makeSession(`child-${i}`, { parentSessionId: 'parent' }),
      ),
      other,
    ];
    render(items, { activeSessionId: 'child-0' });
    const more = disclosure();
    act(() => more.click());
    const reset = more.nextElementSibling as HTMLButtonElement;
    act(() => reset.focus());
    expect(document.activeElement).toBe(reset);
    render([...items.slice(0, 16), other], {
      activeSessionId: 'child-0',
      autoFocusInput: true,
    });
    expect(document.activeElement).toBe(
      container.querySelector('[data-claim-focus]'),
    );
  });

  it('does not re-render the host when focus moves between sibling disclosure buttons', () => {
    const items = [
      parent,
      ...Array.from({ length: 20 }, (_, i) =>
        makeSession(`child-${i}`, { parentSessionId: 'parent' }),
      ),
    ];
    const renders: Array<string | null> = [];
    render(items, {
      activeSessionId: 'child-0',
      onRender: (id) => renders.push(id),
    });
    const more = disclosure();
    act(() => more.click());
    const reset = more.nextElementSibling as HTMLButtonElement;
    act(() => more.focus());
    expect(renders.at(-1)).toBe('parent');
    const countAfterPrimaryFocus = renders.length;
    act(() => reset.focus());
    act(() => more.focus());
    expect(renders).toHaveLength(countAfterPrimaryFocus);
  });
});
