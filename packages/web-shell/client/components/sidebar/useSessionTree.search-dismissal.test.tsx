// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { SessionTreeToggleButton } from './SessionTreeControls';
import { useSessionTree } from './useSessionTree';
import {
  readSessionTreeExpanded,
  writeSessionTreeExpanded,
} from './sessionTree';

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
const childA = makeSession('child-a', { parentSessionId: 'parent' });
const childB = makeSession('child-b', { parentSessionId: 'parent' });

function Harness({
  sessions,
  searchActive,
  activeSessionId,
  onRender,
}: {
  sessions: readonly DaemonSessionSummary[];
  searchActive: boolean;
  activeSessionId?: string;
  onRender?: (rowIds: string[]) => void;
}) {
  const tree = useSessionTree('ws-1', sessions, searchActive, {
    activeSessionId,
  });
  const rows = tree.buildRows(sessions);
  onRender?.(rows.map((row) => row.session.sessionId));
  return (
    <div>
      {rows.map((row) => {
        const options = tree.renderOptions(row);
        return (
          <div key={row.session.sessionId} data-row={row.session.sessionId}>
            <SessionTreeToggleButton
              tree={options}
              className="toggle"
              dotClassName="dot"
            />
          </div>
        );
      })}
    </div>
  );
}

let root: Root;
let container: HTMLDivElement;

function render(
  sessions: readonly DaemonSessionSummary[],
  searchActive: boolean,
  activeSessionId?: string,
  onRender?: (rowIds: string[]) => void,
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <Harness
          sessions={sessions}
          searchActive={searchActive}
          activeSessionId={activeSessionId}
          onRender={onRender}
        />
      </I18nProvider>,
    );
  });
}

function toggle(row: string) {
  return container.querySelector<HTMLButtonElement>(
    `[data-row="${row}"] .toggle`,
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

describe('useSessionTree search-forced expansion', () => {
  it('keeps the active child in preview but never clips search hits', () => {
    const sessions = [
      parent,
      ...Array.from({ length: 54 }, (_, i) =>
        makeSession(`task-${i}`, { parentSessionId: 'parent' }),
      ),
    ];
    render(sessions, false, 'task-47');
    expect(container.querySelectorAll('[data-row]')).toHaveLength(6);
    expect(container.querySelector('[data-row="task-47"]')).not.toBeNull();
    render(sessions, true, 'task-47');
    expect(container.querySelectorAll('[data-row]')).toHaveLength(55);
    render(sessions, false, 'task-47');
    expect(container.querySelectorAll('[data-row]')).toHaveLength(6);
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);
  });

  it('collapses a search-forced parent for the current hit set without persisting expansion', () => {
    render([parent, childA], true);
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();
    expect(toggle('parent').getAttribute('aria-expanded')).toBe('true');

    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect(toggle('parent').getAttribute('aria-expanded')).toBe('false');
    // A collapse-intent click must never add the parent to the stored set.
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);
  });

  it('persists the explicit re-expand of a search-dismissed parent', () => {
    render([parent, childA], true);
    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();

    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual(['parent']);
  });

  it('re-forces a dismissed parent once the search hit set changes', () => {
    render([parent, childA], true);
    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();

    render([parent, childA, childB], true);
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();
    expect(container.querySelector('[data-row="child-b"]')).not.toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);
  });

  it('re-forces the parent in the same commit that changes the hit set', () => {
    const renders: string[][] = [];
    render([parent, childA], true, undefined, (rowIds) => renders.push(rowIds));
    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();

    renders.length = 0;
    render([parent, childA, childB], true, undefined, (rowIds) =>
      renders.push(rowIds),
    );
    expect(renders.length).toBeGreaterThan(0);
    // The stale dismissal must not hide the new hits even for the render
    // before the dismissal-clearing effect runs.
    for (const rowIds of renders) {
      expect(rowIds).toContain('child-a');
      expect(rowIds).toContain('child-b');
    }
  });

  it('keys search dismissals by child hits, not unrelated root results', () => {
    const rootFirst = makeSession('root-first');
    const rootSecond = makeSession('root-second');
    render([parent, childA, rootFirst], true);
    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();

    render([parent, childA, rootSecond], true);
    expect(container.querySelector('[data-row="root-second"]')).not.toBeNull();
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect(toggle('parent').getAttribute('aria-expanded')).toBe('false');
  });

  it('does not resurrect a dismissal when the hit set returns to the dismissed one', () => {
    render([parent, childA], true);
    act(() => toggle('parent').click());

    render([parent, childA, childB], true);
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();

    render([parent, childA], true);
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();
    expect(toggle('parent').getAttribute('aria-expanded')).toBe('true');
  });

  it('re-forces a dismissed parent when a different child of the same parent becomes the hit', () => {
    render([parent, childA], true);
    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();

    // child-b is a new hit: it must not hide behind a parent dismissed for
    // child-a, even though the set of forced parents is unchanged.
    render([parent, childB], true);
    expect(container.querySelector('[data-row="child-b"]')).not.toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);
  });

  it('does not let a search-scoped dismissal outlive the search', () => {
    render([parent, childA], true);
    act(() => toggle('parent').click());

    render([parent, childA], false);
    render([parent, childA], true);
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);
  });

  it('collapses a stored-expanded parent under search and keeps it collapsed afterwards', () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render([parent, childA], true);
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();

    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);

    render([parent, childA], false);
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
  });

  it('keeps a stored-expanded active parent collapsed after search ends', () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render([parent, childA], true, 'child-a');
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();

    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);

    render([parent, childA], false, 'child-a');
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect(toggle('parent').getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps dismissing one search-forced parent from touching another', () => {
    const secondParent = makeSession('parent-2');
    const secondChild = makeSession('child-2', {
      parentSessionId: 'parent-2',
    });
    render([parent, childA, secondParent, secondChild], true);

    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect(container.querySelector('[data-row="child-2"]')).not.toBeNull();
    expect(toggle('parent-2').getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps a stored parent collapsed when the active child is filtered out of search', () => {
    writeSessionTreeExpanded('ws-1', new Set(['parent']));
    render([parent, childB], true, 'child-a');
    expect(container.querySelector('[data-row="child-b"]')).not.toBeNull();

    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-b"]')).toBeNull();

    render([parent, childA, childB], false, 'child-a');
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect(toggle('parent').getAttribute('aria-expanded')).toBe('false');
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);
  });

  it('keeps both simultaneous search dismissals when one parent is re-expanded', () => {
    const otherParent = makeSession('other-parent');
    const otherChild = makeSession('other-child', {
      parentSessionId: 'other-parent',
    });
    render([parent, otherParent, childA, otherChild], true);

    expect(container.querySelector('[data-row="other-parent"]')).not.toBeNull();
    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    act(() => toggle('other-parent').click());
    expect(container.querySelector('[data-row="other-child"]')).toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);

    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();
    expect(container.querySelector('[data-row="other-child"]')).toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual(['parent']);
  });

  it('keeps the active parent dismissed when another stored parent is collapsed', () => {
    const otherParent = makeSession('other-parent');
    const otherChild = makeSession('other-child', {
      parentSessionId: 'other-parent',
    });
    writeSessionTreeExpanded('ws-1', new Set(['other-parent']));
    render([parent, otherParent, childA, otherChild], false, 'child-a');
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();

    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    act(() => toggle('other-parent').click());

    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect(toggle('parent').getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-row="other-child"]')).toBeNull();

    act(() => toggle('other-parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect(toggle('parent').getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-row="other-child"]')).not.toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual(['other-parent']);
  });

  it('keeps two stored parents collapsed after their search dismissals expire', () => {
    const otherParent = makeSession('other-parent');
    const otherChild = makeSession('other-child', {
      parentSessionId: 'other-parent',
    });
    writeSessionTreeExpanded('ws-1', new Set(['parent', 'other-parent']));
    render([parent, otherParent, childA, otherChild], true, 'child-a');

    act(() => toggle('parent').click());
    act(() => toggle('other-parent').click());
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);

    render([parent, otherParent, childA, otherChild], false, 'child-a');
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect(container.querySelector('[data-row="other-child"]')).toBeNull();
  });

  it('lets the active child re-expand once the search ends instead of inheriting a session-scoped dismissal', () => {
    // The collapsed parent is the active session's own parent. A click under
    // search must record only the search dismissal, so the automatic parent
    // expansion comes back when the search clears.
    render([parent, childA], true, 'child-a');
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();

    act(() => toggle('parent').click());
    expect(container.querySelector('[data-row="child-a"]')).toBeNull();
    expect([...readSessionTreeExpanded('ws-1')]).toEqual([]);

    render([parent, childA], false, 'child-a');
    expect(container.querySelector('[data-row="child-a"]')).not.toBeNull();
    expect(toggle('parent').getAttribute('aria-expanded')).toBe('true');
  });
});
