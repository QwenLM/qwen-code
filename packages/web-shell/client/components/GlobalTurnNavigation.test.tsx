// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { createDaemonTurnNavigationStore } from '../daemon/session/turn-navigation-store';
import { GlobalTurnNavigation } from './GlobalTurnNavigation';
import {
  TurnOutlineList,
  getTurnOutlineInitialPage,
  type TurnOutlineListProps,
} from './TurnOutline';

vi.mock('../i18n', () => ({
  useI18n: () => ({
    language: 'en-US',
    isRtl: false,
    t: (key: string, values?: { index?: number; count?: number }) => {
      if (values?.index !== undefined) return `Turn ${values.index}`;
      if (values?.count !== undefined) return `${values.count} turns`;
      return key;
    },
  }),
}));
let root: Root;
let container: HTMLDivElement;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

function tailPages(count: number) {
  const start = Math.max(0, count - 200);
  return new Map(
    count
      ? [
          [
            start,
            {
              start,
              end: count,
              snapshot: 'tail-snapshot',
              retainedBytes: 100,
              turns: Array.from({ length: count - start }, (_, index) => ({
                ordinal: start + index,
                turnId: `turn-${start + index}`,
                kind: 'prompt' as const,
                label: `Turn ${start + index + 1}`,
              })),
            },
          ],
        ]
      : [],
  );
}

async function setup(count = 5000, cachedTail = true) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const store = createDaemonTurnNavigationStore();
  const state = {
    ...store.getSnapshot(),
    sessionId: 'session',
    mode: 'ready' as const,
    totalTurns: count,
    effectiveTurnCount: count,
    indexPages: tailPages(cachedTail ? count : 0),
  };
  const load = vi.spyOn(store, 'loadOrdinal').mockResolvedValue();
  const select = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation state={state} store={store} onSelect={select} />,
    ),
  );
  return { load, select, state, store };
}

function ControlledTurnOutline(
  props: Omit<TurnOutlineListProps, 'listId' | 'page' | 'onPageChange'>,
) {
  const [page, setPage] = useState(() =>
    getTurnOutlineInitialPage(props.state.effectiveTurnCount, props.current),
  );
  return (
    <TurnOutlineList
      {...props}
      listId="outline-test-list"
      page={page}
      onPageChange={setPage}
    />
  );
}

it('shows a single total and groups prompts by local calendar day', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 2, 9, 0, 15));
    const { state, store, select } = await setup(5);
    const page = state.indexPages.get(0)!;
    const dates = [
      new Date(2025, 11, 31),
      new Date(2026, 0, 1),
      new Date(2026, 2, 8, 23),
      new Date(),
      new Date(),
    ];
    page.turns.forEach((turn, index) =>
      Object.assign(turn, { timestamp: dates[index].toISOString() }),
    );
    await act(async () =>
      root.render(
        <ControlledTurnOutline store={store} state={state} onSelect={select} />,
      ),
    );
    const outline = document.querySelector('[data-turn-outline]')!;
    expect(container.textContent).toContain('5 turns');
    expect(
      Array.from(outline.querySelectorAll('li > div'), (el) => el.textContent),
    ).toEqual([
      'activity.today',
      'activity.yesterday',
      'Jan 1',
      'Dec 31, 2025',
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it('opens at the current page and selects a provisional turn by ordinal', async () => {
  const { state, store, select, load } = await setup(30);
  await act(async () =>
    root.render(
      <ControlledTurnOutline
        store={store}
        current={2}
        onSelect={select}
        state={{
          ...state,
          effectiveTurnCount: 31,
          provisionalTurns: [
            { promptId: 'p', provisionalId: 'temp', label: 'New prompt' },
          ],
        }}
      />,
    ),
  );
  const click = async (selector: string) =>
    act(async () =>
      document.querySelector<HTMLButtonElement>(selector)!.click(),
    );
  expect(
    document
      .querySelector('[data-outline-ordinal="2"]')
      ?.getAttribute('aria-current'),
  ).toBe('location');
  expect(container.textContent).toContain('1–6 / 31');
  expect(document.querySelectorAll('[data-outline-ordinal]')).toHaveLength(6);
  await click('[aria-label="common.previous"]');
  expect(document.querySelectorAll('[data-outline-ordinal]')).toHaveLength(25);
  expect(
    document.querySelector('[data-outline-ordinal]')?.textContent,
  ).toContain('New prompt');
  await click('[data-outline-ordinal="30"]');
  expect(select).toHaveBeenCalledWith(30);
  expect(load).not.toHaveBeenCalled();
});

it('loads only the missing outline page and retries on demand', async () => {
  const { state, store, select, load } = await setup(5000);
  load.mockRejectedValue(new Error('offline'));
  await act(async () =>
    root.render(
      <ControlledTurnOutline
        store={store}
        current={1}
        onSelect={select}
        state={state}
      />,
    ),
  );
  expect(load.mock.calls).toEqual([[0]]);
  const retry = [...document.querySelectorAll('button')].find(
    (b) => b.textContent === 'history.retry',
  );
  await act(async () => retry!.click());
  expect(load.mock.calls).toEqual([[0], [0]]);
});

it('keeps a keyboard entry point when a rewind reduces the turn count', async () => {
  const { state, store, select } = await setup();
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{ ...state, totalTurns: 10, effectiveTurnCount: 10 }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  expect(
    container
      .querySelector('[data-turn-ordinal="9"]')
      ?.getAttribute('tabindex'),
  ).toBe('0');
});

it('keeps a Tab entry after scrolling the focused turn out of the virtual window', async () => {
  await setup();
  const scroll = container.querySelector<HTMLElement>('nav > div')!;
  await act(async () => {
    scroll.scrollTop = 0;
    scroll.dispatchEvent(new Event('scroll'));
  });
  expect(container.querySelector('[data-turn-ordinal="4999"]')).toBeNull();
  expect(
    container.querySelector('[data-turn-ordinal][tabindex="0"]'),
  ).not.toBeNull();
});

it('waits for Retry after a metadata failure even when the store republishes its index map', async () => {
  const { state, store, select, load } = await setup();
  load.mockClear().mockRejectedValue(new Error('offline'));
  const scroll = container.querySelector<HTMLElement>('nav > div')!;
  await act(async () => {
    scroll.scrollTop = 0;
    scroll.dispatchEvent(new Event('scroll'));
  });
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{ ...state, indexPages: new Map() }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  expect(load).toHaveBeenCalledTimes(1);
  const retry = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'history.retry',
  )!;
  expect(retry).toBeDefined();
  await act(async () => retry.click());
  expect(load).toHaveBeenCalledTimes(2);
});

it('represents all turns while bounding DOM rows and loading only visible metadata', async () => {
  const { load } = await setup();
  expect(
    container.querySelectorAll('[data-turn-ordinal]').length,
  ).toBeLessThanOrEqual(45);
  expect(container.querySelector('[aria-setsize="5000"]')).not.toBeNull();
  expect(container.querySelector('[data-turn-ordinal="4999"]')).not.toBeNull();
  expect(load).not.toHaveBeenCalled();
});

it('initializes an empty session at its cached tail when the count arrives', async () => {
  const { state, store, select, load } = await setup(0);
  expect(load).not.toHaveBeenCalled();
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{
          ...state,
          totalTurns: 5000,
          effectiveTurnCount: 5000,
          indexPages: tailPages(5000),
        }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  expect(container.querySelector('[data-turn-ordinal="4999"]')).not.toBeNull();
  expect(load).not.toHaveBeenCalled();
});

it.each([5000, 10000])(
  'initializes a different %i-turn session at its tail without loading the prior viewport',
  async (count) => {
    const { state, store, select, load } = await setup();
    const scroll = container.querySelector<HTMLElement>('nav > div')!;
    await act(async () => {
      scroll.scrollTop = 0;
      scroll.dispatchEvent(new Event('scroll'));
    });
    load.mockClear();
    await act(async () =>
      root.render(
        <GlobalTurnNavigation
          state={{
            ...state,
            sessionId: 'next-session',
            totalTurns: count,
            effectiveTurnCount: count,
            indexPages: tailPages(count),
          }}
          store={store}
          onSelect={select}
        />,
      ),
    );
    expect(
      container.querySelector(`[data-turn-ordinal="${count - 1}"]`),
    ).not.toBeNull();
    expect(load).not.toHaveBeenCalled();
  },
);

it('loads the displayed tail metadata when it is missing', async () => {
  const { load } = await setup(5000, false);
  expect(container.querySelector('[data-turn-ordinal="4999"]')).not.toBeNull();
  expect(load).toHaveBeenCalledExactlyOnceWith(4800);
});

it('loads the first page on demand when the reader scrolls there', async () => {
  const { load } = await setup();
  load.mockClear();
  const scroll = container.querySelector<HTMLElement>('nav > div')!;
  await act(async () => {
    scroll.scrollTop = 0;
    scroll.dispatchEvent(new Event('scroll'));
  });
  expect(load).toHaveBeenCalledExactlyOnceWith(0);
});

it('moves keyboard focus to unloaded first and last turns and selects on click', async () => {
  const { select, load } = await setup();
  load.mockClear();
  const last = container.querySelector<HTMLButtonElement>(
    '[data-turn-ordinal="4999"]',
  )!;
  await act(async () =>
    last.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
    ),
  );
  const first = container.querySelector<HTMLButtonElement>(
    '[data-turn-ordinal="0"]',
  )!;
  expect(document.activeElement).toBe(first);
  await act(async () => first.click());
  expect(select).toHaveBeenLastCalledWith(0);
  expect(load).toHaveBeenCalledExactlyOnceWith(0);
  await act(async () =>
    first.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
    ),
  );
  expect(document.activeElement?.getAttribute('data-turn-ordinal')).toBe(
    '4999',
  );
});

it('shows a preview on keyboard focus while the tick stays text-free', async () => {
  const { state, store, select, load } = await setup();
  const entry = {
    ordinal: 4999,
    turnId: 'last',
    kind: 'prompt' as const,
    label: 'Review the change',
    detail: 'The change preserves continuous scrolling.',
  };
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{
          ...state,
          indexPages: new Map([
            [
              4800,
              {
                start: 4800,
                end: 5000,
                snapshot: 's',
                retainedBytes: 100,
                turns: [entry],
              },
            ],
          ]),
        }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  const button = container.querySelector<HTMLButtonElement>(
    '[data-turn-ordinal="4999"]',
  )!;
  expect(button.textContent).toBe('');
  expect(button.getAttribute('aria-label')).toContain(entry.label);
  const requestsBeforeFocus = load.mock.calls.length;
  await act(async () => button.focus());
  const tooltip = document.querySelector('[role="tooltip"]');
  expect(tooltip?.textContent).toContain(entry.label);
  expect(tooltip?.textContent).toContain(entry.detail);
  expect(load.mock.calls.length).toBe(requestsBeforeFocus);
  await act(async () =>
    button.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
});

it('highlights the scroll-followed turn and marks the visible range', async () => {
  const { state, store, select } = await setup(40);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={state}
        store={store}
        follow={{ start: 4, end: 8, current: 6 }}
        onSelect={select}
      />,
    ),
  );
  expect(
    container
      .querySelector('[aria-current="location"]')
      ?.getAttribute('data-turn-ordinal'),
  ).toBe('6');
  expect(container.querySelectorAll('[data-in-current-range]').length).toBe(5);
});

it('keeps a loading click selection visible ahead of the followed turn', async () => {
  const { state, store, select } = await setup(40);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{ ...state, selected: { ordinal: 20, status: 'loading' } }}
        store={store}
        follow={{ start: 4, end: 8, current: 6 }}
        onSelect={select}
      />,
    ),
  );
  expect(
    container
      .querySelector('[aria-current="location"]')
      ?.getAttribute('data-turn-ordinal'),
  ).toBe('20');
});

it('falls back to the settled selection when no follow range is reported', async () => {
  const { state, store, select } = await setup(40);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{ ...state, selected: { ordinal: 20, status: 'ready' } }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  expect(
    container
      .querySelector('[aria-current="location"]')
      ?.getAttribute('data-turn-ordinal'),
  ).toBe('20');
});

it('edge-scrolls the rail to keep the current tick visible instead of centering it', async () => {
  const { state, store, select } = await setup(500);
  const scroll = container.querySelector<HTMLElement>('nav > div')!;
  expect(scroll.scrollTop).toBe(500 * 10 - 360);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={state}
        store={store}
        follow={{ start: 8, end: 12, current: 10 }}
        onSelect={select}
      />,
    ),
  );
  expect(scroll.scrollTop).toBe(100);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={state}
        store={store}
        follow={{ start: 11, end: 14, current: 13 }}
        onSelect={select}
      />,
    ),
  );
  expect(scroll.scrollTop).toBe(100);
});

it('renders collapsed chapters as 3-bar stacks with 8px edge spacing and interactive popover selection', async () => {
  vi.useFakeTimers();
  try {
    const { state, store, select } = await setup(50);
    const getChapterTitle = vi
      .spyOn(store, 'getChapterTitle')
      .mockResolvedValue('Fix reconnect snapshot loss');
    const chapters = [
      {
        start: 0,
        endExclusive: 20,
        firstTurnId: 'turn-0',
        lastTurnId: 'turn-19',
        startTime: '2026-12-08T10:12:00.000Z',
        endTime: '2026-12-08T11:40:00.000Z',
        closed: true,
      },
      {
        start: 20,
        endExclusive: 40,
        firstTurnId: 'turn-20',
        lastTurnId: 'turn-39',
        startTime: '2026-12-09T14:05:00.000Z',
        endTime: '2026-12-09T16:28:00.000Z',
        closed: true,
      },
      {
        start: 40,
        endExclusive: 50,
        firstTurnId: 'turn-40',
        lastTurnId: 'turn-49',
        startTime: '2026-12-10T09:30:00.000Z',
        endTime: '2026-12-10T11:15:00.000Z',
        closed: false,
      },
    ];
    await act(async () =>
      root.render(
        <GlobalTurnNavigation
          state={{ ...state, chapters }}
          store={store}
          follow={{ start: 44, end: 49, current: 48 }}
          onSelect={select}
        />,
      ),
    );

    const chapterRows = container.querySelectorAll<HTMLLIElement>(
      '[data-turn-rail-row]',
    );
    expect(chapterRows.length).toBe(12);
    expect(chapterRows[0]?.style.top).toBe('0px');
    expect(chapterRows[0]?.style.height).toBe('18px');
    expect(chapterRows[1]?.style.top).toBe('18px');
    expect(chapterRows[1]?.style.height).toBe('18px');
    expect(chapterRows[2]?.style.top).toBe('36px');
    expect(chapterRows[2]?.style.height).toBe('10px');

    const firstChapterBtn = container.querySelector<HTMLButtonElement>(
      '[data-turn-chapter="turn-0"]',
    )!;
    expect(firstChapterBtn).not.toBeNull();
    expect(firstChapterBtn.textContent).toBe('');
    const stack = firstChapterBtn.firstElementChild;
    expect(stack?.children.length).toBe(3);

    await act(async () =>
      firstChapterBtn.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
      ),
    );
    expect(select).toHaveBeenLastCalledWith(0);
    select.mockClear();

    await act(async () => {
      firstChapterBtn.focus();
      firstChapterBtn.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const preview = document.querySelector('[data-turn-chapter-preview]');
    expect(preview).not.toBeNull();
    expect(preview?.textContent).toContain('20 turns');
    expect(select).not.toHaveBeenCalled();

    await act(async () => {
      firstChapterBtn.dispatchEvent(
        Object.assign(new MouseEvent('pointerout', { bubbles: true }), {
          pointerType: 'mouse',
        }),
      );
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(getChapterTitle).toHaveBeenCalledExactlyOnceWith(
      'turn-0',
      'turn-19',
    );
    expect(preview?.textContent).toContain('Fix reconnect snapshot loss');

    const targetTurn = document.querySelector<HTMLButtonElement>(
      '[data-chapter-turn-ordinal="7"]',
    )!;
    expect(targetTurn).not.toBeNull();
    await act(async () => targetTurn.click());
    expect(select).toHaveBeenLastCalledWith(7);
    expect(document.querySelector('[data-turn-chapter-preview]')).toBeNull();

    await act(async () => {
      firstChapterBtn.dispatchEvent(
        Object.assign(new MouseEvent('pointerdown', { bubbles: true }), {
          pointerType: 'touch',
        }),
      );
      firstChapterBtn.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
      );
    });
    expect(
      document.querySelector('[data-turn-chapter-preview]'),
    ).not.toBeNull();
    expect(select).toHaveBeenCalledTimes(1);

    await act(async () => firstChapterBtn.focus());
    await act(async () =>
      root.render(
        <GlobalTurnNavigation
          state={{ ...state, chapters }}
          store={store}
          follow={{ start: 0, end: 5, current: 0 }}
          onSelect={select}
        />,
      ),
    );
    const firstTurn = container.querySelector('[data-turn-ordinal="0"]');
    expect(firstTurn).not.toBeNull();
    expect(document.activeElement).toBe(firstTurn);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps individual marks when chapter stacks would use more space', async () => {
  const { state, store, select } = await setup(40);
  const chapters = Array.from({ length: 40 }, (_, ordinal) => ({
    start: ordinal,
    endExclusive: ordinal + 1,
    firstTurnId: `turn-${ordinal}`,
    lastTurnId: `turn-${ordinal}`,
    closed: ordinal < 39,
  }));
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{ ...state, chapters }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  expect(container.querySelector('[data-turn-chapter]')).toBeNull();
  expect(container.querySelector('ol')?.style.height).toBe('400px');
});

it('renders Plan A amber bookmark indicators, B shortcut, chapter filter pill, and bookmarks overview popover', async () => {
  const { state, store, select } = await setup(50, false);
  const toggleBookmark = vi
    .spyOn(store, 'toggleBookmark')
    .mockResolvedValue(true);
  const currentChapterPage = new Map([
    [
      40,
      {
        start: 40,
        end: 50,
        snapshot: 'tail-snapshot',
        retainedBytes: 100,
        turns: Array.from({ length: 10 }, (_, index) => ({
          ordinal: 40 + index,
          turnId: `turn-${40 + index}`,
          kind: 'prompt' as const,
          label:
            40 + index === 45
              ? 'Current chapter bookmark'
              : `Turn ${40 + index + 1}`,
        })),
      },
    ],
  ]);
  const chapters = [
    {
      start: 0,
      endExclusive: 20,
      firstTurnId: 'turn-0',
      lastTurnId: 'turn-19',
      startTime: '2026-12-08T10:12:00.000Z',
      endTime: '2026-12-08T11:40:00.000Z',
      closed: true,
    },
    {
      start: 20,
      endExclusive: 40,
      firstTurnId: 'turn-20',
      lastTurnId: 'turn-39',
      startTime: '2026-12-09T14:05:00.000Z',
      endTime: '2026-12-09T16:28:00.000Z',
      closed: true,
    },
    {
      start: 40,
      endExclusive: 50,
      firstTurnId: 'turn-40',
      lastTurnId: 'turn-49',
      startTime: '2026-12-10T09:30:00.000Z',
      endTime: '2026-12-10T11:15:00.000Z',
      closed: false,
    },
  ];
  const bookmarks = [
    {
      turnId: 'turn-5',
      ordinal: 5,
      label: 'Early finding',
      timestamp: '2026-12-08T10:30:00.000Z',
      createdAt: '2026-12-10T10:00:00.000Z',
    },
    {
      turnId: 'turn-45',
      ordinal: 45,
      label: 'Current chapter bookmark',
      timestamp: '2026-12-10T10:15:00.000Z',
      createdAt: '2026-12-10T10:20:00.000Z',
    },
  ];

  // Zero bookmarks renders no overview button.
  expect(container.querySelector('[data-turn-bookmarks-trigger]')).toBeNull();

  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{
          ...state,
          indexPages: currentChapterPage,
          chapters,
          bookmarksSupported: true,
          bookmarks,
        }}
        store={store}
        follow={{ start: 44, end: 49, current: 48 }}
        onSelect={select}
      />,
    ),
  );

  // Single-turn bookmarked tick carries data-turn-bookmarked and aria-label status.
  const bookmarkedTurnBtn = container.querySelector<HTMLButtonElement>(
    '[data-turn-ordinal="45"]',
  )!;
  expect(bookmarkedTurnBtn.getAttribute('data-turn-bookmarked')).toBe('true');
  expect(bookmarkedTurnBtn.getAttribute('aria-label')).toContain(
    'timeline.bookmarked',
  );
  expect(bookmarkedTurnBtn.textContent).toBe('');

  // Pressing B on a focused single-turn rail button toggles bookmark & updates polite live region.
  await act(async () => {
    bookmarkedTurnBtn.focus();
    bookmarkedTurnBtn.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'b',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(toggleBookmark).toHaveBeenCalledWith(
    'turn-45',
    expect.objectContaining({ ordinal: 45 }),
  );
  expect(
    container.querySelector('[aria-live="polite"]')?.textContent,
  ).toContain('timeline.bookmarkRemoved');
  toggleBookmark.mockClear();

  // Collapsed chapter with bookmarks keeps 3 stack children and flags data-chapter-has-bookmark.
  const firstChapterBtn = container.querySelector<HTMLButtonElement>(
    '[data-turn-chapter="turn-0"]',
  )!;
  expect(firstChapterBtn.getAttribute('data-chapter-has-bookmark')).toBe(
    'true',
  );
  expect(firstChapterBtn.firstElementChild?.children.length).toBe(3);

  const secondChapterBtn = container.querySelector<HTMLButtonElement>(
    '[data-turn-chapter="turn-20"]',
  )!;
  expect(secondChapterBtn.getAttribute('data-chapter-has-bookmark')).toBeNull();

  // Open first chapter popover -> filter pill filters down to the 1 bookmarked turn.
  await act(async () => {
    firstChapterBtn.focus();
    firstChapterBtn.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  const filterPill = document.querySelector<HTMLButtonElement>(
    '[data-chapter-bookmark-filter]',
  )!;
  expect(filterPill).not.toBeNull();
  expect(filterPill.textContent).toContain('1');
  expect(document.querySelectorAll('[data-chapter-turn-ordinal]').length).toBe(
    20,
  );

  await act(async () => filterPill.click());
  expect(document.querySelectorAll('[data-chapter-turn-ordinal]').length).toBe(
    1,
  );
  expect(
    document.querySelector('[data-chapter-turn-ordinal="5"]')?.textContent,
  ).toContain('Early finding');

  // Row bookmark toggle calls stopPropagation and does NOT jump.
  const rowToggle = document.querySelector<HTMLButtonElement>(
    '[data-chapter-turn-bookmark-toggle="5"]',
  )!;
  expect(rowToggle.getAttribute('aria-pressed')).toBe('true');
  await act(async () => rowToggle.click());
  expect(toggleBookmark).toHaveBeenCalledWith(
    'turn-5',
    expect.objectContaining({ ordinal: 5 }),
  );
  expect(select).not.toHaveBeenCalled();
  toggleBookmark.mockClear();

  // Cross-chapter bookmarks overview trigger shows count badge and grouped list.
  const overviewTrigger = container.querySelector<HTMLButtonElement>(
    '[data-turn-bookmarks-trigger]',
  )!;
  expect(overviewTrigger).not.toBeNull();
  expect(overviewTrigger.textContent).toBe('2');

  await act(async () => overviewTrigger.click());
  const overviewPopover = document.querySelector(
    '[data-turn-bookmarks-popover]',
  )!;
  expect(overviewPopover).not.toBeNull();
  expect(overviewPopover.textContent).toContain('Early finding');
  expect(overviewPopover.textContent).toContain('Current chapter bookmark');

  // Hovering a collapsed chapter while the bookmarks overview is open must not cover it.
  await act(async () => {
    const enter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(enter, 'pointerType', { value: 'mouse' });
    firstChapterBtn.dispatchEvent(enter);
  });
  expect(document.querySelector('[data-turn-chapter-preview]')).toBeNull();

  // Removing from overview calls toggle without selecting turn.
  const removeBtn = overviewPopover.querySelector<HTMLButtonElement>(
    '[data-bookmark-remove-turn="turn-45"]',
  )!;
  await act(async () => removeBtn.click());
  expect(toggleBookmark).toHaveBeenCalledWith('turn-45', undefined);
  expect(select).not.toHaveBeenCalled();

  // Selecting from overview closes popover and calls onSelect with ordinal.
  const jumpBtn = overviewPopover.querySelector<HTMLButtonElement>(
    '[data-bookmark-turn-ordinal="5"]',
  )!;
  await act(async () => jumpBtn.click());
  expect(select).toHaveBeenCalledExactlyOnceWith(5);
  expect(document.querySelector('[data-turn-bookmarks-popover]')).toBeNull();
});
