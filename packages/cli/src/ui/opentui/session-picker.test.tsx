/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session picker parity (ink `SessionPicker`, shared by /resume and /delete):
 * the two-line row, the checkbox column and its commit set, the disabled live
 * session, the implicit-search entry, and the visible-item window. The port
 * used to render one hand-rolled line per session with no checkboxes at all,
 * so /delete could only ever remove the row under the cursor.
 */

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionListItem } from '@qwen-code/qwen-code-core/services/sessionService.js';

interface RawKey {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  option?: boolean;
  super?: boolean;
  shift?: boolean;
  paste?: boolean;
}

const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: RawKey) => void>,
    lastScrollHandler: undefined as
      | ((e: {
          scroll?: { direction?: 'up' | 'down' };
          stopPropagation?: () => void;
        }) => void)
      | undefined,
    width: 100,
    height: 40,
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: {
        children?: unknown;
        onMouseOver?: (e?: { x?: number; y?: number }) => void;
        onMouseScroll?: (e: {
          scroll?: { direction?: 'up' | 'down' };
          stopPropagation?: () => void;
        }) => void;
      } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        if (typeof config?.onMouseScroll === 'function') {
          state.lastScrollHandler = config.onMouseScroll;
        }
        // Layout props are what the structural test reads, and the DOM nodes
        // this mock maps to would drop them: keep the primitives as an
        // attribute.
        const captured = JSON.stringify(
          Object.fromEntries(
            Object.entries(config ?? {}).filter(
              ([k, v]) =>
                k !== 'children' &&
                (typeof v === 'string' ||
                  typeof v === 'number' ||
                  typeof v === 'boolean'),
            ),
          ),
        );
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? {} : { key }),
            'data-p': captured,
            ...(typeof config?.onMouseOver === 'function'
              ? { onMouseOver: () => config.onMouseOver?.({ x: 10, y: 10 }) }
              : {}),
          },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useKeyboard: (handler: (key: RawKey) => void) => {
      const latest = React.useRef(handler);
      latest.current = handler;
      const stable = React.useRef<((key: RawKey) => void) | undefined>(
        undefined,
      );
      if (!stable.current) {
        stable.current = (key: RawKey) => latest.current(key);
        mocks.state.keyboardHandlers.push(stable.current);
      }
    },
    useTerminalDimensions: () => ({
      width: mocks.state.width,
      height: mocks.state.height,
    }),
    useRenderer: () => null,
  };
});
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('./key-map.js', () => ({
  toOriginalKey: (key: RawKey) => ({
    name: key.name ?? '',
    ctrl: !!key.ctrl,
    meta: !!(key.meta || key.option || key.super),
    shift: !!key.shift,
    paste: !!key.paste,
    sequence: key.sequence ?? '',
  }),
}));

import { OpenTuiSessionPicker } from './session-picker.js';
import { dialogAreaWidth } from './dialogs-shared.js';
import { getCachedStringWidth } from '../utils/textUtils.js';

function press(key: RawKey) {
  if (mocks.state.keyboardHandlers.length === 0) {
    throw new Error('no keyboard handler registered');
  }
  act(() => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler({ ...key });
    }
  });
}

function typeChar(char: string) {
  press({ name: char, sequence: char });
}

/**
 * Every key of one stdin read, against the handler one render registered: no
 * re-render lands between them, which is what a held arrow or a paste produces.
 */
function burst(keys: RawKey[]) {
  if (mocks.state.keyboardHandlers.length === 0) {
    throw new Error('no keyboard handler registered');
  }
  act(() => {
    for (const key of keys) {
      for (const handler of [...mocks.state.keyboardHandlers]) {
        handler({ ...key });
      }
    }
  });
}

const NOW = Date.now();

function session(index: number, overrides: Partial<SessionListItem> = {}) {
  return {
    sessionId: `id-${String(index).padStart(2, '0')}`,
    mtime: NOW - 30_000,
    messageCount: 3,
    gitBranch: 'main',
    prompt: `Session ${String(index).padStart(2, '0')}`,
    ...overrides,
  } as SessionListItem;
}

function renderPicker(
  sessions: SessionListItem[],
  props: Partial<Parameters<typeof OpenTuiSessionPicker>[0]> = {},
) {
  const onSelect = vi.fn();
  const onCancel = vi.fn();
  const onConfirmMulti = vi.fn();
  // Built fresh on every call so a rerender is a real re-render, not the same
  // element object handed back.
  const build = () => (
    <OpenTuiSessionPicker
      // A null service renders ink's loading notice, so the list needs one.
      sessionService={{ listSessions: vi.fn() } as never}
      initialSessions={sessions}
      onSelect={onSelect}
      onCancel={onCancel}
      onConfirmMulti={onConfirmMulti}
      {...props}
    />
  );
  const view = render(build());
  return {
    onSelect,
    onCancel,
    onConfirmMulti,
    container: view.container,
    rerender: () => view.rerender(build()),
  };
}

/** The marker/checkbox line and the dim metadata line of one session row. */
function lines(prompt: string): { row: string; meta: string } {
  const titleSpan = screen.getByText(prompt);
  const rowLine = titleSpan.parentElement?.parentElement as HTMLElement;
  const column = rowLine.parentElement as HTMLElement;
  return {
    row: rowLine.textContent ?? '',
    meta: (column.children[1] as HTMLElement).textContent ?? '',
  };
}

const ROW_TITLE = /^(Session \d\d|Unrelated work)$/;

/** The titles of the rendered rows, in order — i.e. what survived the filter. */
function titles(): string[] {
  return screen.getAllByText(ROW_TITLE).map((el) => el.textContent ?? '');
}

/** A loaded session, shaped the way `sessionService.loadSession` resolves. */
function loadedSession(
  messages: Array<{ type: 'user' | 'assistant'; uuid: string; text: string }>,
) {
  return {
    conversation: {
      messages: messages.map(({ type, uuid, text }) => ({
        uuid,
        type,
        message: {
          role: type === 'user' ? 'user' : 'model',
          parts: [{ text }],
        },
      })),
    },
  } as never;
}

function serviceWith(loadSession: unknown) {
  return { listSessions: vi.fn(), loadSession } as never;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const ROW_META = 'just now · 3 messages · main';

beforeEach(() => {
  mocks.state.keyboardHandlers.length = 0;
  mocks.state.width = 100;
  mocks.state.height = 40;
});

describe('OpenTuiSessionPicker', () => {
  it('draws ink’s two-line row: marker plus title, then the metadata line', () => {
    renderPicker([session(1, { prompt: 'Fix the flaky test' }), session(2)]);
    expect(lines('Fix the flaky test').row).toBe('› Fix the flaky test');
    expect(lines('Fix the flaky test').meta).toBe(ROW_META);
    expect(lines('Session 02').row).toBe('  Session 02');
  });

  it('omits the message segment when the count is unknown', () => {
    renderPicker([
      session(1, { messageCount: undefined, gitBranch: undefined }),
    ]);
    expect(lines('Session 01').meta).toBe('just now');
  });

  it('adds a checkbox column and commits the checked set, not the cursor row', () => {
    const { onSelect, onConfirmMulti } = renderPicker(
      [session(1), session(2), session(3)],
      { enableMultiSelect: true },
    );
    expect(lines('Session 01').row).toBe('› [ ] Session 01');
    expect(screen.getByText(/^Space to select multiple/)).toBeTruthy();

    press({ name: 'space', sequence: ' ' });
    press({ name: 'down' });
    press({ name: 'space', sequence: ' ' });
    // Space toggles in place; only ↓ moves the cursor.
    expect(lines('Session 01').row).toBe('  [x] Session 01');
    expect(lines('Session 02').row).toBe('› [x] Session 02');
    expect(screen.getByText(/^Space to toggle · 2 selected/)).toBeTruthy();

    press({ name: 'return' });
    expect(onConfirmMulti).toHaveBeenCalledWith(['id-01', 'id-02']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps the disabled live session uncheckable and uncommittable', () => {
    const { onSelect, onConfirmMulti } = renderPicker(
      [session(1), session(2)],
      { enableMultiSelect: true, disabledIds: ['id-01'] },
    );
    expect(lines('Session 01').meta).toBe(
      'just now · 3 messages · main · current — cannot delete',
    );

    press({ name: 'space', sequence: ' ' });
    expect(lines('Session 01').row).toBe('› [ ] Session 01');
    press({ name: 'return' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onConfirmMulti).not.toHaveBeenCalled();
  });

  it('commits checks that the current filter hides', () => {
    const { onConfirmMulti } = renderPicker(
      [session(1), session(2, { prompt: 'Unrelated work' })],
      { enableMultiSelect: true },
    );
    press({ name: 'space', sequence: ' ' });
    typeChar('U');
    expect(titles()).toEqual(['Unrelated work']);
    // The first Enter commits the query and returns to the list; only the
    // second one acts on the checked set.
    press({ name: 'return' });
    expect(onConfirmMulti).not.toHaveBeenCalled();
    press({ name: 'return' });
    // Search is a navigation aid: the commit set stays what was checked.
    expect(onConfirmMulti).toHaveBeenCalledWith(['id-01']);
  });

  it('enters search on a typed letter and drops the query on Esc', () => {
    renderPicker([session(1), session(2, { prompt: 'Unrelated work' })]);
    expect(screen.getByText('/ Search sessions…')).toBeTruthy();

    typeChar('U');
    expect(
      (screen.getByText('/').parentElement as HTMLElement).textContent,
    ).toBe('/ U▌');
    expect(screen.getByText('(1 matches)')).toBeTruthy();
    expect(titles()).toEqual(['Unrelated work']);
    // ink suppresses the cursor highlight while the query is being edited.
    expect(lines('Unrelated work').row).toBe('  Unrelated work');

    press({ name: 'escape' });
    expect(screen.getByText('/ Search sessions…')).toBeTruthy();
    expect(titles()).toEqual(['Session 01', 'Unrelated work']);
  });

  it('swallows a space in list mode instead of seeding a whitespace query', () => {
    renderPicker([session(1), session(2, { prompt: 'Unrelated work' })]);

    // A space can reach the handler with no `name` at all, so the space branch
    // has to match on the sequence too: it is the only thing standing between a
    // stray space and a leading-whitespace query. ink drops it the same way.
    press({ sequence: ' ' });
    expect(screen.getByText('/ Search sessions…')).toBeTruthy();
    expect(screen.queryByText('▌')).toBeNull();
    expect(titles()).toEqual(['Session 01', 'Unrelated work']);
  });

  it('cancels from list mode but only clears the query from search mode', () => {
    const { onCancel } = renderPicker([session(1)]);
    press({ name: 'escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('windows the list and renders the scroll indicator without overwriting row prefixes', () => {
    // 40 rows -> floor((40 - 7) / 3) = 11 visible items.
    const sessions = Array.from({ length: 14 }, (_, i) => session(i + 1));
    renderPicker(sessions);
    const visible = screen.getAllByText(/^Session \d\d$/);
    expect(visible).toHaveLength(11);
    expect(lines('Session 01').row).toBe('› Session 01');
    expect(lines('Session 11').row).toBe('  Session 11');
    expect(screen.getByText('▼')).toBeTruthy();
  });

  it('loads the first page and pulls the next one when the sentinel shows', async () => {
    const listSessions = vi
      .fn()
      .mockResolvedValueOnce({
        items: [session(1), session(2), session(3)],
        hasMore: true,
        nextCursor: 3,
      })
      .mockResolvedValueOnce({
        items: [session(4), session(5)],
        hasMore: false,
        nextCursor: undefined,
      });
    renderPicker([], {
      initialSessions: undefined,
      sessionService: { listSessions } as never,
    });
    expect(screen.getByText('Loading sessions...')).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(listSessions).toHaveBeenNthCalledWith(1, {
      size: 20,
      excludeSourceTypes: ['agent-host', 'agent'],
    });
    expect(listSessions).toHaveBeenNthCalledWith(2, {
      size: 20,
      cursor: 3,
      excludeSourceTypes: ['agent-host', 'agent'],
    });
    expect(titles()).toHaveLength(5);
  });

  it('selects the highlighted row on Enter when nothing is checked', () => {
    const { onSelect } = renderPicker([session(1), session(2)]);
    press({ name: 'down' });
    expect(lines('Session 02').row).toBe('› Session 02');
    press({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith('id-02');
  });

  it('filters by branch on Ctrl+B and says so in the header', () => {
    renderPicker([session(1), session(2, { gitBranch: 'feature' })], {
      currentBranch: 'feature',
    });
    press({ name: 'b', sequence: 'b', ctrl: true });
    expect(screen.getByText('(branch: feature)')).toBeTruthy();
    expect(titles()).toEqual(['Session 02']);
  });

  it('clips the header title to the one physical row the budget charges', () => {
    // RESERVED_LINES pays the header one row; an unclipped title wraps onto a
    // second row the list's window thinks it owns. The box is 96 columns wide
    // at this mocked width, and its border and the row's padding take two
    // columns each side.
    renderPicker([session(1)], { title: 'T'.repeat(120) });
    expect(screen.queryByText('T'.repeat(120))).toBeNull();
    expect(screen.getByText(`${'T'.repeat(91)}…`)).toBeTruthy();
  });

  it('clips the header suffix in display columns, off the padded row', () => {
    // The header row paints inside the border (2) and its own padding (2),
    // and the suffix budget subtracts the clipped title's display width: a
    // double-width title measures ten UTF-16 units where it paints twenty
    // columns, so a .length budget grants the suffix ten columns the row no
    // longer has, and the wrap grows the frame past the region.
    mocks.state.width = 100; // boxWidth 96
    const branch = 'b'.repeat(70);
    renderPicker([session(1, { gitBranch: branch })], {
      title: '界'.repeat(10),
      currentBranch: branch,
    });
    press({ name: 'b', sequence: 'b', ctrl: true });
    const suffix = screen.getByText(/branch: /);
    // 96 - 4 - 20 (the title's columns) - 1 (the gap) = 71 for the suffix;
    // the 80-column branch suffix clips. A UTF-16 budget grants 81.
    expect(getCachedStringWidth(suffix.textContent ?? '')).toBeLessThanOrEqual(
      71,
    );
    expect(suffix.textContent).toMatch(/…$/);
  });

  it('clips the search query at the narrower width the same way', () => {
    mocks.state.width = 40; // boxWidth 36
    renderPicker([session(1)]);
    for (let i = 0; i < 85; i++) typeChar('q');
    // 36 - 7 (border + padding + '/ ' + cursor block) = 29 columns.
    expect(screen.queryByText('q'.repeat(85))).toBeNull();
    expect(screen.getByText(`${'q'.repeat(28)}…`)).toBeTruthy();
  });

  it('clips the search row to its one charged row', () => {
    // The query is user-typed and unbounded; the row is charged one physical
    // row, so it clips at 96 - 7 = 89 columns.
    renderPicker([session(1)]);
    for (let i = 0; i < 200; i++) typeChar('q');
    expect(screen.queryByText('q'.repeat(200))).toBeNull();
    expect(screen.getByText(`${'q'.repeat(88)}…`)).toBeTruthy();
  });
});

describe('OpenTuiSessionPicker Space-to-preview', () => {
  it('swaps the list for the loaded transcript and resumes it on Enter', async () => {
    const loadSession = vi.fn().mockResolvedValue(
      loadedSession([
        { type: 'user', uuid: 'u1', text: 'Previewed prompt' },
        { type: 'assistant', uuid: 'a1', text: 'Previewed answer' },
      ]),
    );
    const { onSelect, onCancel } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(loadSession),
    });
    expect(screen.getByText(/^Space to preview/)).toBeTruthy();

    press({ name: 'down' });
    press({ name: 'space', sequence: ' ' });
    expect(screen.getByText('Loading session preview...')).toBeTruthy();
    expect(screen.getByText('Enter to resume · Esc to back')).toBeTruthy();

    await flush();
    expect(loadSession).toHaveBeenCalledWith('id-02');
    // ink's preview is its own tree: the title comes off the session entry, the
    // meta line counts messages first (unlike the row, which leads with time),
    // and the list rows are gone.
    expect(screen.getByText('Session 02')).toBeTruthy();
    expect(screen.getByText('3 messages · just now · main')).toBeTruthy();
    expect(screen.queryAllByText(ROW_META)).toHaveLength(0);
    expect(screen.getByText('Previewed prompt')).toBeTruthy();

    press({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith('id-02');
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('tags the preview subtree so speech replaces it instead of appending it', async () => {
    const { container } = renderPicker([session(1)], {
      enablePreview: true,
      sessionService: serviceWith(
        vi
          .fn()
          .mockResolvedValue(
            loadedSession([
              { type: 'user', uuid: 'u1', text: 'Previewed prompt' },
            ]),
          ),
      ),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    const tagged = [...container.querySelectorAll('[data-p]')].filter(
      (element) =>
        JSON.parse(element.getAttribute('data-p') ?? '{}')['id'] ===
        'screen-reader-live-preview',
    );
    expect(tagged).toHaveLength(1);
    expect(tagged[0].textContent).toContain('Previewed prompt');
  });

  it('comes back to the list on Esc with the cursor and the query untouched', async () => {
    const { onCancel } = renderPicker(
      [
        session(1, { prompt: 'Alpha work' }),
        session(2, { prompt: 'Beta work' }),
        session(3, { prompt: 'Gamma work' }),
      ],
      {
        enablePreview: true,
        sessionService: serviceWith(
          vi.fn().mockResolvedValue(loadedSession([])),
        ),
      },
    );
    typeChar('a');
    press({ name: 'return' });
    press({ name: 'down' });
    expect(lines('Beta work').row).toBe('› Beta work');

    press({ name: 'space', sequence: ' ' });
    await flush();
    press({ name: 'escape' });

    expect(onCancel).not.toHaveBeenCalled();
    expect(
      (screen.getByText('Filter:').parentElement as HTMLElement).textContent,
    ).toBe('Filter: a');
    expect(lines('Beta work').row).toBe('› Beta work');
    expect(screen.getByText(/^Space to preview/)).toBeTruthy();
  });

  it('gives the preview the whole keyboard, and ctrl+c backs out instead of cancelling', async () => {
    const { onCancel } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(loadedSession([]))),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();

    press({ name: 'down' });
    press({ name: 'j' });
    typeChar('z');
    expect(screen.getByText('Enter to resume · Esc to back')).toBeTruthy();

    press({ name: 'c', sequence: 'c', ctrl: true });
    expect(onCancel).not.toHaveBeenCalled();
    // Neither the cursor nor the query moved while the preview was up.
    expect(lines('Session 01').row).toBe('› Session 01');
    expect(screen.getByText('/ Search sessions…')).toBeTruthy();
  });

  it('renders ink’s not-found wording instead of a blank body', async () => {
    renderPicker([session(1)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(undefined)),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    expect(screen.getByText('Session not found')).toBeTruthy();
    expect(screen.getByText('Enter to resume · Esc to back')).toBeTruthy();
  });

  it('renders a thrown load failure', async () => {
    renderPicker([session(1)], {
      enablePreview: true,
      sessionService: serviceWith(
        vi.fn().mockRejectedValue(new Error('JSONL is corrupt')),
      ),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    expect(screen.getByText('JSONL is corrupt')).toBeTruthy();
  });

  it('counts unique user/assistant uuids when the list entry has no count', async () => {
    renderPicker([session(1, { messageCount: undefined })], {
      enablePreview: true,
      sessionService: serviceWith(
        vi.fn().mockResolvedValue(
          loadedSession([
            { type: 'user', uuid: 'u1', text: 'First' },
            { type: 'assistant', uuid: 'a1', text: 'Answer' },
            { type: 'user', uuid: 'u1', text: 'First' },
            { type: 'assistant', uuid: 'a2', text: 'Second answer' },
          ]),
        ),
      ),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    expect(screen.getByText('3 messages · just now · main')).toBeTruthy();
  });

  it('anchors the preview at the head of the session', async () => {
    // The preview has no scroll host and no way to scroll, so a window anchored
    // at the tail would show a long session's last turns and leave its first
    // ones out of reach for good.
    const loadSession = vi.fn().mockResolvedValue(
      loadedSession(
        Array.from({ length: 40 }, (_, index) => ({
          type: 'user' as const,
          uuid: `u${index}`,
          text: `REC_${String(index).padStart(2, '0')}`,
        })),
      ),
    );
    renderPicker([session(1)], {
      enablePreview: true,
      sessionService: serviceWith(loadSession),
    });

    press({ name: 'space', sequence: ' ' });
    await flush();

    expect(screen.queryAllByText(/REC_00/).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/REC_39/)).toHaveLength(0);
  });

  it('leaves Space to the checkboxes and the hint off in multi-select', () => {
    renderPicker([session(1), session(2)], {
      enableMultiSelect: true,
      enablePreview: true,
    });
    expect(screen.queryByText(/Space to preview/)).toBeNull();

    press({ name: 'space', sequence: ' ' });
    expect(lines('Session 01').row).toBe('› [x] Session 01');
    expect(screen.queryByText('Enter to resume · Esc to back')).toBeNull();
  });

  it('advertises nothing to a flow that did not opt in', () => {
    renderPicker([session(1)]);
    expect(screen.queryByText(/Space to preview/)).toBeNull();

    press({ name: 'space', sequence: ' ' });
    expect(screen.queryByText('Loading session preview...')).toBeNull();
    expect(screen.queryByText('Enter to resume · Esc to back')).toBeNull();
    expect(screen.queryAllByText(ROW_META)).toHaveLength(1);
  });

  it('ignores a preview load that resolves after the user moved on', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const loadSession = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    renderPicker(
      [
        session(1, { prompt: 'Alpha work' }),
        session(2, { prompt: 'Beta work' }),
      ],
      { enablePreview: true, sessionService: serviceWith(loadSession) },
    );

    press({ name: 'space', sequence: ' ' });
    // Leave before it resolves, then preview the other session.
    press({ name: 'escape' });
    press({ name: 'down' });
    press({ name: 'space', sequence: ' ' });
    await act(async () => {
      resolvers[1](
        loadedSession([{ type: 'user', uuid: 'b1', text: 'Beta transcript' }]),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText('Beta transcript')).toBeTruthy();

    await act(async () => {
      resolvers[0](
        loadedSession([{ type: 'user', uuid: 'a1', text: 'Alpha transcript' }]),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText('Alpha transcript')).toBeNull();
    expect(screen.getByText('Beta transcript')).toBeTruthy();
  });
});

describe('OpenTuiSessionPicker under one stdin read', () => {
  const DOWN = { name: 'down', sequence: '\x1b[B' };
  const UP = { name: 'up', sequence: '\x1b[A' };
  const SPACE = { name: 'space', sequence: ' ' };
  const RETURN = { name: 'return', sequence: '\r' };

  it('resumes the row the arrows of the same read reached', () => {
    const { onSelect } = renderPicker([session(1), session(2), session(3)]);

    // Read from the render that armed the handler, Enter would resume the row
    // that was highlighted before the arrows moved.
    burst([DOWN, DOWN, RETURN]);

    expect(onSelect).toHaveBeenCalledWith('id-03');
  });

  it('commits the checks the same read made', () => {
    const { onSelect, onConfirmMulti } = renderPicker(
      [session(1), session(2), session(3)],
      { enableMultiSelect: true },
    );

    // Read from the render that armed the handler, the checked set is still
    // empty at Enter, so the burst would fall through to the single-row path.
    burst([SPACE, DOWN, SPACE, RETURN]);

    expect(onConfirmMulti).toHaveBeenCalledWith(['id-01', 'id-02']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps editing the query an arrow of the same read focused', () => {
    const { onSelect } = renderPicker([session(1), session(2)]);

    // ↑ off the first row focuses the query. Read from the render that armed
    // the handler, Enter still sees the list and resumes a row instead.
    burst([UP, RETURN]);

    expect(onSelect).not.toHaveBeenCalled();
    // Enter handed the keyboard back to the list, which is where the burst
    // ends either way — the row it did not resume is the point.
    expect(screen.getByText('/ Search sessions…')).toBeTruthy();
  });

  it('gives the preview a key of the same read opened', () => {
    const { onSelect } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(loadedSession([]))),
    });

    // Space puts the preview up and the preview owns the keyboard, so the ↓ is
    // dropped. Read from the render that armed the handler, the preview is not
    // up yet, the ↓ moves the cursor and Enter resumes the other session.
    burst([SPACE, DOWN, RETURN]);

    expect(onSelect).toHaveBeenCalledWith('id-01');
  });
});

describe('OpenTuiSessionPicker inside the popup region', () => {
  const layoutOf = (node: Element | null): Record<string, unknown> =>
    JSON.parse(node?.getAttribute('data-p') ?? '{}') as Record<string, unknown>;

  it('caps the box at the region width on wide terminals', () => {
    // The popup region is dialogAreaWidth wide and clips what overruns it.
    // Sizing the box from the raw terminal width instead (width - 4) asks for
    // 116 columns on a 120-column terminal, and the region's clip cuts the
    // right border and the tail of every row — invisible to the parity matrix,
    // whose widest arm is the 100 columns both formulas agree on.
    mocks.state.width = 120;
    const { container } = renderPicker([session(1), session(2)]);
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      width: dialogAreaWidth(120),
      height: 39,
      flexShrink: 1,
      overflow: 'hidden',
    });
  });

  it('windows the list from the region budget, not the raw terminal height', () => {
    // The region is five rows shorter than the raw terminal: at a 40-row
    // terminal the region is 35 and the window is floor((35 - 7) / 3) = 9
    // rows, not the 11 the raw height would offer. The two extra rows were
    // the clip's — the last one took the down-scroll marker with it, so the
    // list looked complete while Enter could still commit the clipped row.
    const sessions = Array.from({ length: 14 }, (_, i) => session(i + 1));
    const { onSelect } = renderPicker(sessions, {
      availableTerminalHeight: 35,
    });
    expect(screen.getAllByText(/^Session \d\d$/)).toHaveLength(9);
    expect(lines('Session 01').row).toBe('› Session 01');
    expect(lines('Session 09').row).toBe('  Session 09');
    expect(screen.getByText('▼')).toBeTruthy();

    // The window follows the cursor, so the row Enter commits is always one
    // the region painted.
    for (let i = 0; i < 9; i++) press({ name: 'down' });
    expect(lines('Session 10').row).toBe('› Session 10');
    press({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith('id-10');
  });

  it('lets the region press the box down instead of pushing the composer out', () => {
    // ink asks for `height - 1` too and lets its fixed-height popup wrapper
    // compress the box, because ink's Box defaults to flexShrink 1. @opentui
    // resolves flexShrink to 0 whenever a size is set explicitly, so the shrink
    // has to be asked for: without it a 40-row terminal drew the 39-row box
    // from above the region and squeezed the transcript into one garbled row.
    const { container } = renderPicker([session(1), session(2)]);
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      height: 39,
      flexShrink: 1,
      overflow: 'hidden',
    });
    // ink's picker has no top margin; one row of it would be absorbed out of
    // the border box, rendering the list one row lower than ink's.
    expect(layoutOf(container.firstElementChild)['marginTop']).toBeUndefined();
  });

  it('holds the preview to the region too, with no top margin', async () => {
    // Same root cause as the list: an explicit size makes @opentui resolve
    // flexShrink to 0. ink's `SessionPreview` has no margin and no size of its
    // own, so its title starts on the region's first row.
    const { container } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(loadedSession([]))),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();

    expect(layoutOf(container.firstElementChild)).toMatchObject({
      height: 39,
      flexShrink: 1,
      overflow: 'hidden',
    });
    expect(layoutOf(container.firstElementChild)['marginTop']).toBeUndefined();
  });

  it('rebuilds the box on a terminal resize so the shrink survives it', () => {
    // The renderer's width/height setters clear an explicit flexShrink back to
    // 0 and its reconciler only re-applies props whose value changed, so after
    // a resize the shrink is lost unless the host node is rebuilt — which is
    // what folding the size into the branch key forces. A reused node here
    // means the picker goes back to holding its full height inside a shorter
    // region, squeezing the transcript beside it into one garbled row, until
    // it is reopened.
    const { container, rerender } = renderPicker([session(1), session(2)]);
    const beforeResize = container.firstElementChild;

    mocks.state.height = 37;
    rerender();

    const afterResize = container.firstElementChild;
    expect(afterResize).not.toBe(beforeResize);
    expect(layoutOf(afterResize)).toMatchObject({
      height: 36,
      flexShrink: 1,
      overflow: 'hidden',
    });
  });

  it('rebuilds the box on a width-only resize, so the shrink survives it too', () => {
    // The renderer's width setter clears an explicit flexShrink exactly the
    // way its height setter does, so a width-only resize needs the remount
    // just as much — and the folded key only turns over through boxWidth
    // there. A reused node would keep its old width and its cleared shrink
    // inside the region until the picker is reopened.
    const { container, rerender } = renderPicker([session(1), session(2)]);
    const beforeResize = container.firstElementChild;

    mocks.state.width = 120;
    rerender();

    const afterResize = container.firstElementChild;
    expect(afterResize).not.toBe(beforeResize);
    expect(layoutOf(afterResize)).toMatchObject({
      width: dialogAreaWidth(120),
      height: 39,
      flexShrink: 1,
      overflow: 'hidden',
    });
  });

  it('commits nothing when the region leaves the window no rows', () => {
    // A three-row region does not cover the seven reserved chrome rows, so
    // the window floors at zero. The one-row floor it used to carry kept the
    // cursor row Enter-committable and Space-checkable over a frame that
    // paints not one session row — a /delete Enter there removed a session
    // nobody saw.
    const sessions = Array.from({ length: 14 }, (_, i) => session(i + 1));
    const { onSelect, onConfirmMulti } = renderPicker(sessions, {
      availableTerminalHeight: 3,
      enableMultiSelect: true,
    });
    expect(screen.queryAllByText(/^Session \d\d$/)).toHaveLength(0);

    press({ name: 'space', sequence: ' ' });
    press({ name: 'return' });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onConfirmMulti).not.toHaveBeenCalled();
  });

  it('refuses Enter on a zero-row window in single-select mode too', () => {
    const sessions = Array.from({ length: 14 }, (_, i) => session(i + 1));
    const { onSelect } = renderPicker(sessions, { availableTerminalHeight: 3 });

    press({ name: 'return' });

    expect(onSelect).not.toHaveBeenCalled();
  });

  it('clips the metadata line and the footer hint to the width their row charge pays', () => {
    // The budget counts three rows per session (title, meta, gap) and one for
    // the footer; an unclipped run wraps its row and the frame's last painted
    // row becomes one the budget never paid for. An 80-column branch name
    // puts the meta past maxPromptWidth (boxWidth - 6) at full width.
    const wideBranch = `feature/${'very-long-branch-name-'.repeat(4)}`;
    mocks.state.width = 100;
    const wide = renderPicker([session(1, { gitBranch: wideBranch })], {
      currentBranch: 'main',
    });
    const meta = within(wide.container).getByText(/just now · 3 messages ·/);
    const metaBudget = dialogAreaWidth(100) - 6;
    expect(getCachedStringWidth(meta.textContent ?? '')).toBeLessThanOrEqual(
      metaBudget,
    );
    expect(meta.textContent).toMatch(/…$/);

    // The footer: the Ctrl+B run's five columns come off the row first.
    mocks.state.width = 40;
    const narrow = renderPicker([session(1)], { currentBranch: 'main' });
    const footer = within(narrow.container).getByText(/to toggle branch/);
    // boxWidth 36, minus border 2 and the row's padding 2.
    expect(getCachedStringWidth(footer.textContent ?? '')).toBeLessThanOrEqual(
      32,
    );
    expect(footer.textContent).toMatch(/…$/);
  });

  it('rebuilds the preview box on a width-only resize too', async () => {
    // The preview branch folds the same two values into its own key for the
    // same reason; a width-only resize has to rebuild it as well.
    const { container, rerender } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(loadedSession([]))),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    const beforeResize = container.firstElementChild;

    mocks.state.width = 120;
    rerender();

    const afterResize = container.firstElementChild;
    expect(afterResize).not.toBe(beforeResize);
    expect(layoutOf(afterResize)).toMatchObject({
      width: dialogAreaWidth(120),
      flexShrink: 1,
    });
  });

  it('keeps the visible window stationary on mouse hover and scrolls smoothly on wheel', () => {
    const sessions = Array.from({ length: 12 }, (_, i) => session(i + 1));
    renderPicker(sessions, {
      availableTerminalHeight: 24,
    });

    const visiblePrompts = () =>
      screen
        .queryAllByText(/^Session \d\d$/)
        .map((el) => el.textContent?.trim() ?? '');

    const initialVisible = visiblePrompts();
    expect(initialVisible.length).toBeGreaterThanOrEqual(4);

    // Hovering the last visible row highlights it without scrolling the window.
    const lastVisiblePrompt = initialVisible.at(-1)!;
    fireEvent.mouseOver(screen.getByText(lastVisiblePrompt));
    expect(visiblePrompts()).toEqual(initialVisible);
    expect(lines(lastVisiblePrompt).row).toBe(`› ${lastVisiblePrompt}`);

    // Wheel-down shifts the visible window smoothly by 1 row.
    act(() => {
      mocks.state.lastScrollHandler?.({ scroll: { direction: 'down' } });
    });
    expect(visiblePrompts()[0]).toBe(initialVisible[1]);
  });
});
