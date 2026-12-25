// @vitest-environment jsdom
import { Fragment, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { useSessionTree } from './useSessionTree';
import { writeSessionTreeExpanded } from './sessionTree';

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
}: {
  items: readonly DaemonSessionSummary[];
  searchActive: boolean;
  activeSessionId?: string;
  isTouchActions?: boolean;
}) {
  const tree = useSessionTree('ws-1', items, searchActive, {
    activeSessionId,
    isTouchActions,
  });
  const rows = tree.buildRows(items);
  return (
    <div>
      {rows.map((row) => {
        const options = tree.renderOptions(row);
        return (
          <Fragment key={row.session.sessionId}>
            <div
              tabIndex={0}
              data-row={row.session.sessionId}
              data-depth={row.depth}
              onFocus={options.onRowFocus}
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
            />
            {row.disclosure && (
              <button
                data-expand-all={row.disclosure.parentId}
                aria-expanded={row.disclosure.hidden === 0}
                onClick={() => tree.toggleAll(row.disclosure.parentId)}
              >
                {row.disclosure.hidden === 0
                  ? 'Collapse'
                  : `Show ${row.disclosure.hidden} more`}
              </button>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

let root: Root;
let container: HTMLDivElement;

function render(
  items: readonly DaemonSessionSummary[],
  searchActive = false,
  activeSessionId?: string,
  isTouchActions?: boolean,
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <Harness
          items={items}
          searchActive={searchActive}
          activeSessionId={activeSessionId}
          isTouchActions={isTouchActions}
        />
      </I18nProvider>,
    );
  });
}

function childrenShown() {
  return [...container.querySelectorAll<HTMLElement>('[data-depth="1"]')].map(
    (row) => row.dataset.row,
  );
}

function disclosure(parentId = 'parent') {
  return container.querySelector<HTMLButtonElement>(
    `[data-expand-all="${parentId}"]`,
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

  it('keeps a focused child visible when a status update changes the preview', () => {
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
    render(updated);
    expect(childrenShown()).toHaveLength(5);
    expect(childrenShown()).not.toContain('child-4');
  });
});
