// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { createDaemonTurnNavigationStore } from '../daemon/session/turn-navigation-store';
import { GlobalTurnNavigation } from './GlobalTurnNavigation';
import { TurnOutline } from './TurnOutline';

vi.mock('../i18n', () => ({
  useI18n: () => ({
    language: 'en-US',
    t: (key: string, values?: { index?: number; count?: number }) =>
      values?.count
        ? `${values.count} turns`
        : values
          ? `Turn ${values.index}`
          : key,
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
        <TurnOutline store={store} state={state} onSelect={select} />,
      ),
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-turn-outline-trigger]')!
        .click(),
    );
    const outline = document.querySelector('[data-turn-outline]')!;
    expect(outline.textContent).toContain('5 turns');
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
      <TurnOutline
        store={store}
        current={29}
        readCurrent={() => 2}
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
  await click('[data-turn-outline-trigger]');
  expect(
    document
      .querySelector('[data-outline-ordinal="2"]')
      ?.getAttribute('aria-current'),
  ).toBe('location');
  expect(document.querySelector('[data-turn-outline]')?.textContent).toContain(
    '1–6 / 31',
  );
  expect(document.querySelectorAll('[data-outline-ordinal]')).toHaveLength(6);
  await click('[aria-label="common.previous"]');
  expect(document.querySelectorAll('[data-outline-ordinal]')).toHaveLength(25);
  expect(
    document.querySelector('[data-outline-ordinal]')?.textContent,
  ).toContain('New prompt');
  await click('[data-outline-ordinal="30"]');
  expect(select).toHaveBeenCalledWith(30);
  expect(document.querySelector('[data-turn-outline]')).toBeNull();
  expect(load).not.toHaveBeenCalled();
});

it('loads only the missing outline page and retries on demand', async () => {
  const { state, store, select, load } = await setup(5000);
  load.mockRejectedValue(new Error('offline'));
  await act(async () =>
    root.render(
      <TurnOutline store={store} current={1} onSelect={select} state={state} />,
    ),
  );
  expect(load).not.toHaveBeenCalled();
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-turn-outline-trigger]')!
      .click(),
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
  expect(container.querySelectorAll('[data-turn-ordinal]').length).toBeLessThan(
    40,
  );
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
  expect(scroll.scrollTop).toBe(500 * 16 - 360);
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
  expect(scroll.scrollTop).toBe(160);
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
  expect(scroll.scrollTop).toBe(160);
});
